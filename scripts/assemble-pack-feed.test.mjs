import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const publishedAt = '2026-12-16T12:00:00Z';
const baseUrl = 'https://updates.example.test/releases/';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

function invoke(script, args, succeeds = true) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  if (succeeds) {
    assert.equal(result.status, 0, result.stderr);
  } else {
    assert.notEqual(result.status, 0, 'command unexpectedly succeeded');
    assert.notEqual(result.status, null, `command terminated by ${result.signal}`);
  }
  return result;
}

function manifest(id, version) {
  const document = Buffer.from('synthetic document\n');
  return {
    id, name: 'Synthetic pack', version, published_at: publishedAt,
    source_class: 'training',
    embedding: { model_id: 'synthetic-model', dims: 3, normalize: true },
    chunking: { strategy: 'fixed-words', size: 10, overlap: 0 },
    docs: [{
      path: 'doc.txt', sha256: sha256(document), title: 'Document', mime: 'text/plain',
    }],
  };
}

async function writePack(directory, filename, data) {
  const zip = new JSZip();
  zip.file('pack.json', JSON.stringify(data));
  zip.file('doc.txt', 'synthetic document\n');
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  writeFileSync(join(directory, filename), bytes);
  return bytes;
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'assemble-pack-feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packs = join(dir, 'packs');
  mkdirSync(packs);
  const archives = [
    { filename: 'alpha 1.zip', id: 'alpha-pack', version: '1.0.0' },
    { filename: 'alpha#2.zip', id: 'alpha-pack', version: '2.0.0' },
    { filename: 'beta.zip', id: 'beta-pack', version: '3.0.0' },
  ];
  for (const archive of archives) {
    archive.bytes = await writePack(packs, archive.filename, manifest(archive.id, archive.version));
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = join(dir, 'throwaway.pem');
  writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return {
    dir, packs, archives, key,
    trusted: [{
      key_id: 'synthetic-key',
      public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    }],
    draft: join(dir, 'draft.json'),
    final: join(dir, 'final.json'),
  };
}

function assemble(f, extra = [], succeeds = true) {
  return invoke('assemble-pack-feed.mjs', [
    '--packs', f.packs, '--base-url', baseUrl, '--generated-at', generatedAt,
    ...extra, '--out', f.draft,
  ], succeeds);
}

function signDraft(f, succeeds = true) {
  return invoke('sign-pack-feed.mjs', [
    '--draft', f.draft, '--packs', f.packs, '--private-key', f.key,
    '--key-id', 'synthetic-key', '--out', f.final,
  ], succeeds);
}

function entry(feed, id, version) {
  const groups = feed.packs.filter((pack) => pack.pack_id === id);
  assert.equal(groups.length, 1, `expected one group for ${id}`);
  const versions = groups[0].versions.filter((item) => item.version === version);
  assert.equal(versions.length, 1, `expected one ${id}@${version}`);
  return versions[0];
}

test('draft groups archives and records their actual bytes and encoded URLs', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const feed = json(f.draft);
  assert.equal(feed.schema_version, 1);
  assert.equal(feed.generated_at, generatedAt);
  assert.equal(feed.packs.length, 2);
  assert.equal(feed.packs.reduce((sum, pack) => sum + pack.versions.length, 0), 3);
  for (const archive of f.archives) {
    const item = entry(feed, archive.id, archive.version);
    assert.equal(item.published_at, publishedAt);
    assert.equal(item.sha256, sha256(archive.bytes));
    assert.equal(item.size_bytes, archive.bytes.length);
    assert.equal(item.download_url, baseUrl + encodeURIComponent(archive.filename));
    assert.equal(Object.hasOwn(item, 'signature'), false);
  }
  assert.equal(Object.hasOwn(feed, 'signature'), false);
  assert.equal(existsSync(`${f.draft}.sig`), false);
});

test('explicit publication date overrides each manifest date', async (t) => {
  const f = await fixture(t);
  const override = '2026-12-21T00:00:00Z';
  assemble(f, ['--published-at', override]);
  for (const pack of json(f.draft).packs) {
    for (const item of pack.versions) assert.equal(item.published_at, override);
  }
});

test('signed output passes the real desktop checker and rejects tampering', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const draftBytes = readFileSync(f.draft);
  const draft = JSON.parse(draftBytes);
  signDraft(f);
  assert.deepEqual(readFileSync(f.draft), draftBytes);
  const feedBytes = readFileSync(f.final);
  const signatureBytes = readFileSync(`${f.final}.sig`);
  const feed = JSON.parse(feedBytes);
  assert.equal(checker.validateSignedFeedDocument(feed, f.trusted).ok, true);
  assert.equal(checker.verifyPackFeedSignature(feedBytes, signatureBytes, f.trusted).ok, true);
  for (const archive of f.archives) {
    assert.deepEqual(readFileSync(join(f.packs, archive.filename)), archive.bytes);
    const signed = entry(feed, archive.id, archive.version);
    const { signature, ...unsigned } = signed;
    assert.deepEqual(unsigned, entry(draft, archive.id, archive.version));
    assert.equal(checker.verifyArtifactBytes(archive.bytes, signed, f.trusted).ok, true);
    assert.equal(
      checker.verifyArtifactBytes(Buffer.concat([archive.bytes, Buffer.from('x')]), signed, f.trusted).ok,
      false,
    );
  }
  const installed = [
    { packId: 'alpha-pack', version: '0.9.0' },
    { packId: 'beta-pack', version: '1.0.0' },
  ];
  const check = (bytes) => checker.runUpdateCheck(
    { optIn: true, feedUrl: 'https://updates.example.test/feed.json' },
    installed,
    { fetchFeed: async () => ({ feedBytes: bytes, signatureBytes }) },
    f.trusted,
  );
  const outcome = await check(feedBytes);
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.error, undefined);
  assert.deepEqual(outcome.refused, []);
  assert.deepEqual(
    outcome.candidates.map(({ packId, availableVersion }) => [packId, availableVersion]).sort(),
    [['alpha-pack', '2.0.0'], ['beta-pack', '3.0.0']],
  );
  const changed = await check(Buffer.concat([feedBytes, Buffer.from('\n')]));
  assert.equal(changed.skipped, false);
  assert.match(changed.error, /feed signature verification failed/i);
  assert.deepEqual(changed.candidates, []);
  const altered = structuredClone(feed);
  entry(altered, 'alpha-pack', '2.0.0').sha256 = '0'.repeat(64);
  assert.equal(checker.validateSignedFeedDocument(altered, f.trusted).ok, false);
});

test('signing refuses changed archives and invalid reviewed drafts', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const originalDraft = readFileSync(f.draft);
  const archivePath = join(f.packs, f.archives[0].filename);
  writeFileSync(archivePath, Buffer.concat([f.archives[0].bytes, Buffer.from('changed')]));
  signDraft(f, false);
  assert.equal(existsSync(f.final), false);
  assert.equal(existsSync(`${f.final}.sig`), false);
  writeFileSync(archivePath, f.archives[0].bytes);

  const invalid = JSON.parse(originalDraft);
  entry(invalid, 'alpha-pack', '1.0.0').size_bytes += 1;
  writeFileSync(f.draft, JSON.stringify(invalid));
  signDraft(f, false);
  assert.equal(existsSync(f.final), false);
  assert.equal(existsSync(`${f.final}.sig`), false);
});

test('both stages refuse existing output without modifying it', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.draft, 'do not overwrite');
  assemble(f, [], false);
  assert.equal(readFileSync(f.draft, 'utf8'), 'do not overwrite');
  rmSync(f.draft);
  assemble(f);
  writeFileSync(f.final, 'do not overwrite');
  signDraft(f, false);
  assert.equal(readFileSync(f.final, 'utf8'), 'do not overwrite');
  assert.equal(existsSync(`${f.final}.sig`), false);
});

test('rejects duplicate pack versions and insecure base URLs', async (t) => {
  const f = await fixture(t);
  await writePack(f.packs, 'duplicate.zip', manifest('alpha-pack', '1.0.0'));
  assemble(f, [], false);
  assert.equal(existsSync(f.draft), false);
  rmSync(join(f.packs, 'duplicate.zip'));
  invoke('assemble-pack-feed.mjs', [
    '--packs', f.packs, '--base-url', 'http://updates.example.test/',
    '--generated-at', generatedAt, '--out', f.draft,
  ], false);
  assert.equal(existsSync(f.draft), false);
});

test('existing --feed mode still signs exact bytes', async (t) => {
  const f = await fixture(t);
  const path = join(f.dir, 'existing-feed.json');
  const bytes = Buffer.from('{"schema_version":1,"packs":[]}\n');
  writeFileSync(path, bytes);
  invoke('sign-pack-feed.mjs', [
    '--feed', path, '--private-key', f.key, '--key-id', 'synthetic-key',
  ]);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(
    checker.verifyPackFeedSignature(bytes, readFileSync(`${path}.sig`), f.trusted).ok,
    true,
  );
});

test('assembly rejects invalid dates and manifests missing required fields', async (t) => {
  const f = await fixture(t);
  invoke('assemble-pack-feed.mjs', [
    '--packs', f.packs, '--base-url', baseUrl, '--generated-at', 'not-a-date',
    '--out', f.draft,
  ], false);
  assert.equal(existsSync(f.draft), false);

  const invalid = manifest('alpha-pack', '1.0.0');
  delete invalid.embedding;
  await writePack(f.packs, f.archives[0].filename, invalid);
  assemble(f, [], false);
  assert.equal(existsSync(f.draft), false);
});

test('signing refuses an existing companion without leaving or overwriting output', async (t) => {
  const f = await fixture(t);
  assemble(f);
  writeFileSync(`${f.final}.sig`, 'existing companion');
  signDraft(f, false);
  assert.equal(existsSync(f.final), false);
  assert.equal(readFileSync(`${f.final}.sig`, 'utf8'), 'existing companion');
});

test('signing rejects credentialed URLs and URLs naming a different archive', async (t) => {
  const f = await fixture(t);
  assemble(f);
  const original = json(f.draft);
  for (const url of [
    'https://user:password@updates.example.test/releases/alpha%201.zip',
    'https://updates.example.test/releases/beta.zip',
  ]) {
    const invalid = structuredClone(original);
    entry(invalid, 'alpha-pack', '1.0.0').download_url = url;
    writeFileSync(f.draft, JSON.stringify(invalid));
    signDraft(f, false);
    assert.equal(existsSync(f.final), false);
    assert.equal(existsSync(`${f.final}.sig`), false);
  }
});
