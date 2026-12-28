import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runQdrantReindex } from '@/infra/vector/qdrant-reindex';

const spawn = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected child'); }));
vi.mock('node:child_process', () => ({ spawn }));

it('rejects default and explicit chat reindex before launching any child', async () => {
    for (const options of [{}, { chat: true }, { full: true, chat: true, docs: true }]) {
        await expect(runQdrantReindex({ tenantId: 'fixture', ...options })).rejects.toThrow('CHAT_REINDEX_SUSPENDED');
    }
    expect(spawn).not.toHaveBeenCalled();
});

it('has no standalone writer for retained events or stale selections', () => {
    const script = readFileSync('scripts/ingest-frank-events-to-qdrant.mjs', 'utf8');
    expect(script.trim()).toMatch(/^throw new Error\('CHAT_REINDEX_SUSPENDED'\);$/);
});

it('models retained SQL and a batch selected before purge against a simulated destination', async () => {
    const retained = ['event'];
    const destination = new Set(retained);
    const stale = [...retained];
    destination.clear();
    // Model the previous unconditional upsert with deterministic IDs.
    for (const batch of [stale, [...retained]]) {
        for (const id of batch) destination.add(id);
        expect(destination.has('event')).toBe(true);
        destination.clear();
        spawn.mockImplementationOnce(() => {
            for (const id of batch) destination.add(id);
            throw Error('unexpected writer');
        });
        await expect(runQdrantReindex({ tenantId: 'fixture', chat: true })).rejects.toThrow('CHAT_REINDEX_SUSPENDED');
        expect(destination.size).toBe(0);
    }
});
