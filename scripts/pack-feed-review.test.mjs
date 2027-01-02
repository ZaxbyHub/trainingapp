import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs, {
  existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { registerHooks, createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeNewFiles } from './pack-feed.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktopRequire = createRequire(new URL('../desktop/package.json', import.meta.url));
const JSZip = desktopRequire('jszip');
const checkerUrl = new URL('../desktop/main/update-checker.ts', import.meta.url).href;
const limitsUrl = new URL('../desktop/main/backend/packs/pack-size-limits.ts', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL === checkerUrl &&
      specifier === './backend/packs/pack-size-limits.js'
    ) {
      return { url: limitsUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
let checker;
try {
  checker = await import(checkerUrl);
} finally {
  hooks.deregister();
}

const generatedAt = '2026-12-20T10:00:00Z';
const baseUrl = 'https://updates.example.test/releases/';
const override = '2026-12-29T00:00:00Z';
const document = Buffer.from('synthetic document\n');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const inventory = [
  ['alpha 1.zip', 'alpha-pack', '1.0.0', '2026-12-14T00:00:00Z'],
  ['alpha#2.ZIP', 'alpha-pack', '2.0.0', '2026-12-15T00:00:00Z', ['alpha-pack@1.0.0']],
  ['beta.zip', 'beta-pack', '3.0.0', '2026-12-16T00:00:00Z'],
];

function invoke(script, args, reason) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  if (!reason) {
    assert.equal(result.status, 0, result.stderr);
  } else {
    assert.notEqual(result.status, 0, 'command unexpectedly succeeded');
    assert.notEqual(result.status, null, `command terminated by ${result.signal}`);
    assert.match(result.stderr.split('\nUsage:')[0], reason);
  }
}

function manifest([, id, version, publishedAt, supersedes]) {
  return {
    id, name: 'Synthetic pack', version, published_at: publishedAt,
    ...(supersedes ? { supersedes } : {}),
    source_class: 'training',
    embedding: { model_id: 'synthetic-model', dims: 3, normalize: true },
    chunking: { strategy: 'fixed-words', size: 10, overlap: 0 },
    docs: [{
      path: 'doc.txt', sha256: sha256(document), title: 'Document', mime: 'text/plain',
    }],
  };
}

async function writePack(f, spec, change = {}) {
  const zip = new JSZip();
  const info = { ...manifest(spec), ...change.fields };
  // Whitespace keeps the over-limit fixture valid against the manifest schema.
  const json = JSON.stringify(info).padEnd(change.padding ?? 0);
  if (!change.omit) zip.file(change.name ?? 'pack.json', json);
  zip.file(change.unsafe ? '../doc.txt' : 'doc.txt', document);
  if (change.symlink) zip.file('link.txt', 'doc.txt', { unixPermissions: 0o120777 });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', platform: 'UNIX' });
  if (change.header) {
    // First member is pack.json in these synthetic single-disk ZIP32 fixtures.
    const central = bytes.readUInt32LE(bytes.length - 22 + 16);
    assert.equal(bytes.readUInt32LE(0), 0x04034b50);
    assert.equal(bytes.readUInt32LE(central), 0x02014b50);
    assert.equal(bytes.toString('utf8', central + 46, central + 55), 'pack.json');
    change.header(bytes, central);
  }
  writeFileSync(join(f.packs, spec[0]), bytes);
}

async function fixture(t, specs = inventory) {
  const dir = mkdtempSync(join(tmpdir(), 'pack-feed-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packs = join(dir, 'packs');
  mkdirSync(packs);
  for (const spec of specs) await writePack({ packs }, spec);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = join(dir, 'throwaway.pem');
  writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return {
    dir, packs, key,
    trusted: [{
      key_id: 'synthetic-key',
      public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    }],
    draft: join(dir, 'draft.json'),
    final: join(dir, 'final.json'),
  };
}

function assemble(f, { url = baseUrl, extra = [], reason } = {}) {
  invoke('assemble-pack-feed.mjs', [
    '--packs', f.packs, '--base-url', url, '--generated-at', generatedAt,
    ...extra, '--out', f.draft,
  ], reason);
  if (reason) assert.equal(existsSync(f.draft), false);
}

function signDraft(f, reason) {
  invoke('sign-pack-feed.mjs', [
    '--draft', f.draft, '--packs', f.packs, '--private-key', f.key,
    '--key-id', 'synthetic-key', '--out', f.final,
  ], reason);
  if (reason) {
    assert.equal(existsSync(f.final), false);
    assert.equal(existsSync(f.final + '.sig'), false);
  }
}

function checkedFeed(f) {
  const bytes = readFileSync(f.final);
  const feed = JSON.parse(bytes);
  assert.equal(checker.validateSignedFeedDocument(feed, f.trusted).ok, true);
  assert.equal(checker.verifyPackFeedSignature(bytes, readFileSync(f.final + '.sig'), f.trusted).ok, true);
  return feed;
}

test('second write failure removes both new feed files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-feed-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const feed = join(dir, 'pack-feed.json');
  const signature = feed + '.sig';
  const bytes = Buffer.from('reviewed feed');
  const outputs = [[feed, bytes], [signature, Buffer.from('signature')]];

  const write = fs.writeFileSync;
  let writes = 0;
  const fault = t.mock.method(fs, 'writeFileSync', (fd, ...args) => {
    if (typeof fd === 'number' && ++writes === 2) {
      assert.deepEqual(readFileSync(feed), bytes);
      assert.equal(readFileSync(signature).length, 0);
      throw Object.assign(new Error('simulated signature write failure'), { code: 'EIO' });
    }
    return write(fd, ...args);
  });
  try {
    // The writer imports the named builtin. Keep the mock strictly synchronous.
    syncBuiltinESMExports();
    assert.throws(() => writeNewFiles(outputs), { message: 'simulated signature write failure' });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(writes, 2);
  assert.equal(existsSync(feed), false);
  assert.equal(existsSync(signature), false);
});

test('sign refuses added archive', async (t) => {
  const f = await fixture(t);
  assemble(f);
  await writePack(f, ['gamma.zip', 'gamma-pack', '1.0.0', '2026-12-18T00:00:00Z']);
  signDraft(f, /inventory|reviewed draft/i);
});

test('sign refuses removed archive', async (t) => {
  const f = await fixture(t);
  assemble(f);
  rmSync(join(f.packs, inventory[1][0]));
  signDraft(f, /inventory|reviewed draft/i);
});

test('sign preserves uniform date override', async (t) => {
  const f = await fixture(t);
  assemble(f, { extra: ['--published-at', override] });
  signDraft(f);
  const versions = checkedFeed(f).packs.flatMap((group) => group.versions);
  assert.equal(versions.length, inventory.length);
  for (const version of versions) assert.equal(version.published_at, override);
});

for (const [kind, date] of [
  ['one edited override date', '2026-12-30T00:00:00Z'],
  ['mixed override and manifest dates', inventory[0][3]],
]) {
  test('sign rejects ' + kind, async (t) => {
    const f = await fixture(t);
    assemble(f, { extra: ['--published-at', override] });
    const draft = readJson(f.draft);
    draft.packs[0].versions[0].published_at = date;
    writeFileSync(f.draft, JSON.stringify(draft));
    signDraft(f, /inventory|reviewed draft/i);
  });
}

test('sign preserves reviewed draft, manifest dates, and supersedes', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const reviewed = readFileSync(f.draft);
  const draft = JSON.parse(reviewed);
  for (const [filename] of inventory) {
    const bytes = readFileSync(join(f.packs, filename));
    const zip = await JSZip.loadAsync(bytes);
    const original = JSON.parse(await zip.file('pack.json').async('string'));
    const group = draft.packs.find((pack) => pack.pack_id === original.id);
    assert.deepEqual(group.versions.find((item) => item.version === original.version), {
      version: original.version,
      published_at: original.published_at,
      sha256: sha256(bytes),
      size_bytes: bytes.length,
      download_url: baseUrl + encodeURIComponent(filename),
      ...(original.supersedes ? { supersedes: original.supersedes } : {}),
    });
  }

  signDraft(f);
  assert.deepEqual(readFileSync(f.draft), reviewed);
  const signed = checkedFeed(f);
  for (const group of signed.packs) {
    for (const item of group.versions) delete item.signature;
  }
  assert.deepEqual(signed, draft);
});

test('draft review precedes key access and refuses signed, app, and empty groups', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const original = readJson(f.draft);
  rmSync(f.key);
  for (const change of [
    (draft) => { draft.app = { versions: [] }; },
    (draft) => { draft.packs[0].versions[0].signature = {}; },
    (draft) => { draft.packs[0].versions = []; },
    (draft) => { draft.packs = []; },
    (draft) => { delete draft.generated_at; },
    (draft) => { draft.packs[0].versions[0].size_bytes += 1; },
    (draft) => { draft.packs[1].versions[0].download_url = 'https://other.example.test/beta.zip'; },
  ]) {
    const draft = structuredClone(original);
    change(draft);
    writeFileSync(f.draft, JSON.stringify(draft));
    signDraft(f, /reviewed draft|inventory/i);
  }
});

test('draft mode refuses ambiguous inputs without overwriting the draft', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const reviewed = readFileSync(f.draft);
  const args = [
    '--draft', f.draft, '--packs', f.packs, '--private-key', f.key, '--key-id', 'synthetic-key',
  ];
  for (const flags of [
    ['--out', f.final, '--feed', f.draft], ['--out', f.final, '--draft', f.draft],
    ['--out', f.final, 'extra'], [], ['--out', f.draft],
  ]) {
    invoke('sign-pack-feed.mjs', [...args, ...flags], /feed|draft|option|positional|exist/i);
    assert.deepEqual(readFileSync(f.draft), reviewed);
    for (const path of [f.draft + '.sig', f.final, f.final + '.sig']) {
      assert.equal(existsSync(path), false);
    }
  }
});

const overLimit = 5 * 1024 * 1024 + 1;
for (const [kind, change, reason] of [
  ['symlink entry', { symlink: true }, /symlink archive entry/i],
  ['unsafe entry', { unsafe: true }, /unsafe archive entry path/i],
  ['encrypted entry', { header(bytes, central) {
    bytes[6] |= 1;
    bytes[central + 8] |= 1;
  } }, /encrypt/i],
  ['unsupported compression', { header(bytes, central) {
    bytes.writeUInt16LE(99, 8);
    bytes.writeUInt16LE(99, central + 10);
  } }, /unsupported.*compression/i],
  ['missing root manifest', { omit: true }, /no pack\.json.*root/i],
  ['nested manifest', { name: 'nested/pack.json' }, /no pack\.json.*root/i],
  ['manifest over 5 MiB', { padding: overLimit }, /pack\.json.*5 MiB/i],
  ['oversize declaration', { header(bytes, central) {
    bytes.writeUInt32LE(overLimit, 22);
    bytes.writeUInt32LE(overLimit, central + 24);
  } }, /pack\.json.*5 MiB/i],
  ['dotted pack ID', { fields: { id: 'alpha.pack' } }, /pack_id/i],
  ['dotted supersedes ID', { fields: { supersedes: ['alpha.pack@1.0.0'] } }, /supersedes/i],
]) {
  test('assemble rejects ' + kind, async (t) => {
    const f = await fixture(t, []);
    await writePack(f, inventory[0], change);
    assemble(f, { reason });
  });
}

test('assemble rejects invalid URL components and publication date', async (t) => {
  const f = await fixture(t);
  for (const url of [
    baseUrl + '?channel=beta', baseUrl + '#snapshot', baseUrl + '?', baseUrl + '#',
    'https://publisher:secret@updates.example.test/releases/', 'file:///tmp/releases/',
  ]) {
    assemble(f, { url, reason: /base URL/i });
  }
  assemble(f, { extra: ['--published-at', 'not-a-date'], reason: /published-at|date-time/i });
});

test('assemble normalizes base slash and encodes UTF-8 filename', async (t) => {
  const filename = 'café pack.zip';
  const f = await fixture(t, [[filename, ...inventory[0].slice(1)]]);
  assemble(f, { url: baseUrl.slice(0, -1) });
  const entry = readJson(f.draft).packs[0].versions[0];
  assert.equal(entry.download_url, baseUrl + encodeURIComponent(filename));
});
