import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chunkSize, overlap, documents, documentChunks, validateDocument } from '../src/core/ai/retrieval/documents.mjs';
import { piiRedactor } from '../src/core/ai/redact.mjs';

function parseArgs(argv) {
  const out = Object.create(null);
  const keys = ['paths', 'tenantId', 'collection', 'chunkSize', 'overlap', 'limitFiles', 'embedModel', 'searchQuery', 'searchLimit'];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i].replace(/^--/, '');
    const split = token.indexOf('=');
    const key = split < 0 ? token : token.slice(0, split);
    const value = split < 0 ? argv[++i] : token.slice(split + 1);
    if (!keys.includes(key) || key in out || !value || value.startsWith('--')) throw new Error('Invalid argument');
    out[key] = value;
  }
  return out;
}

function getEnv(name, fallback) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : fallback;
}

function getRequiredEnv(name) {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
}

function sha1Hex(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function sha1ToDeterministicUuid(sha1) {
  const hex = String(sha1).replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  const base = (hex.length >= 32 ? hex.slice(0, 32) : hex.padEnd(32, '0')).split('');
  base[12] = '5';
  const variantNibble = parseInt(base[16], 16);
  base[16] = ((variantNibble & 0x3) | 0x8).toString(16);
  const h = base.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function qdrantHeaders(hasBody) {
  const headers = {};
  if (hasBody) headers['content-type'] = 'application/json';
  const apiKey = process.env.QDRANT_API_KEY?.trim();
  if (apiKey) headers['api-key'] = apiKey;
  return headers;
}

async function qdrantRequest(baseUrl, requestPath, { method = 'GET', body } = {}) {
  const hasBody = body !== undefined;
  const res = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers: qdrantHeaders(hasBody),
    body: hasBody ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text().catch(() => '');
  let parsed;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    throw new Error(`Qdrant request failed (${res.status})`);
  }
  return parsed;
}

async function ensureCollection(qdrantUrl, collection) {
  try {
    await qdrantRequest(qdrantUrl, `/collections/${encodeURIComponent(collection)}`, { method: 'GET' });
    return { ensured: false };
  } catch (err) {
    if (!String(err?.message ?? err).includes('(404)')) throw err;
  }

  try {
    await qdrantRequest(qdrantUrl, `/collections/${encodeURIComponent(collection)}`, {
      method: 'PUT',
      body: { vectors: { size: 768, distance: 'Cosine' } },
    });
    return { ensured: true };
  } catch (err) {
    if (String(err?.message ?? err).includes('(409)')) return { ensured: false };
    throw err;
  }
}

async function upsertPoints(qdrantUrl, collection, points) {
  const endpoint = `/collections/${encodeURIComponent(collection)}/points?wait=true`;
  try {
    return await qdrantRequest(qdrantUrl, endpoint, { method: 'POST', body: { points } });
  } catch (err) {
    if (!String(err?.message ?? err).includes('(400)')) throw err;
    return qdrantRequest(qdrantUrl, endpoint, { method: 'PUT', body: { points } });
  }
}

async function embedBatch(baseUrl, model, texts) {
  const headers = { 'content-type': 'application/json' };
  const apiKey = process.env.LMSTUDIO_API_KEY || process.env.OPENAI_API_KEY;
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${baseUrl}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, input: texts }),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Embeddings failed (${res.status})`);
  }

  const body = JSON.parse(text);
  const vectors = (body?.data ?? []).map((item, index) => {
    const vector = item?.embedding;
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)
      || (item.index !== undefined && item.index !== index)) throw new Error('Invalid embedding');
    return vector;
  });
  if (vectors.length !== texts.length) {
    throw new Error(`Embeddings count mismatch: expected ${texts.length}, got ${vectors.length}`);
  }
  return vectors;
}

async function embedTexts(embedBaseUrl, embedModel, texts, batchSize = 32) {
  const all = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const vectors = await embedBatch(embedBaseUrl, embedModel, batch);
    all.push(...vectors);
  }
  return all;
}

function parseSearchLimit(args) {
  const n = Number.parseInt(args.searchLimit || '3', 10);
  if (!Number.isFinite(n) || n <= 0) return 3;
  return Math.min(n, 10);
}

async function searchPoints(qdrantUrl, collection, vector, tenantId, limit = 3) {
  return qdrantRequest(qdrantUrl, `/collections/${encodeURIComponent(collection)}/points/search`, {
    method: 'POST',
    body: {
      vector,
      limit,
      with_payload: false,
      filter: {
        must: [{ key: 'path', match: { any: documents } }, { key: 'tenant_id', match: { value: tenantId } },
          { key: 'source', match: { value: 'repo' } }, { is_empty: { key: 'event_id' } }],
      },
    },
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (resolve(process.cwd(), 'scripts/ingest-docs-to-qdrant.mjs') !== fileURLToPath(import.meta.url)) {
    throw new Error('Run from repository root');
  }
  const tenantId = (args.tenantId || process.env.TENANT_ID || '').trim();
  if (!tenantId) {
    console.error('❌ ERRO: tenantId é obrigatório.');
    process.exit(1);
  }
  const requestedPaths = args.paths ? args.paths.split(',') : documents;
  if ((args.chunkSize && args.chunkSize !== String(chunkSize)) || (args.overlap && args.overlap !== String(overlap))
    || (args.limitFiles && !/^[1-9][0-9]*$/.test(args.limitFiles))) throw new Error('Invalid document options');
  for (const path of requestedPaths) await validateDocument(path);
  const files = [...new Set(requestedPaths)].slice(0, Number(args.limitFiles ?? documents.length));
  const collection = (args.collection || getEnv('QDRANT_COLLECTION', 'condstore_docs')).trim();
  const qdrantUrl = getEnv('QDRANT_URL', 'http://127.0.0.1:6333').replace(/\/$/, '');
  const embedBaseUrl = getEnv('DEFAULT_LMSTUDIO_BASE_URL', 'http://127.0.0.1:1234/v1').replace(/\/$/, '');
  const embedModel = args.embedModel || getRequiredEnv('DEFAULT_EMBED_MODEL');
  const searchQuery = piiRedactor.sanitizeInput(args.searchQuery || '');
  const searchLimit = parseSearchLimit(args);

  const createdAt = new Date().toISOString();
  const records = [];
  let skippedEmpty = 0;
  for (const filePath of files) {
    const chunks = await documentChunks(filePath);
    if (!chunks.length) skippedEmpty++;
    chunks.forEach((text, chunkIndex) => {
      if (!text) return;
      const pointId = sha1ToDeterministicUuid(sha1Hex(`${tenantId}:${filePath}:${chunkIndex}`));
      records.push({ pointId, filePath, chunkIndex, text, createdAt });
    });
  }
  if (records.length) await ensureCollection(qdrantUrl, collection);

  console.log('DOCS_INGEST_SOURCE', JSON.stringify({
    filesProcessed: files.length,
    chunksPrepared: records.length,
    skippedEmpty,
  }, null, 2));

  const BATCH = 32;
  let upsertedPoints = 0;

  for (let i = 0; i < records.length; i += BATCH) {
    const batch = records.slice(i, i + BATCH);
    const vectors = await embedTexts(embedBaseUrl, embedModel, batch.map((r) => r.text), BATCH);

    const points = batch.map((item, idx) => ({
      id: item.pointId,
      vector: vectors[idx],
      payload: {
        tenant_id: tenantId,
        source: 'repo',
        path: item.filePath,
        chunk_index: item.chunkIndex,
        created_at: item.createdAt,
      },
    }));

    await upsertPoints(qdrantUrl, collection, points);
    upsertedPoints += points.length;

    console.log('UPSERT_BATCH_OK', JSON.stringify({
      batchIndex: Math.floor(i / BATCH) + 1,
      batchSize: points.length,
      upsertedPoints,
    }, null, 2));
  }

  if (searchQuery) {
    const [queryVector] = await embedTexts(embedBaseUrl, embedModel, [searchQuery], 1);
    const searchRes = await searchPoints(qdrantUrl, collection, queryVector, tenantId, searchLimit);
    const top = Array.isArray(searchRes?.result)
      ? searchRes.result.map((item) => ({
          score: Number.isFinite(item?.score) ? item.score : null,
        }))
      : [];
    console.log('QDRANT_SEARCH_TOP', JSON.stringify({ top }, null, 2));
  }
}

main().catch(() => {
  console.error('DOCS_INGEST_FATAL');
  process.exit(1);
});
