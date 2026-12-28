import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { notifications, searchIndex } from '@/drizzle/schema';
import { retireSessions } from '@/infra/repositories/phone-session-write';
import type { PrivacyTx } from './phone-snapshot';

// Use a typed namespace: identical IDs in two entity tables are unrelated.
export function projectionKey(type: string, id: string) {
    if (!/^[a-z_]+$/i.test(type) || !/^[a-z0-9_-]{1,128}$/i.test(id)) throw Error('INVALID_PROJECTION_KEY');
    return JSON.stringify(['projection', type, id]);
}

export const referenceLabels = new Map([
    ['customer', 'Cliente'], ['order', 'Pedido'], ['quote', 'Cotação'], ['shipment', 'Remessa'],
]);

export async function retireCopies(tx: PrivacyTx, tenant: string, type: string, ids: string[]) {
    if (!ids.length) return;
    await retireSessions(tx, tenant, ids.map(id => projectionKey(type, id)));
    // Preserve discoverability only for previously indexed structural records.
    // Legacy keys can encode personal data. Only opaque UUIDs can become labels.
    const label = referenceLabels.get(type);
    const safe = label ? ids.filter(id => /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) : [];
    const scope = and(eq(searchIndex.tenantId, tenant), eq(searchIndex.entityType, type), inArray(searchIndex.entityId, ids));
    if (label && safe.length) {
        await tx.update(searchIndex).set({
            title: sql`concat(${label}, ' ', ${searchIndex.entityId})`,
            body: null, phone: null, email: null, metadataJson: null,
        }).where(and(scope, inArray(searchIndex.entityId, safe)));
    }
    await tx.delete(searchIndex).where(and(scope, safe.length ? notInArray(searchIndex.entityId, safe) : undefined));
    await tx.delete(notifications).where(and(eq(notifications.tenantId, tenant),
        eq(notifications.entityType, type), inArray(notifications.entityId, ids)));
}
