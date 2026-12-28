import { constants } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { piiRedactor } from '../redact.mjs';

export const documents = Object.freeze(['README.md', 'docs/README.md', 'docs/brand-identity.md']);
export const chunkSize = 800;
export const overlap = 120;

/** @param {string} path */
export async function validateDocument(path) {
  if (!documents.includes(path)) throw new Error('Unapproved document');
  let file = process.cwd();
  for (const part of path.split('/')) {
    file = resolve(file, part);
    const stat = await lstat(file);
    if (stat.isSymbolicLink() || (part === 'docs' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error('Unsafe document');
    }
  }
  if (await realpath(file) !== file) throw new Error('Unexpected document path');
  return file;
}

/** @param {string} path */
export async function documentChunks(path) {
  const file = await validateDocument(path);
  const raw = await readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  if (/[\0\uFFFD]/.test(raw)) throw new Error('Expected UTF-8 Markdown');
  const content = piiRedactor.sanitizeInput(raw.replace(/\r\n?/g, '\n')
    .replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '')
    .replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n'));
  const chunks = [];
  for (let start = 0; start < content.length; start += chunkSize - overlap) {
    chunks.push(content.slice(start, start + chunkSize).trim());
    if (start + chunkSize >= content.length) break;
  }
  return chunks;
}
