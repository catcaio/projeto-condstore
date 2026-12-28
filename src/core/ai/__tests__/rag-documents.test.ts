import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { retrieveContext, retrieveContextMulti } from '../retrieval/retrieve-context';
import { getAIProvider } from '../llm-gateway';

const f = vi.hoisted(() => ({
  embed: vi.fn(), search: vi.fn(), consent: vi.fn(), chat: vi.fn(), read: vi.fn(), sql: vi.fn(),
}));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readFile: f.read,
}));
vi.mock('@/infra/db', () => ({ getDb: f.sql }));
vi.mock('@/infra/ai/embeddings.client', () => ({ embed: f.embed }));
vi.mock('@/infra/vector/qdrant.client', () => ({ getQdrantCollectionName: () => 'fixture', searchPoints: f.search }));
vi.mock('@/infra/repositories/end-user-consent.repository', () => ({
  endUserConsentRepository: { getConsent: f.consent, incrementBlockedAttempts: vi.fn() },
}));
vi.mock('../providers/openai-compatible.provider', () => ({
  OpenAICompatibleProvider: class { chat = f.chat; },
}));
vi.mock('../tenant-state-resolver', () => ({ getTenantState: async () => ({ state: 'unlocked' }) }));
vi.mock('../prompt-registry', () => ({ promptRegistry: { getActivePrompt: async () => null } }));
vi.mock('../model-registry', () => ({ resolveFrankModelVersion: () => [{ id: 'fixture' }, 'default'] }));
vi.mock('@/infra/repositories/tenant-ai-provider.repository', () => ({ tenantAiProviderRepository: { getProviderConfig: async () => null } }));
vi.mock('@/infra/repositories/frank-events.repository', () => ({ frankEventsRepository: { insertEvent: vi.fn() } }));
vi.mock('@/infra/repositories/token-usage-events.repository', () => ({ tokenUsageEventsRepository: { insertUsageEvent: vi.fn() } }));
vi.mock('@/infra/rate-limit/redis-rate-limiter', () => ({ checkRedisRateLimit: async () => ({ allowed: true }) }));
vi.mock('@/infra/security/circuit-breaker', () => ({ circuitBreaker: { isOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn() } }));

const tenantId = 'fixture-a';
const meta = { tenant_id: tenantId, created_at: '2020-01-01T00:00:00.000Z' };
const doc = { ...meta, source: 'repo', path: 'README.md', chunk_index: 0 };
const event = { ...meta, event_id: 'removed', text: 'PRIVATE_CHAT' };
const results = (...payloads: object[]) => ({ status: 200, body: { result: payloads.map(payload => ({ score: 0.99, payload })) } });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('RAG_ENABLED_DEFAULT', 'true');
  vi.stubEnv('RAG_CHAT_MAX_CHUNKS', '10');
  vi.stubEnv('DEFAULT_EMBED_MODEL', 'fixture');
  vi.stubEnv('DEFAULT_LMSTUDIO_MODEL', 'fixture');
  vi.stubEnv('DEFAULT_LMSTUDIO_BASE_URL', 'http://127.0.0.1:1234');
  f.chat.mockResolvedValue({ raw: {}, text: 'ok' });
  f.consent.mockResolvedValue({ consentGiven: true });
  f.embed.mockResolvedValue([[1]]);
  f.read.mockResolvedValue('PUBLIC_GUIDE fixture@example.invalid');
  f.search.mockResolvedValue(results(event, { ...doc, text: 'PRIVATE_VECTOR' }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('ignores a pre-purge mixed cache and limits the prompt to current repo documents across subjects and reacceptance', async () => {
  const query = 'same query';
  const legacy = tenantId + ':' + createHash('sha1').update(query).digest('hex');
  const original = Map.prototype.get;
  let legacyReads = 0;
  vi.spyOn(Map.prototype, 'get').mockImplementation(function(this: Map<unknown, unknown>, key) {
    if (key === legacy) {
      legacyReads++;
      return { expiresAt: Date.now()+60000, maxLimit: 40, chunks: [
        { score: 1, text: 'PRIVATE_CACHE', meta: { event_id: 'removed', created_at: meta.created_at } },
      ] };
    }
    return original.call(this, key);
  });
  const first = await retrieveContextMulti({ tenantId, query, phoneHash:'subject-a' });
  expect.soft(first.chat).toEqual([]);
  expect.soft(first.docs[0]?.text).toContain('PUBLIC_GUIDE');
  if (first.docs.length) first.docs[0].text = 'PRIVATE_MUTATION';
  // Simulated erasure: SQL source gone, stale vector and legacy cache still present.
  f.sql.mockRejectedValue(Error('removed'));
  f.consent.mockResolvedValueOnce({ consentGiven:false });
  expect((await retrieveContextMulti({tenantId,query,phoneHash:'subject-a'})).chunks).toEqual([]);
  f.read.mockResolvedValue('PUBLIC_UPDATED');
  const provider = await getAIProvider(tenantId);
  for (const sessionId of ['subject-b', 'subject-a']) {
    await provider.chat({ tenantId, user:query, sessionId, system:'base' });
    const input = f.chat.mock.calls.at(-1)![0];
    expect.soft(input.system).toContain('PUBLIC_UPDATED');
    expect.soft(JSON.stringify(input)).not.toMatch(/PRIVATE|Memória|fixture@/);
    expect.soft(input.metadata).toMatchObject({ ragChatChunks:0, ragCacheHit:true });
  }
  expect(legacyReads).toBe(0);
  expect(f.sql).not.toHaveBeenCalled();
  expect(f.search).toHaveBeenCalledTimes(1);
  expect(f.search.mock.calls[0][4]).toEqual(["tenant_id", "source", "path", "chunk_index", "created_at"]);
  expect(f.search.mock.calls[0][2].must).toEqual(expect.arrayContaining([
    { key:'tenant_id', match:{value:tenantId} }, { key:'source', match:{value:'repo'} },
  ]));
  expect((await retrieveContext({tenantId:'fixture-b',query})).chunks).toEqual([]);
  expect(f.search).toHaveBeenCalledTimes(2);
});

it('rejects mixed and unscoped points without touching chat text or falling back to SQL', async () => {
  const read = vi.fn(() => 'PRIVATE_CHAT');
  f.search.mockResolvedValue(results({ ...event, get text() { return read(); } }, { ...doc, ...event },
    { ...doc, tenant_id:undefined }, { ...doc, tenant_id:'other' }, { ...doc, path:'docs/../README.md' },
    { ...doc, chunk_index:-1 }, { ...doc, userText:'PRIVATE_CHAT' }));
  expect((await retrieveContext({tenantId,query:'bad sources'})).chunks).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.sql).not.toHaveBeenCalled();
  expect((await retrieveContextMulti({tenantId, query:'chat only', docsLimit:0,chatLimit:5})).chunks).toEqual([]);
  expect(f.search).toHaveBeenCalledTimes(1);
});

it('never uses cached text on source, consent or provider failure and preserves sanitized input', async () => {
  const query = 'failure fixture@example.invalid';
  const provider = await getAIProvider(tenantId);
  const send = () => provider.chat({tenantId,user:query,sessionId:'subject-a',system:'base'});
  await send();
  expect(f.chat.mock.calls[0][0].system).toContain('PUBLIC_GUIDE');
  f.read.mockRejectedValueOnce(Error('unavailable'));
  await send();
  f.consent.mockRejectedValueOnce(Error('sql'));
  await send();
  f.search.mockRejectedValueOnce(Error('provider'));
  await provider.chat({tenantId,user:query+' other',sessionId:'subject-a',system:'base'});
  for (const [input] of f.chat.mock.calls) expect(JSON.stringify(input)).not.toMatch(/fixture@|PRIVATE/);
  for (const [input] of f.chat.mock.calls.slice(1)) expect(input.system).toBe('base');
  expect(JSON.stringify(f.embed.mock.calls)).not.toContain('fixture@');
});
