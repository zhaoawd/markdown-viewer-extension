import { createHmac, randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { documentPath, InputError } from './path-guard';

const DOC_INLINE_MAX_BYTES = 512 * 1024;
// Divisible by 3 so non-final Base64 chunks contain complete triples (~480 KiB Base64).
const DOC_CHUNK_BYTES = 360 * 1024;

const secret = randomBytes(32);
const documents = new Map<string, string>();

export function register(file: string) {
  const id = createHmac('sha256', secret).update(file).digest('hex');
  documents.set(id, file);
  return { id, name: basename(file), uri: pathToFileURL(file).href };
}

export function lookup(id: string) {
  const file = documents.get(id);
  if (!file || documentPath(file) !== file) throw new InputError('Unknown document', 404);
  return file;
}

function revision(file: string) {
  try {
    const s = statSync(file);
    return [s.mtimeMs, s.size, s.ino].join(':');
  } catch { return ''; }
}

export function documentRevision(id: string): string | null {
  if (!documents.has(id)) return null;
  try {
    return revision(lookup(id)) || null;
  } catch (error) {
    if (error instanceof InputError || ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return null;
    throw error;
  }
}

export function snapshotChunk(id: string, offsetInput: unknown, expectedRev?: unknown) {
  const offset = offsetInput ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new InputError('Invalid document offset');
  }
  const file = lookup(id);
  const fd = openSync(file, 'r');
  try {
    const stat = statSync(file);
    const rev = [stat.mtimeMs, stat.size, stat.ino].join(':');
    if (offset > stat.size || (offset > 0 && typeof expectedRev === 'string' && expectedRev && expectedRev !== rev)) {
      throw new InputError('Document changed while loading', 409);
    }
    const size = stat.size;
    const len = Math.min(DOC_CHUNK_BYTES, Math.max(0, size - offset));
    const buffer = Buffer.allocUnsafe(len);
    let received = 0;
    while (received < len) {
      const bytesRead = readSync(fd, buffer, received, len - received, offset + received);
      if (!bytesRead) throw new InputError('Document changed while loading', 409);
      received += bytesRead;
    }
    const after = statSync(file);
    if (after.mtimeMs !== stat.mtimeMs || after.size !== stat.size || after.ino !== stat.ino) {
      throw new InputError('Document changed while loading', 409);
    }
    return {
      rev,
      chunked: true as const,
      data: buffer.toString('base64'),
      nextOffset: offset + received,
      size,
    };
  } finally {
    closeSync(fd);
  }
}

export function snapshot(id: string) {
  const file = lookup(id);
  const s = statSync(file);
  if (s.size > DOC_INLINE_MAX_BYTES) {
    return snapshotChunk(id, 0);
  }
  const rev = [s.mtimeMs, s.size, s.ino].join(':');
  return { rev, content: readFileSync(file, 'utf8') };
}
