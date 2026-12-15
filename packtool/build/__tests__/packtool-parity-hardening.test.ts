// packtool-parity-hardening.test.ts — AC4 acceptance check (issue #411).
//
// packtool is the OFFLINE mirror of the install-time gates. This file freezes
// the parity it must keep with the desktop/browser/python twins:
//
//   1. archive safety (build/zip-safety.ts) must honour the EOCD comment/end
//      bound and refuse duplicate entry names, exactly like the desktop
//      twin's findEocdOffset + duplicate-name refusal;
//   2. manifest validation (build/pack-json.ts) must enforce EVERY rule of
//      contracts/pack.schema.json (the authoritative schema), not a hand-picked
//      subset;
//   3. the signature canonical form (canonicalManifestBytes) must decode UTF-8
//      strictly, refuse lone surrogates and unsafe integers, and match the
//      python twin byte for byte;
//   4. base64 decoding must be strict (the python twin uses validate=True);
//   5. the model-id canonicalisation must trim (the python twin strips);
//   6. verifyPack must ANSWER {ok:false} for a manifest the schema rejects —
//      never raise a TypeError out of the verifier.
//
// RED AT BASE, GREEN AFTER THE FIX (frozen acceptance contract).
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { assertArchiveSafety } from '../zip-safety.js';
import {
  canonicalManifestBytes,
  modelIdMatches,
  validatePackManifest,
  verifyPackSignature,
  type TrustedKey,
} from '../pack-json.js';
import { verifyPack } from '../verify.js';

// ---------------------------------------------------------------------------
// A minimal raw zip writer (stored entries only). The verifier never
// decompresses, so the payload is trivial — but the archive is written byte
// by byte so the malformed shapes (trailing bytes, a lying comment length,
// duplicate names) survive verbatim.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC_TABLE[(c ^ (buf[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

interface RawEntry {
  name: string;
  data: string;
}

interface ZipOptions {
  /** Bytes appended AFTER the EOCD that no comment length accounts for. */
  trailingJunk?: number;
  /** A real archive comment (the EOCD comment-length field matches it). */
  comment?: string;
  /** Overwrite the EOCD comment-length field (a lying value). */
  commentLengthOverride?: number;
}

function buildZip(entries: RawEntry[], options: ZipOptions = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const payload = Buffer.from(entry.data, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(payload), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, payload);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt32LE(crc32(payload), 16);
    header.writeUInt32LE(payload.length, 20);
    header.writeUInt32LE(payload.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += 30 + name.length + payload.length;
  }
  const cdSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  const comment = Buffer.from(options.comment ?? '', 'utf8');
  eocd.writeUInt16LE(options.commentLengthOverride ?? comment.length, 20);
  const junk = Buffer.alloc(options.trailingJunk ?? 0, 0x41);
  return Buffer.concat([...parts, ...central, eocd, comment, junk]);
}

// ---------------------------------------------------------------------------
// Manifest corpus. Every entry names the schema rule it mirrors.
// ---------------------------------------------------------------------------
function baseManifest(): Record<string, unknown> {
  return {
    id: 'ac4-pack',
    name: 'AC4 pack',
    version: '1.0.0',
    published_at: '2026-12-13T00:00:00.000Z',
    source_class: 'user',
    embedding: { model_id: 'hash', dims: 8, normalize: true },
    chunking: { strategy: 'fixed-words', size: 256, overlap: 0 },
    docs: [
      { path: 'docs/a.json', sha256: 'a'.repeat(64), title: 'A', mime: 'application/json' },
    ],
  };
}

type Manifest = Record<string, unknown>;

function withManifest(patch: (manifest: Manifest) => void): unknown {
  const manifest = baseManifest();
  patch(manifest);
  return manifest;
}

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AC4 packtool archive safety parity (issue #411)', () => {
  it('refuses an archive with bytes after the EOCD that no comment length accounts for', () => {
    const zip = buildZip([{ name: 'pack.json', data: '{"id":"x"}' }], { trailingJunk: 8 });
    expect(() => assertArchiveSafety('trailing.zip', zip)).toThrow();
  });

  it('refuses an EOCD whose comment length does not match the archive end', () => {
    const zip = buildZip([{ name: 'pack.json', data: '{"id":"x"}' }], { commentLengthOverride: 8 });
    expect(() => assertArchiveSafety('lying-comment.zip', zip)).toThrow();
  });

  it('refuses duplicate entry names', () => {
    const zip = buildZip([
      { name: 'pack.json', data: '{"id":"x"}' },
      { name: 'docs/a.json', data: '{"title":"t"}' },
      { name: 'docs/a.json', data: '{"title":"u"}' },
    ]);
    expect(() => assertArchiveSafety('duplicate.zip', zip)).toThrow();
  });

  it('accepts an ordinary archive and one with a proper comment (intact controls)', () => {
    const plain = buildZip([
      { name: 'pack.json', data: '{"id":"x"}' },
      { name: 'docs/a.json', data: '{"title":"t"}' },
    ]);
    expect(() => assertArchiveSafety('plain.zip', plain)).not.toThrow();
    const commented = buildZip([{ name: 'pack.json', data: '{"id":"x"}' }], { comment: 'hello' });
    expect(() => assertArchiveSafety('commented.zip', commented)).not.toThrow();
  });
});

describe('AC4 manifest validation matches contracts/pack.schema.json (issue #411)', () => {
  const MALFORMED: Array<[string, unknown]> = [
    ['name longer than maxLength 200', withManifest((m) => { m['name'] = 'x'.repeat(201); })],
    ['published_at is not an RFC3339 date-time', withManifest((m) => { m['published_at'] = 'not-a-date'; })],
    ['published_at does not exist on the calendar', withManifest((m) => { m['published_at'] = '2026-02-30T00:00:00Z'; })],
    ['supersedes item is not id@semver', withManifest((m) => { m['supersedes'] = ['not-a-pack-ref']; })],
    ['embedding carries an unknown property', withManifest((m) => { (m['embedding'] as Manifest)['extra'] = 1; })],
    ['chunking carries an unknown property', withManifest((m) => { (m['chunking'] as Manifest)['extra'] = 1; })],
    ['docs[] entry carries an unknown property', withManifest((m) => {
      ((m['docs'] as Manifest[])[0] as Manifest)['extra'] = 1;
    })],
    ['chunking.size is not an integer', withManifest((m) => { (m['chunking'] as Manifest)['size'] = 1.5; })],
    ['chunking.overlap is not an integer', withManifest((m) => { (m['chunking'] as Manifest)['overlap'] = 1.5; })],
    ['index.schema_version is not an integer', withManifest((m) => {
      m['index'] = { path: 'index.sqlite', schema_version: 1.5, sqlite_vec_version: '0.1.9' };
    })],
    ['index is null', withManifest((m) => { m['index'] = null; })],
    ['signature block is not an object', withManifest((m) => { m['signature'] = 'not-an-object'; })],
    ['signature.algorithm is not a string', withManifest((m) => { m['signature'] = { algorithm: 42 }; })],
    ['signature.value is not a string', withManifest((m) => { m['signature'] = { value: null }; })],
  ];

  for (const [label, manifest] of MALFORMED) {
    it(`refuses a manifest whose ${label}`, () => {
      expect(validatePackManifest(manifest).ok).toBe(false);
    });
  }

  const VALID: Array<[string, unknown]> = [
    ['base manifest', baseManifest()],
    ['valid supersedes entry', withManifest((m) => { m['supersedes'] = ['ac4-pack@1.0.0']; })],
    ['valid index block', withManifest((m) => {
      m['index'] = { path: 'index.sqlite', schema_version: 3, sqlite_vec_version: '0.1.9' };
    })],
    ['valid signature block', withManifest((m) => {
      m['signature'] = { algorithm: 'ed25519', value: 'AA==', key_id: 'key-1' };
    })],
    ['RFC3339 timestamp with fractional seconds', withManifest((m) => {
      m['published_at'] = '2026-09-19T00:00:00.000Z';
    })],
  ];

  for (const [label, manifest] of VALID) {
    it(`accepts a manifest whose ${label}`, () => {
      expect(validatePackManifest(manifest).ok).toBe(true);
    });
  }
});

describe('AC4 signature canonical form parity (issue #411)', () => {
  it('refuses a manifest carrying an integer beyond the safe range', () => {
    const bytes = Buffer.from('{"id":"x","dims":9007199254740993}', 'utf8');
    expect(() => canonicalManifestBytes(bytes)).toThrow();
  });

  it('refuses a manifest that is not valid UTF-8', () => {
    const bytes = Buffer.concat([
      Buffer.from('{"id":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('"}', 'utf8'),
    ]);
    expect(() => canonicalManifestBytes(bytes)).toThrow();
  });

  it('refuses a manifest carrying a lone surrogate', () => {
    const bytes = Buffer.from('{"name":"\\ud800"}', 'utf8');
    expect(() => canonicalManifestBytes(bytes)).toThrow();
  });

  it('canonicalises an ordinary manifest (intact control)', () => {
    const bytes = Buffer.from('{"b":1,"a":{"d":2,"c":3}}', 'utf8');
    expect(canonicalManifestBytes(bytes).toString('utf8')).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});

describe('AC4 signature value decoding is strict (issue #411)', () => {
  // The committed cross-language corpus (contracts/pack-signature-vectors.json)
  // is the oracle: its 'valid-compact' vector verifies under every twin.
  const corpus = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../contracts/pack-signature-vectors.json', import.meta.url)), 'utf8'),
  ) as {
    vectors: Array<{
      id: string;
      manifest_b64: string;
      signature: unknown;
      trusted: Array<{ key_id: string; public_key: string }>;
      ok: boolean;
    }>;
  };
  const valid = corpus.vectors.find((vector) => vector.id === 'valid-compact');
  if (valid === undefined) throw new Error('the signature corpus has no valid-compact vector');
  const manifestBytes = Buffer.from(valid.manifest_b64, 'base64');
  const signatureBlock = valid.signature as { algorithm: string; key_id: string; value: string };
  const trusted: TrustedKey[] = valid.trusted;

  it('accepts a well-formed signature (intact control)', () => {
    const result = verifyPackSignature(manifestBytes, signatureBlock, trusted);
    expect(result.ok).toBe(true);
  });

  it('refuses a signature value carrying a character outside the base64 alphabet', () => {
    const middle = Math.floor(signatureBlock.value.length / 2);
    const tampered = `${signatureBlock.value.slice(0, middle)}*${signatureBlock.value.slice(middle)}`;
    expect(tampered).not.toBe(signatureBlock.value);
    const result = verifyPackSignature(
      manifestBytes,
      { ...signatureBlock, value: tampered },
      trusted,
    );
    expect(result.ok).toBe(false);
  });
});

describe('AC4 model id canonicalisation trims (issue #411)', () => {
  it('treats a padded model id as the same model', () => {
    expect(modelIdMatches(' hash ', 'hash')).toBe(true);
  });

  it('accepts the basename form (intact control)', () => {
    expect(modelIdMatches('BAAI/bge-small-en-v1.5', 'bge-small-en-v1.5')).toBe(true);
  });
});

describe('AC4 verifyPack answers instead of raising (issue #411)', () => {
  it('returns ok:false for a manifest whose index block is null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ac4-verify-'));
    scratchDirs.push(dir);
    mkdirSync(join(dir, 'docs'), { recursive: true });
    const docBytes = Buffer.from('{"title":"A"}', 'utf8');
    writeFileSync(join(dir, 'docs', 'a.json'), docBytes);
    const manifest = baseManifest();
    manifest['index'] = null;
    (manifest['docs'] as Manifest[])[0] = {
      path: 'docs/a.json',
      sha256: createHash('sha256').update(docBytes).digest('hex'),
      title: 'A',
      mime: 'application/json',
    };
    writeFileSync(join(dir, 'pack.json'), JSON.stringify(manifest, null, 2), 'utf8');
    const result = await verifyPack(dir);
    expect(result.ok).toBe(false);
  });
});
