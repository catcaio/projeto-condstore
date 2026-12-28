import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { frankEvents, queueJobs } from '@/drizzle/schema';
import { getDb } from '@/infra/db';
import type { PrivacyTx } from './phone-snapshot';
import { getQdrantCollectionName } from '@/infra/vector/qdrant.client';
import { vectorPurgeService } from './vector-purge.service';

const type = 'privacy_vector_cleanup_v1';
const waiting = 'awaiting_vectors'; // Never claimed by the generic pending-job worker.
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function cleanupScope(tenant: string, operation: string, requested: string) {
    const id = digest(type, tenant, operation).slice(0, 36);
    const binding = digest(id, requested);
    const where = and(eq(queueJobs.tenantId, tenant), eq(queueJobs.type, type), eq(queueJobs.id, id));
    return { id, binding, where, tenant };
}
type Scope = ReturnType<typeof cleanupScope>;
type Batch = { ids: string[]; collection: string; messages: number; funnel: number };

export async function previousCleanup(tx: PrivacyTx, scope: Scope): Promise<Batch | null | undefined> {
    const [job] = await tx.select().from(queueJobs).where(scope.where);
    if (!job) return undefined;
    const payload = job.payload as Batch & { binding: string };
    if (payload.binding !== scope.binding || ![waiting, 'completed'].includes(job.status) ||
        !Array.isArray(payload.ids) || !payload.ids.every(id => typeof id === 'string' && id.length > 0)) return null;
    return payload;
}

export async function stageCleanup(tx: PrivacyTx, scope: Scope, keys: string[], messages: number, funnel: number) {
    const rows = await tx.select({ id: frankEvents.id }).from(frankEvents).where(and(
        eq(frankEvents.tenantId, scope.tenant), inArray(frankEvents.sessionId, keys)));
    const ids = rows.map(row => row.id);
    const payload = { ids, collection: getQdrantCollectionName(), messages, funnel, binding: scope.binding };
    await tx.insert(queueJobs).values({
        id: scope.id, tenantId: scope.tenant, type, payload,
        status: ids.length ? waiting : 'completed', completedAt: ids.length ? null : new Date(),
    });
    return payload;
}

export async function finishCleanup(scope: Scope, batch: Batch) {
    if (!batch.ids.length) return true;
    try {
        if (batch.collection !== getQdrantCollectionName()) return false;
        await vectorPurgeService.deleteEvents(scope.tenant, batch.ids);
        const db = await getDb();
        await db.update(queueJobs).set({
            status: 'completed', completedAt: new Date(),
            payload: { ...batch, binding: scope.binding, ids: [] },
        }).where(and(scope.where, eq(queueJobs.status, waiting)));
        return true;
    } catch {
        // Also safe after a lost acknowledgement. Replaying the immutable IDs is idempotent.
        return false;
    }
}
