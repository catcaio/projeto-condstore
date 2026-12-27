import { eq } from 'drizzle-orm';
import { customerContacts, conversations, messages, freightFunnelEvents, endUserConsents } from '@/drizzle/schema';
import { getDb } from '@/infra/db';
import { planTransition, type IdentityRow } from './phone-transition';

export async function readPhoneSnapshot(tenantId: string): Promise<IdentityRow[]> {
    if (!tenantId.trim()) throw new Error('TENANT_REQUIRED');
    const db = await getDb();
    return db.transaction(async tx => {
        const rows: IdentityRow[] = [];
        for (const [scope, table] of [
            ['contact', customerContacts], ['conversation', conversations], ['funnel', freightFunnelEvents],
        ] as const) {
            const found = await tx.select({
                id: table.id, phoneHash: table.phoneHash, phoneEncrypted: table.phoneEncrypted,
            }).from(table).where(eq(table.tenantId, tenantId));
            for (const row of found) rows.push({ ...row, id: String(row.id), tenantId, scope });
        }
        const history = await tx.select({
            id: messages.messageSid, phoneHash: messages.phoneHash,
            phoneEncrypted: messages.phoneEncrypted, createdAt: messages.createdAt,
        }).from(messages).where(eq(messages.tenantId, tenantId));
        for (const row of history) rows.push({ ...row, tenantId, scope: 'message' });
        const consents = await tx.select({
            phoneHash: endUserConsents.phoneHash, consentGiven: endUserConsents.consentGiven,
        }).from(endUserConsents).where(eq(endUserConsents.tenantId, tenantId));
        for (const row of consents) rows.push({ ...row, id: row.phoneHash, tenantId, scope: 'consent' });
        return rows;
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

// Resolve only stored keys, never a caller-supplied list of aliases. Require a unique
// contact, recoverable source and consistent decisions before expanding the scope.
export async function privacyKeys(tenantId: string, requested: string): Promise<string[]> {
    if (typeof requested !== 'string' || !/^(?:v1:[a-f0-9]{60}|[a-f0-9]{64})$/.test(requested)) return [];
    const snapshot = await readPhoneSnapshot(tenantId);
    const { verified } = planTransition(tenantId, snapshot);
    const matches = [...verified].filter(([key, group]) =>
        key === requested || group.some(row => row.phoneHash === requested));
    if (matches.length !== 1) return [];
    const [key, group] = matches[0];
    return [...new Set([key, ...group.flatMap(row => row.phoneHash ? [row.phoneHash] : [])])];
}
