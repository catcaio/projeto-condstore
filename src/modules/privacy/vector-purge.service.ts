import { deletePointsByFilter, getQdrantCollectionName } from '@/infra/vector/qdrant.client';

export class VectorPurgeService {
    // Only the operation snapshot may determine the event IDs. Never expand by phone on retry.
    async deleteEvents(tenantId: string, ids: string[]) {
        for (let start = 0; start < ids.length; start += 256) {
            const response = await deletePointsByFilter(getQdrantCollectionName(), {
                must: [
                    { key: 'tenant_id', match: { value: tenantId } },
                    { key: 'event_id', match: { any: ids.slice(start, start + 256) } },
                ],
            });
            const body = response.body as { result?: { status?: string } } | undefined;
            if (body?.result?.status !== 'completed') throw new Error('VECTOR_CLEANUP_UNCONFIRMED');
        }
    }
}

export const vectorPurgeService = new VectorPurgeService();
