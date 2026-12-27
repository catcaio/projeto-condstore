import { eq } from 'drizzle-orm';
import { customerContacts, conversations, messages, freightFunnelEvents, userConsentsLog, endUserConsents } from '@/drizzle/schema';
import { getDb } from '@/infra/db';
import { planTransition, type IdentityRow } from './phone-transition';

export type PrivacyTx = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

export async function readPhoneSnapshot(tenantId: string, transaction?: PrivacyTx): Promise<IdentityRow[]> {
    if (!tenantId.trim()) throw new Error('TENANT_REQUIRED');
    const read = async (tx: PrivacyTx) => {
        const rows: IdentityRow[] = [];
        for (const [scope, table] of [
            ['contact', customerContacts], ['conversation', conversations], ['funnel', freightFunnelEvents],
        ] as const) {
            const found = await tx.select({
                ...('customerId' in table && 'organizationId' in table ?
                    { customerId: table.customerId, organizationId: table.organizationId } : {}),
                id: table.id, phoneHash: table.phoneHash, phoneEncrypted: table.phoneEncrypted,
            }).from(table).where(eq(table.tenantId, tenantId));
            for (const row of found) rows.push({ ...row, id: String(row.id), tenantId, scope });
        }
        const messageRows = await tx.select({
            id: messages.messageSid, phoneHash: messages.phoneHash,
            phoneEncrypted: messages.phoneEncrypted, createdAt: messages.createdAt,
        }).from(messages).where(eq(messages.tenantId, tenantId));
        for (const row of messageRows) rows.push({ ...row, tenantId, scope: 'message' });
        const history = await tx.select({
            phoneHash: userConsentsLog.phoneHash, consentGiven: userConsentsLog.consentGiven,
            timestamp: userConsentsLog.timestamp,
        }).from(userConsentsLog).where(eq(userConsentsLog.tenantId, tenantId));
        const events = new Map<string, typeof history>();
        for (const event of history) {
            const list = events.get(event.phoneHash) ?? [];
            list.push(event);
            events.set(event.phoneHash, list);
        }
        const consents = await tx.select({
            consentTimestamp: endUserConsents.consentTimestamp,
            phoneHash: endUserConsents.phoneHash, consentGiven: endUserConsents.consentGiven,
        }).from(endUserConsents).where(eq(endUserConsents.tenantId, tenantId));
        for (const row of consents) {
            rows.push({ ...row, history: events.get(row.phoneHash), id: row.phoneHash, tenantId, scope: 'consent' });
            events.delete(row.phoneHash);
        }
        // A missing state must not hide an audit event or manufacture a grant.
        for (const [phoneHash, history] of events) {
            rows.push({ tenantId, id: phoneHash, scope: 'history', phoneHash, history });
        }
        return rows;
    };
    return transaction ? read(transaction) : (await getDb()).transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

// Resolve only stored keys, never a caller-supplied list of aliases. Require a unique
// contact, recoverable source and consistent decisions before expanding the scope.
export async function privacyKeys(tenantId: string, requested: string, transaction: PrivacyTx, retryVectors = false): Promise<string[]> {
    if (typeof requested !== 'string' || !/^(?:v1:[a-f0-9]{60}|[a-f0-9]{64})$/.test(requested)) return [];
    const snapshot = await readPhoneSnapshot(tenantId, transaction);
    const { verified } = planTransition(tenantId, snapshot);
    const matches = [...verified].filter(([key, group]) =>
        key === requested || group.some(row => row.phoneHash === requested));
    if (matches.length !== 1) return [];
    const [key, group] = matches[0];
    if (retryVectors && (!group.some(row => row.scope === 'consent' && row.phoneHash === key &&
        row.consentGiven === false) || group.some(row => row.scope === 'consent' && row.consentGiven))) return [];
    return [...new Set([key, ...group.flatMap(row => row.phoneHash ? [row.phoneHash] : [])])];
}
