import { afterEach, beforeEach, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

let root: string;
const write = (name: string, text: string) => writeFileSync(join(root, name), text);
const mock = `
globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body || '{}');
  console.log('WIRE ' + JSON.stringify(body));
  return Response.json({result:{}, data:body.input?.map((_,i)=>({embedding:[body.model === 'malformed' ? 'PRIVATE' : i]}))});
};`;
function run(...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
    'scripts/ingest-docs-to-qdrant.mjs', '--tenantId', 'fixture-a', ...args],
  { cwd:root, encoding:'utf8', env:{ NODE_ENV:'test', DEFAULT_EMBED_MODEL:'fixture' } });
  const wire = result.stdout.split('\n').filter(s => s.startsWith('WIRE ')).map(s => JSON.parse(s.slice(5)));
  return { status:result.status, wire, output:result.stdout + result.stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rag-fixture-'));
  for (const dir of ['scripts','docs','src/core/ai/retrieval']) mkdirSync(join(root,dir), {recursive:true});
  for (const path of ['scripts/ingest-docs-to-qdrant.mjs', 'src/core/ai/retrieval/documents.mjs', 'src/core/ai/redact.mjs']) copyFileSync(path, join(root,path));
  write('README.md', '---\nPRIVATE\n---\n' + 'a '.repeat(396) + 'fixture@example.invalid end ' + 'b'.repeat(150));
  write('docs/README.md', 'GUIDE');
  write('docs/brand-identity.md', 'BRAND');
  write('docs/other.md', 'PRIVATE');
});
afterEach(() => rmSync(root, { recursive:true, force:true }));

it('sends only sanitized approved chunks to embeddings and only tenant references to the index', () => {
  const { status, wire, output } = run('--searchQuery', 'find fixture@example.invalid');
  expect(status).toBe(0);
  expect(output).not.toMatch(/PRIVATE|fixture@/);
  const text = 'a '.repeat(396) + '[REDACTED_EMAIL] end ' + 'b'.repeat(150);
  expect(wire.flatMap(b => b.input ?? [])).toEqual([text.slice(0,800).trim(), text.slice(680), 'GUIDE','BRAND','find [REDACTED_EMAIL]']);
  const points = wire.flatMap(b => b.points ?? []);
  expect(points).toHaveLength(4);
  for (const {payload} of points) expect(payload).toEqual({tenant_id:'fixture-a', source:'repo',
    path:expect.stringMatching(/^(README|docs\/(README|brand-identity))\.md$/), chunk_index:expect.any(Number), created_at:expect.any(String)});
  const other = run('--paths=README.md', '--searchQuery', 'guide');
  expect(other.wire.flatMap(b => b.points ?? [])).toHaveLength(2);
  expect(other.wire.at(-1).filter.must).toContainEqual({key:'tenant_id',match:{value:'fixture-a'}});
});

it('rejects the whole batch before transport on invalid input', () => {
  for (const arg of ['--paths=docs/other.md','--paths=README.md,docs','--paths=../README.md','--paths=docs/../README.md',
    '--paths=/README.md','--paths=','--chunkSize=801','--overlap=0','--format=txt']) {
    expect(run(arg), arg).toMatchObject({status:1, wire:[]});
  }
  write('docs/README.md','binary\0data');
  expect(run()).toMatchObject({status:1, wire:[]});
  renameSync(join(root,'docs/README.md'), join(root,'docs/raw'));
  mkdirSync(join(root,'docs/README.md'));
  expect(run()).toMatchObject({status:1, wire:[]});
});

it('rejects symlinks at file and ancestor levels before transport', () => {
  renameSync(join(root,'docs'), join(root,'real'));
  symlinkSync('real',join(root,'docs'));
  expect(run()).toMatchObject({status:1, wire:[]});
  renameSync(join(root,'README.md'),join(root,'other.md'));
  symlinkSync('other.md',join(root,'README.md'));
  expect(run('--paths','README.md')).toMatchObject({status:1, wire:[]});
});

it('does not forward unexpected text from an embedding response to the index', () => {
  const { status, wire, output } = run('--embedModel', 'malformed');
  expect(wire.flatMap(b => b.points ?? [])).toEqual([]);
  expect(status).toBe(1);
  expect(output).not.toContain('PRIVATE');
});
