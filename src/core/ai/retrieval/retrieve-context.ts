import { createHash } from 'node:crypto';
import { documentChunks, documents } from './documents.mjs';
import { piiRedactor } from '../pii-redactor';
import { embed } from '@/infra/ai/embeddings.client';
import { getQdrantCollectionName, searchPoints } from '@/infra/vector/qdrant.client';
import { endUserConsentRepository } from '@/infra/repositories/end-user-consent.repository';

export type RetrievedChunk = {
  score: number;
  text: string;
  meta: {
    event_id: string;
    created_at: string;
    correlation_id?: string;
    route?: string;
    source?: string;
    path?: string;
    chunk_index?: number;
  };
};

interface RetrieveContextInput {
  tenantId: string;
  query: string;
  limit?: number;
}

type RetrieveContextResult = {
  query: string;
  chunks: RetrievedChunk[];
  cacheHit?: boolean;
};

interface RetrieveContextMultiInput {
  tenantId: string;
  query: string;
  docsLimit?: number;
  chatLimit?: number;
  phoneHash?: string;
}

export type RetrieveContextMultiResult = {
  query: string;
  docs: RetrievedChunk[];
  chat: RetrievedChunk[];
  chunks: RetrievedChunk[];
  cacheHit?: boolean;
};

interface QdrantSearchItem {
  score?: number;
  payload?: Record<string, unknown>;
}

interface QdrantSearchBody {
  result?: QdrantSearchItem[];
}

const fields = ['tenant_id', 'source', 'path', 'chunk_index', 'created_at'];
type Reference = { path: string; index: number; score: number; created: string };
const docCache = new Map<string, { expires: number; refs: Reference[] }>();

function reference({ score, payload }: QdrantSearchItem, tenant: string): Reference | undefined {
  if (!payload || payload.tenant_id !== tenant || payload.source !== 'repo'
    || Object.keys(payload).some(key => key !== 'text' && !fields.includes(key))
    || typeof score !== 'number' || !Number.isFinite(score)) return;
  const { path, chunk_index: index, created_at: created } = payload;
  if (typeof path !== 'string' || !documents.includes(path)
    || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0
    || typeof created !== 'string' || !Number.isFinite(Date.parse(created))) return;
  return { path, index, score, created: new Date(created).toISOString() };
}

export async function retrieveContext(input: RetrieveContextInput): Promise<RetrieveContextResult> {
  const tenant = input.tenantId.trim();
  const query = piiRedactor.sanitizeInput(input.query);
  const limit = Math.max(0, Math.min(40, input.limit ?? 5));
  if (!tenant || !query || !limit) return { query, chunks: [] };
  const collection = getQdrantCollectionName();
  const key = JSON.stringify(['docs-v2', tenant, collection, createHash('sha256').update(query).digest('hex')]);
  const cached = docCache.get(key);
  let refs = cached && cached.expires > Date.now() ? cached.refs : undefined;
  const cacheHit = !!refs;
  if (!refs) {
    const [vector] = await embed([query]);
    if (!vector?.length) return { query, chunks: [] };
    const response = await searchPoints(collection, vector, {
      must: [
        { key: 'tenant_id', match: { value: tenant } },
        { key: 'source', match: { value: 'repo' } },
        { key: 'path', match: { any: [...documents] } },
        ...['event_id', 'userText', 'systemText', 'assistantText', 'correlation_id', 'route']
          .map(key => ({ is_empty: { key } })),
      ],
    }, 40, [...fields]);
    const points = (response.body as QdrantSearchBody | undefined)?.result;
    if (response.status !== 200 || !Array.isArray(points)) return { query, chunks: [] };
    refs = points.map(point => reference(point, tenant)).filter((r): r is Reference => !!r);
    if (refs.length) {
      if (docCache.size >= 256) docCache.delete(docCache.keys().next().value!);
      docCache.set(key, { expires: Date.now() + 60_000, refs });
    }
  }

  const chunks: RetrievedChunk[] = [];
  const files = new Map<string, string[]>();
  for (const { path, index, score, created } of refs) {
    if (!files.has(path)) files.set(path, await documentChunks(path).catch(() => []));
    const text = files.get(path)![index];
    const id = `repo:${path}:${index}`;
    if (!text || chunks.some(c => c.meta.event_id === id)) continue;
    chunks.push({ score, text, meta: { event_id: id, created_at: created, source: 'repo', path, chunk_index: index } });
    if (chunks.length >= limit) break;
  }
  return { query, chunks, cacheHit };
}

export async function retrieveContextMulti(input: RetrieveContextMultiInput): Promise<RetrieveContextMultiResult> {
  const tenantId = input.tenantId.trim();
  const query = piiRedactor.sanitizeInput(input.query);
  const empty = { query, docs: [], chat: [], chunks: [], cacheHit: false };
  if (!tenantId || !query || (input.docsLimit ?? 3) <= 0) return empty;
  if (input.phoneHash) {
    const consent = await endUserConsentRepository.getConsent(tenantId, input.phoneHash);
    if (consent?.consentGiven !== true) {
      await endUserConsentRepository.incrementBlockedAttempts(tenantId, input.phoneHash);
      return empty;
    }
  }
  const result = await retrieveContext({ tenantId, query, limit: Math.min(10, input.docsLimit ?? 3) });
  return { ...result, docs: result.chunks, chat: [] };
}
