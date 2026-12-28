import { projectionKey, referenceLabels } from '@/modules/privacy/derived-records';
import { phoneSessionWrite } from '@/infra/repositories/phone-session-write';
import { randomUUID } from 'crypto';
import { getDb } from '@/infra/db';
import { customers, orders, searchIndex, shipments, simulations } from '@/drizzle/schema';
import { logger } from '@/infra/logger';
import { eq, and, or, like, desc, sql, exists, isNull, not } from 'drizzle-orm';

// --- Types ---

export type SearchEntityType = 'customer' | 'order' | 'conversation' | 'quote' | 'shipment' | 'note' | 'message' | 'contact';

export interface SearchResult {
    id: string;
    entityType: string;
    entityId: string;
    title: string;
    body: string | null;
    phone: string | null;
    email: string | null;
    metadata: Record<string, unknown> | null;
}

// --- Service ---

export const searchService = {
    /**
     * Index or update an entity in the search index.
     */
    async indexEntity(params: {
        tenantId: string;
        entityType: SearchEntityType;
        entityId: string;
        title: string;
        body?: string;
        phone?: string;
        email?: string;
        metadata?: Record<string, unknown>;
    }): Promise<void> {
        const id = randomUUID();

        try {
            await phoneSessionWrite(params.tenantId, projectionKey(params.entityType, params.entityId), undefined, async db => db
                .insert(searchIndex)
                .values({
                    id,
                    tenantId: params.tenantId,
                    entityType: params.entityType,
                    entityId: params.entityId,
                    title: params.title,
                    body: params.body ?? null,
                    phone: params.phone ?? null,
                    email: params.email ?? null,
                    metadataJson: params.metadata ?? null,
                })
                .onDuplicateKeyUpdate({
                    set: {
                        title: params.title,
                        body: params.body ?? null,
                        phone: params.phone ?? null,
                        email: params.email ?? null,
                        metadataJson: params.metadata ?? null,
                        updatedAt: new Date(),
                    },
                }));
        } catch (err) {
            logger.error('search_index_entity_failed', err as Error, {
                entityType: params.entityType,
                entityId: params.entityId,
            });
        }
    },

    /**
     * Search across all indexed entities using LIKE matching.
     * Supports text, id, name, phone, email.
     */
    async searchEntities(params: {
        tenantId: string;
        query: string;
        entityType?: SearchEntityType;
        limit?: number;
        offset?: number;
    }): Promise<SearchResult[]> {
        const db = await getDb();
        const term = `%${params.query}%`;
        const limit = params.limit ?? 20;
        const offset = params.offset ?? 0;

        const conditions = [eq(searchIndex.tenantId, params.tenantId)];
        if (params.entityType) {
            conditions.push(eq(searchIndex.entityType, params.entityType));
        }

        // A minimal reference is visible only while its source remains live in this tenant.
        // Filter before pagination, without pulling source fields into the result.
        const minimal = (type: string) => and(eq(searchIndex.entityType, type),
            eq(searchIndex.title, sql`concat(${referenceLabels.get(type)}, ' ', ${searchIndex.entityId})`))!;
        const liveOrder = and(eq(orders.tenantId, params.tenantId), isNull(orders.deletedAt));
        conditions.push(
            or(not(minimal('customer')), exists(db.select({ id: customers.id }).from(customers)
                .where(and(eq(customers.tenantId, params.tenantId), eq(customers.id, searchIndex.entityId)))))!,
            or(not(minimal('quote')), exists(db.select({ id: simulations.id }).from(simulations)
                .where(and(eq(simulations.tenantId, params.tenantId), eq(simulations.id, searchIndex.entityId)))))!,
            or(not(minimal('order')), exists(db.select({ id: orders.id }).from(orders)
                .where(and(liveOrder, eq(orders.id, searchIndex.entityId)))))!,
            or(not(minimal('shipment')), exists(db.select({ id: shipments.id }).from(shipments)
                .innerJoin(orders, and(liveOrder, eq(orders.id, shipments.orderId)))
                .where(and(eq(shipments.tenantId, params.tenantId), isNull(shipments.deletedAt),
                    eq(shipments.id, searchIndex.entityId)))))!,
        );

        // Search across title, body, phone, email, entityId
        conditions.push(
            or(
                like(searchIndex.title, term),
                like(searchIndex.body, term),
                like(searchIndex.phone, term),
                like(searchIndex.email, term),
                like(searchIndex.entityId, term),
            )!,
        );

        try {
            const rows = await db
                .select()
                .from(searchIndex)
                .where(and(...conditions))
                .orderBy(desc(searchIndex.updatedAt))
                .limit(limit)
                .offset(offset);

            return rows.map((r) => ({
                id: r.id,
                entityType: r.entityType,
                entityId: r.entityId,
                title: r.title,
                body: r.body,
                phone: r.phone,
                email: r.email,
                metadata: r.metadataJson as Record<string, unknown> | null,
            }));
        } catch (err) {
            logger.error('search_entities_failed', err as Error, { tenantId: params.tenantId });
            return [];
        }
    },

    /**
     * Refresh a single entity in the search index.
     * This is a placeholder that can be called as a job to re-index from source tables.
     */
    async updateIndex(params: {
        tenantId: string;
        entityType: SearchEntityType;
        entityId: string;
    }): Promise<void> {
        // In a full implementation, this would read from the source table
        // and re-index. For now it's a no-op placeholder that can be wired later.
        logger.info('search_update_index_requested', {
            entityType: params.entityType,
            entityId: params.entityId,
        });
    },
};
