import { retireCopies } from './derived-records';
import { retireSessions } from '@/infra/repositories/phone-session-write';
import { and, eq, inArray, or, ne, sql } from 'drizzle-orm';
import {
    conversationAssignments, conversationMessages, conversations, customerContacts, customers,
    crmNotes, crmTasks, endUserConsents, frankConversationMemory, frankEvents, frankIntentTraining,
    frankSessionState, frankSuggestions, incomingMessages, messages, operationalEvents, organizations,
    orders, simulations, shipments, userConsentsLog, ecosystemEvents, operationalAuditLogs,
} from '@/drizzle/schema';
import { decryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { resolveCustomerByPhone } from '@/modules/customers/identity-resolver/identity-resolver.service';
import { discardChallenge } from './whatsapp-renewal';
import type { PrivacyTx } from './phone-snapshot';

export class ReviewRequired extends Error {}

// Caller holds the tenant lock and a serializable snapshot. Never infer subject
// ownership from a customer, a display name or an organization alone.
export async function subjectPlan(tx: PrivacyTx, tenant: string, hash: string, contactId: string) {
    const [contact] = await tx.select().from(customerContacts).where(and(
        eq(customerContacts.tenantId, tenant), eq(customerContacts.id, contactId)));
    if (!contact?.phoneEncrypted || contact.id !== contactId) throw new ReviewRequired();
    const keys = phoneKeys(decryptString(contact.phoneEncrypted), tenant);
    if (keys.hash !== hash) throw new ReviewRequired();
    const identity = await resolveCustomerByPhone(tenant, keys.e164, tx);
    if (identity?.contactId !== contactId || !identity.customerId || !identity.organizationId) throw new ReviewRequired();
    const { customerId, organizationId } = identity;
    const aliases = [...new Set([...keys.contact, ...keys.message])];
    const threads = await tx.select().from(conversations).where(and(
        eq(conversations.tenantId, tenant), inArray(conversations.phoneHash, aliases)));
    if (threads.some(t => t.customerId !== customerId || t.organizationId !== organizationId ||
        t.channel !== 'WHATSAPP')) throw new ReviewRequired();
    const ids = threads.map(t => t.id);
    if (ids.length) {
        for (const table of [orders, simulations] as const) {
            const links = await tx.select({ customer: table.customerId, org: table.organizationId }).from(table)
                .where(and(eq(table.tenantId, tenant), inArray(table.conversationId, ids)));
            if (links.some(link => (link.customer && link.customer !== customerId) ||
                (link.org && link.org !== organizationId))) throw new ReviewRequired();
        }
        for (const table of [crmNotes, crmTasks] as const) {
            const [conflict] = await tx.select({ id: table.id }).from(table).where(and(
                eq(table.tenantId, tenant), inArray(table.conversationId, ids), ne(table.customerId, customerId))).limit(1);
            if (conflict) throw new ReviewRequired();
        }
    }
    const transport = await tx.select({ from: messages.fromPhoneHash, key: messages.phoneHash }).from(messages)
        .where(and(eq(messages.tenantId, tenant), or(inArray(messages.phoneHash, aliases), inArray(messages.fromPhoneHash, aliases))));
    if (transport.some(m => !m.from || !aliases.includes(m.from) || !m.key || !aliases.includes(m.key))) throw new ReviewRequired();
    const state = await tx.select().from(frankSessionState).where(and(
        eq(frankSessionState.tenantId, tenant), inArray(frankSessionState.sessionId, aliases)));
    if (state.some(s => (s.customerId && s.customerId !== customerId) ||
        (s.organizationId && s.organizationId !== organizationId))) throw new ReviewRequired();
    const sessions = [...aliases, ...state.map(s => s.id), ...ids];
    const suggestions = await tx.select({ thread: frankSuggestions.conversationId }).from(frankSuggestions).where(and(
        eq(frankSuggestions.tenantId, tenant), inArray(frankSuggestions.sessionId, sessions)));
    if (suggestions.some(row => !ids.includes(row.thread))) throw new ReviewRequired();
    const incoming = await tx.select({ phone: incomingMessages.phone }).from(incomingMessages)
        .where(and(eq(incomingMessages.tenantId, tenant), inArray(incomingMessages.sessionId, sessions)));
    if (incoming.some(row => row.phone && phoneKeys(row.phone, tenant).hash !== hash)) throw new ReviewRequired();

    return { aliases, sessions, async apply() {
        // Stage immutable vector IDs first. Failure anywhere here rolls back that batch too.
        await retireSessions(tx, tenant, sessions);
        await retireCopies(tx, tenant, 'contact', [contactId]);
        await tx.delete(frankEvents).where(and(eq(frankEvents.tenantId, tenant), inArray(frankEvents.sessionId, sessions)));
        await tx.delete(incomingMessages).where(and(eq(incomingMessages.tenantId, tenant), inArray(incomingMessages.sessionId, sessions)));
        await tx.delete(frankConversationMemory).where(and(eq(frankConversationMemory.tenantId, tenant), inArray(frankConversationMemory.sessionId, sessions)));
        await tx.delete(frankSessionState).where(and(eq(frankSessionState.tenantId, tenant), inArray(frankSessionState.sessionId, aliases)));
        const eventScope = and(eq(operationalEvents.tenantId, tenant), or(
            inArray(operationalEvents.sessionId, sessions), inArray(operationalEvents.entityId, ids),
            inArray(sql`json_unquote(json_extract(${operationalEvents.payload}, '$.conversationId'))`, ids),
            eq(sql`json_unquote(json_extract(${operationalEvents.payload}, '$.contactId'))`, contactId)));
        const events = await tx.select({ customer: operationalEvents.customerId }).from(operationalEvents).where(eventScope);
        if (events.some(e => e.customer && e.customer !== customerId)) throw new ReviewRequired();
        await tx.update(operationalEvents).set({ payload: {}, entityId: null, customerId: null,
            sessionId: null, attributionId: null }).where(eventScope);
        if (ids.length) {
            const transcript = and(eq(conversationMessages.tenantId, tenant), inArray(conversationMessages.conversationId, ids));
            const messageIds = (await tx.select({ id: conversationMessages.id }).from(conversationMessages).where(transcript)).map(m => m.id);
            const notes = await tx.select({ id: crmNotes.id }).from(crmNotes).where(and(
                eq(crmNotes.tenantId, tenant), eq(crmNotes.customerId, customerId), inArray(crmNotes.conversationId, ids)));
            await retireSessions(tx, tenant, messageIds);
            await retireCopies(tx, tenant, 'conversation', ids);
            await retireCopies(tx, tenant, 'message', messageIds);
            await retireCopies(tx, tenant, 'note', notes.map(n => n.id));
            // Only copies of transactions directly linked to these threads are in scope.
            const purchases = await tx.select({ id: orders.id }).from(orders).where(and(
                eq(orders.tenantId, tenant), eq(orders.customerId, customerId), inArray(orders.conversationId, ids)));
            const orderIds = purchases.map(row => row.id);
            await retireCopies(tx, tenant, 'order', orderIds);
            if (orderIds.length) {
                const deliveries = await tx.select({ id: shipments.id }).from(shipments).where(and(
                    eq(shipments.tenantId, tenant), inArray(shipments.orderId, orderIds)));
                await retireCopies(tx, tenant, 'shipment', deliveries.map(row => row.id));
            }
            const quotes = await tx.select({ id: simulations.id }).from(simulations).where(and(
                eq(simulations.tenantId, tenant), eq(simulations.customerId, customerId), inArray(simulations.conversationId, ids)));
            await retireCopies(tx, tenant, 'quote', quotes.map(row => row.id));
            await tx.update(ecosystemEvents).set({ payloadJson: null, entityId: null }).where(and(
                eq(ecosystemEvents.tenantId, tenant), or(
                    and(eq(ecosystemEvents.entityType, 'conversation'), inArray(ecosystemEvents.entityId, ids)),
                    inArray(sql`json_unquote(json_extract(${ecosystemEvents.payloadJson}, '$.conversationId'))`, ids))));
            await tx.update(operationalAuditLogs).set({ beforeState: null, afterState: null, metadata: null }).where(and(
                eq(operationalAuditLogs.tenantId, tenant), eq(operationalAuditLogs.entityType, 'conversation'),
                inArray(operationalAuditLogs.entityId, ids)));
            await tx.delete(frankIntentTraining).where(and(eq(frankIntentTraining.tenantId, tenant),
                or(inArray(frankIntentTraining.conversationId, ids), inArray(frankIntentTraining.messageId, messageIds))));
            await tx.delete(frankSuggestions).where(and(eq(frankSuggestions.tenantId, tenant), inArray(frankSuggestions.conversationId, ids)));
            await tx.delete(conversationAssignments).where(and(eq(conversationAssignments.tenantId, tenant), inArray(conversationAssignments.conversationId, ids)));
            await tx.delete(conversationMessages).where(transcript);
            await tx.delete(crmNotes).where(and(eq(crmNotes.tenantId, tenant), eq(crmNotes.customerId, customerId), inArray(crmNotes.conversationId, ids)));
            await tx.update(crmTasks).set({ title: '[removido]', conversationId: null }).where(and(
                eq(crmTasks.tenantId, tenant), eq(crmTasks.customerId, customerId), inArray(crmTasks.conversationId, ids)));
            // Preserve commercial records, detach the erased conversation.
            await tx.update(orders).set({ conversationId: null }).where(and(eq(orders.tenantId, tenant), inArray(orders.conversationId, ids)));
            await tx.update(simulations).set({ conversationId: null }).where(and(eq(simulations.tenantId, tenant), inArray(simulations.conversationId, ids)));
            await tx.delete(conversations).where(and(eq(conversations.tenantId, tenant), inArray(conversations.id, ids)));
        }
        const others = await tx.select({ id: customerContacts.id }).from(customerContacts).where(and(
            eq(customerContacts.tenantId, tenant), ne(customerContacts.id, contactId),
            or(eq(customerContacts.customerId, customerId), eq(customerContacts.organizationId, organizationId)))).limit(1);
        const accounts = await tx.select({ id: customers.id }).from(customers).where(and(
            eq(customers.tenantId, tenant), eq(customers.organizationId, organizationId))).limit(2);
        if (!others.length && accounts.length === 1) {
            await retireCopies(tx, tenant, 'customer', [customerId]);
            await tx.update(organizations).set({ legalName: '[removido]' }).where(and(
                eq(organizations.tenantId, tenant), eq(organizations.id, organizationId),
                eq(organizations.cnpjHash, 'pending:' + organizationId), eq(organizations.legalName, contact.name)));
        }
        await tx.delete(customerContacts).where(and(eq(customerContacts.tenantId, tenant), eq(customerContacts.id, contactId)));
        await discardChallenge(tx, tenant, hash);
        await tx.update(userConsentsLog).set({ ipHash: null, phoneHash: hash, source: null }).where(and(
            eq(userConsentsLog.tenantId, tenant), inArray(userConsentsLog.phoneHash, aliases)));
        await tx.delete(endUserConsents).where(and(eq(endUserConsents.tenantId, tenant),
            inArray(endUserConsents.phoneHash, aliases), ne(endUserConsents.phoneHash, hash)));
        await tx.update(endUserConsents).set({ blockedAttempts: 0, consentTimestamp: null }).where(and(
            eq(endUserConsents.tenantId, tenant), eq(endUserConsents.phoneHash, hash)));
    }};
}
