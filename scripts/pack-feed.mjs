// Both commands inspect the same ZIPs. Only the signing command handles a key.
import { createHash } from 'node:crypto';
import {
  closeSync, createReadStream, lstatSync, openSync, readdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  DEFAULT_PACKS_MAX_COMPRESSION_RATIO,
  DEFAULT_PACKS_MAX_ENTRIES,
  DEFAULT_PACKS_MAX_UNCOMPRESSED_BYTES,
  enforceDeclaredLimits,
  enforceEntryNames,
  isZipFilename,
  missingManifestMessage,
  parseCentralDirectory,
} from '../desktop/main/backend/packs/pack-archive-rules.ts';
import { MAX_PACK_ARCHIVE_BYTES } from '../desktop/main/backend/packs/pack-size-limits.ts';

const desktop = createRequire(new URL('../desktop/package.json', import.meta.url));
const JSZip = desktop('jszip');
const Ajv2020 = desktop('ajv/dist/2020');
const ajv = new Ajv2020({ strict: false });
desktop('ajv-formats')(ajv);
const contracts = createRequire(import.meta.url);
const validManifest = ajv.compile(contracts('../contracts/pack.schema.json'));
const feedSchema = contracts('../contracts/pack-feed.schema.json');
const validFeed = ajv.compile(feedSchema);
const validDate = ajv.compile({ type: 'string', format: 'date-time' });

// Drafts contain only packs and cannot carry an old or fabricated signature.
const draftSchema = structuredClone(feedSchema);
delete draftSchema.$id;
delete draftSchema.properties.app;
draftSchema.required.push('generated_at');
draftSchema.properties.packs.minItems = 1;
draftSchema.$defs.packEntry.properties.versions.minItems = 1;
const entry = draftSchema.$defs.versionEntry;
entry.required = entry.required.filter((name) => name !== 'signature');
delete entry.properties.signature;
const validDraft = ajv.compile(draftSchema);

const JSON_LIMIT = 5 * 1024 * 1024;
const limits = {
  maxEntries: DEFAULT_PACKS_MAX_ENTRIES,
  maxUncompressedBytes: DEFAULT_PACKS_MAX_UNCOMPRESSED_BYTES,
  maxCompressionRatio: DEFAULT_PACKS_MAX_COMPRESSION_RATIO,
};

function check(validate, data, label) {
  if (!validate(data)) throw new Error(`${label}: ${ajv.errorsText(validate.errors)}`);
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`${label} must contain valid UTF-8 JSON.`);
  }
}

function directoryUrl(value) {
  const message = 'Base URL must be an HTTPS directory without credentials, query or fragment.';
  if (!/^https:\/\/[^/]/i.test(value) || /[?#\\\x00-\x20\x7f]/.test(value)) throw new Error(message);
  const url = URL.parse(value);
  if (!url || url.username || url.password || value.split('/')[2].includes('@')) {
    throw new Error(message);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

async function readArchive(path) {
  const file = lstatSync(path);
  if (!file.isFile() || !file.size || file.size > MAX_PACK_ARCHIVE_BYTES) {
    throw new Error(`${path} must be a regular ZIP file of 1 to ${MAX_PACK_ARCHIVE_BYTES} bytes.`);
  }
  const bytes = Buffer.allocUnsafe(file.size);
  let offset = 0;
  // end is inclusive. Read at most one byte beyond the size we checked.
  for await (const chunk of createReadStream(path, { end: file.size })) {
    if (offset + chunk.length > bytes.length) throw new Error(`${path} grew while being read.`);
    offset += chunk.copy(bytes, offset);
  }
  if (offset !== bytes.length) throw new Error(`${path} changed while being read.`);
  return bytes;
}

function readManifestBytes(file, expected) {
  // Bound actual decompression independently of the untrusted declared length.
  return new Promise((resolve, reject) => {
    const bytes = Buffer.allocUnsafe(expected);
    let offset = 0;
    const stream = file.internalStream('nodebuffer');
    stream.on('data', (chunk) => {
      if (offset + chunk.length > expected) {
        stream.pause();
        reject(new Error('pack.json exceeds its declared size.'));
        return;
      }
      offset += chunk.copy(bytes, offset);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (offset !== expected) reject(new Error('Wrong pack.json size.'));
      else resolve(bytes);
    });
    stream.resume();
  });
}

async function manifestFor(bytes, name) {
  const fail = (message) => new Error(message);
  const { entries } = parseCentralDirectory(bytes, name, fail);
  enforceDeclaredLimits(entries, limits, name, fail);
  enforceEntryNames(entries, name, fail);
  for (const item of entries) {
    if (item.flags & 1) throw new Error(`${name}: encrypted ZIP entries are not supported.`);
    if (![0, 8].includes(item.compressionMethod)) throw new Error(`${name}: unsupported ZIP compression.`);
  }
  const header = entries.find((item) => item.name === 'pack.json');
  if (!header) throw new Error(missingManifestMessage(name));
  const fileType = (header.externalAttributes >>> 16) & 0o170000;
  if ((fileType && fileType !== 0o100000) || (header.externalAttributes & 0x10)) {
    throw new Error(`${name}: pack.json must be a regular file.`);
  }
  if (header.uncompressedSize > JSON_LIMIT) throw new Error(`${name}: pack.json exceeds 5 MiB.`);
  const zip = await JSZip.loadAsync(bytes);
  const file = zip.file('pack.json');
  if (!file || file.unsafeOriginalName !== 'pack.json') throw new Error(missingManifestMessage(name));
  const manifest = parseJson(await readManifestBytes(file, header.uncompressedSize), 'pack.json');
  check(validManifest, manifest, `${name}/pack.json`);
  return manifest;
}

export async function assemble({ packs, baseUrl, generatedAt, publishedAt }) {
  const prefix = directoryUrl(baseUrl);
  check(validDate, generatedAt, '--generated-at');
  if (publishedAt !== undefined) check(validDate, publishedAt, '--published-at');

  const names = readdirSync(packs).filter(isZipFilename).sort();
  if (!names.length) throw new Error('Pack directory contains no .zip archives.');
  const groups = new Map();
  const seen = new Set();
  let entryBytes = 0;
  for (const name of names) {
    const bytes = await readArchive(join(packs, name));
    const manifest = await manifestFor(bytes, name);
    const { id, version, supersedes } = manifest;
    const identity = `${id}@${version}`;
    if (seen.has(identity)) throw new Error(`Duplicate pack version: ${identity}.`);
    seen.add(identity);
    if (!groups.has(id)) groups.set(id, { pack_id: id, versions: [] });
    const item = {
      version,
      published_at: publishedAt ?? manifest.published_at,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size_bytes: bytes.length,
      download_url: prefix + encodeURIComponent(name),
      ...(supersedes ? { supersedes } : {}),
    };
    // Bound the running inventory, even before formatting the entire document.
    entryBytes += Buffer.byteLength(JSON.stringify(item));
    if (entryBytes > JSON_LIMIT) throw new Error('Feed exceeds 5 MiB.');
    groups.get(id).versions.push(item);
  }
  return { schema_version: 1, generated_at: generatedAt, packs: [...groups.values()] };
}

export function formatFeed(document, signed) {
  check(signed ? validFeed : validDraft, document, signed ? 'Signed feed' : 'Pack feed draft');
  const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
  if (bytes.length > JSON_LIMIT) throw new Error('Feed exceeds 5 MiB.');
  return bytes;
}

export async function reviewDraft(bytes, packs) {
  const draft = parseJson(bytes, 'Reviewed draft');
  check(validDraft, draft, 'Reviewed draft');
  const first = draft.packs[0].versions[0];
  // The publisher chooses the destination and either one date for all packs
  // or the dates from the manifests. Rebuild every other field from the ZIPs.
  const uniform = draft.packs.every((group) =>
    group.versions.every((item) => item.published_at === first.published_at));
  const current = await assemble({
    packs,
    baseUrl: new URL('.', first.download_url).href,
    generatedAt: draft.generated_at,
    publishedAt: uniform ? first.published_at : undefined,
  });
  if (!isDeepStrictEqual(current, draft)) {
    throw new Error('The reviewed draft does not match the current pack inventory.');
  }
  return current;
}

// Reserve all destinations before writing either member of a signed pair.
// A crash may still leave partial files. Only publish from completed staging.
export function writeNewFiles(outputs) {
  const created = [];
  const errors = [];
  try {
    for (const [path, bytes] of outputs) {
      created.push({ path, bytes, fd: openSync(path, 'wx') });
    }
    for (const { fd, bytes } of created) writeFileSync(fd, bytes);
  } catch (error) {
    errors.push(error);
  } finally {
    for (const { fd } of created) {
      try { closeSync(fd); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length) {
    for (const { path } of created) {
      try { unlinkSync(path); } catch (error) { errors.push(error); }
    }
    throw new Error(errors.map((error) => error.message).join('\n'));
  }
}
