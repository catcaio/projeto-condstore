import { and, eq, inArray } from 'drizzle-orm';
import { notifications, searchIndex } from '@/drizzle/schema';
import { retireSessions } from '@/infra/repositories/phone-session-write';
import type { PrivacyTx } from './phone-snapshot';

// Use a typed namespace: identical IDs in two entity tables are unrelated.
export function projectionKey(type: string, id: string) {
    if (!/^[a-z_]+$/i.test(type) || !/^[a-z0-9_-]{1,128}$/i.test(id)) throw Error('INVALID_PROJECTION_KEY');
    return JSON.stringify(['projection', type, id]);
}

export async function retireCopies(tx: PrivacyTx, tenant: string, type: string, ids: string[]) {
    if (!ids.length) return;
    await retireSessions(tx, tenant, ids.map(id => projectionKey(type, id)));
    await tx.delete(searchIndex).where(and(eq(searchIndex.tenantId, tenant),
        eq(searchIndex.entityType, type), inArray(searchIndex.entityId, ids)));
    await tx.delete(notifications).where(and(eq(notifications.tenantId, tenant),
        eq(notifications.entityType, type), inArray(notifications.entityId, ids)));
}
