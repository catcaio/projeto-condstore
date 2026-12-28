import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/infra/auth/guards';
import { ErrorCode, errorResponse } from '@/infra/http/error-response';
import { makeRequestId } from '@/infra/http/request-trace';
import { logger } from '@/infra/logger';
import { withIdentityLock } from '@/modules/customers/identity-resolver/identity-resolver.service';
import { decryptString, encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { conversations, organizations, customers, customerContacts } from '@/drizzle/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { publishOperationalEvent } from '@/lib/events/operational-event-bus';
import { v4 as uuidv4 } from 'uuid';

export const revalidate = 0; // dynamic API

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    const requestId = makeRequestId(request);
    
    const auth = await requireAdmin(request, { requestId });
    if (!auth.ok) return auth.response;
    const tenantId = auth.session.tenantId;

    try {
        const { id: conversationId } = await context.params;
        const body = await request.json();
        const { name } = body;

        if (!name || typeof name !== 'string') {
            return errorResponse(ErrorCode.VALIDATION_ERROR, 400, requestId, 'Nome é obrigatório');
        }

        const orgId = uuidv4();
        const customerId = uuidv4();
        const contactId = uuidv4();
        const now = new Date();
        const conflict = () => errorResponse(ErrorCode.VALIDATION_ERROR, 409, requestId, 'Vínculo não confirmado.');
        const blocked = await withIdentityLock(tenantId, async tx => {
            const [conversation] = await tx.select().from(conversations)
                .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
                .limit(1).for('update');
            if (!conversation) {
                return errorResponse(ErrorCode.VALIDATION_ERROR, 404, requestId, 'Conversation not found');
            }
            if (conversation.customerId || conversation.organizationId) return conflict();
            let keys;
            try {
                keys = phoneKeys(decryptString(conversation.phoneEncrypted), tenantId);
            } catch {
                return conflict();
            }
            if (!keys.conversation.includes(conversation.phoneHash)) return conflict();

            const matches = await tx.select({ id: customerContacts.id }).from(customerContacts)
                .where(and(eq(customerContacts.tenantId, tenantId), inArray(customerContacts.phoneHash, keys.contact)))
                .limit(2).for('update');
            if (matches.length > 1) return conflict();
            if (matches.length) {
                return NextResponse.json({ ok: false, message: 'Contato já existente.' }, { status: 400 });
            }

            // 1. Create Organization
            await tx.insert(organizations).values({
                id: orgId,
                tenantId,
                legalName: name.trim(),
                cnpjHash: 'pending:' + orgId,
                createdAt: now,
            });

            // 2. Create Canonical Customer
            await tx.insert(customers).values({
                id: customerId,
                tenantId,
                organizationId: orgId,
                createdAt: now,
            });

            // 3. Create Contact
            await tx.insert(customerContacts).values({
                id: contactId,
                tenantId,
                organizationId: orgId,
                customerId: customerId,
                name: name.trim(),
                phoneHash: keys.hash,
                phoneEncrypted: encryptString(keys.e164),
                createdAt: now,
            });

            // 4. Update Conversation — include tenantId filter for cross-tenant safety
            await tx.update(conversations)
                .set({ customerId, organizationId: orgId })
                .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
            return null;
        });
        if (blocked) return blocked;

        // Publish events outside transaction
        await publishOperationalEvent({
            tenantId,
            eventType: 'customer_contact_created',
            eventDomain: 'OPERATIONS',
            payload: {
                contactId,
                organizationId: orgId,
                customerId,
                source: 'cockpit_conversation'
            }
        });

        await publishOperationalEvent({
            tenantId,
            eventType: 'customer_linked_to_conversation',
            eventDomain: 'OPERATIONS',
            payload: {
                conversationId,
                contactId,
                organizationId: orgId,
                customerId,
            }
        });

        return NextResponse.json({ ok: true });

    } catch {
        logger.error('Failed to create customer from conversation', undefined, { requestId });
        return errorResponse(ErrorCode.DB_ERROR, 500, requestId, 'Falha ao cadastrar cliente.');
    }
}
