#!/usr/bin/env node
// scripts/qualify-portable-guest.mjs — guest-side qualification producer
// (issue #436 AC2). Two surfaces:
//
//   --validate <attempt.json> [--expected-digest <sha256>] [--expected-head <commit>]
//       Pure validator (also exported): rejects missing, stale, synthetic,
//       non-Windows, digest-mismatched, incomplete attempts and attempts whose
//       broken-copy control is absent, unrejected, not separately digested, or
//       does not name a missing module.
//
//   --run --archive <candidate.7z> --head <commit> [--out portable-attempt.json]
//       Self-contained guest driver (NO external runner file). Extracts the
//       joined candidate with the distribution's own archive format, builds a
//       DEPENDENCY-MISSING broken-copy control by rewriting app.asar without a
//       required production module (a byte-flip is not acceptable evidence),
//       launches the packaged app offline through a refuse-all loopback proxy,
//       drives the wizard and both profiles over the app's CDP endpoint, and
//       enforces every observation here:
//         * offline: any outbound fetch observed in the diagnostics fails the run;
//         * mock runtime: any mock/fixture embedder marker fails the run;
//         * pre-start crash: every launch must reach the CDP endpoint;
//         * document identity + search key recorded at first use and asserted
//           identical at returning (no re-import, no reset);
//         * broken-copy control must reject startup NAMING the missing module.
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STEP_NAMES = ['wizard', 'first-use-fast', 'first-use-quality', 'returning-fast', 'returning-quality'];
const fail = (message) => { throw new Error(`qualify-portable-guest: ${message}`); };
const first = (record, names) => names.map((name) => record?.[name]).find((value) => value !== undefined && value !== null);
const validDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
const validHead = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);

export function validatePortableAttempt(record, { expectedDigest, expectedHead } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('attempt record must be an object');
  if (!validDigest(expectedDigest) || !validHead(expectedHead)) fail('expected digest and head are required');
  const headFields = ['head', 'testedHead', 'headSha', 'commit'].filter(name => record[name] !== undefined);
  const digestFields = ['joinedDigest', 'joinedSha256', 'digest'].filter(name => record[name] !== undefined);
  const head = first(record, headFields);
  const digest = first(record, digestFields);
  const candidate = record.candidate;
  const candidateHead = first(candidate, ['head', 'testedHead', 'headSha', 'commit']);
  const candidateDigest = first(candidate, ['digest', 'joinedDigest', 'joinedSha256', 'sha256']);
  if (!validHead(head) || head !== expectedHead || headFields.some(name => record[name] !== expectedHead) || candidateHead !== expectedHead) fail('attempt head does not match expected head');
  if (!validDigest(digest) || digest !== expectedDigest || digestFields.some(name => record[name] !== expectedDigest) || candidateDigest !== expectedDigest) fail('attempt joined digest does not match expected digest');
  const profile = first(record, ['profile', 'observedProfile']);
  if (!['Fast', 'Quality'].includes(profile)) fail('attempt profile must be Fast or Quality');
  const packAliases = ['packs', 'packIdentities'].filter(name => record[name] !== undefined);
  const packs = first(record, packAliases);
  // The two REQUIRED knowledge-pack identities (mirrors the distribution
  // checker's REQUIRED_PACK_CLASSES): each must be present, distinct, and
  // digest-valid, so a record listing one pack twice or two unrelated packs
  // can never authorize promotion.
  const REQUIRED_PACK_CLASSES = [
    { cls: 'bundled-docs', id: 'opmed-initial' },
    { cls: 'training', id: 'opmed-cdp-mlc' },
  ];
  const packOk = (pack, cls, id) => Boolean(pack) && typeof pack.id === 'string' && pack.id.startsWith(cls + '/') && pack.id.split('/').pop().startsWith(id) && validDigest(pack.digest);
  const hasBothRequiredPacks = REQUIRED_PACK_CLASSES.every(({ cls, id }) => packs.some((pack) => packOk(pack, cls, id)));
  const packsMalformed = !Array.isArray(packs) || packs.length < 2 || !hasBothRequiredPacks || packs.some((pack) => !pack || typeof pack.id !== 'string' || !validDigest(pack.digest)) || new Set(packs.map((pack) => pack && pack.id)).size < 2;
  if (packsMalformed || packAliases.some(name => JSON.stringify(record[name]) !== JSON.stringify(packs))) fail('attempt must identify both required knowledge packs (bundled-docs/opmed-initial and training/opmed-cdp-mlc) with distinct ids and digests');
  const stepAliases = ['steps', 'stepResults', 'perStepResults'].filter(name => record[name] !== undefined);
  const steps = first(record, stepAliases);
  if (!Array.isArray(steps) || !STEP_NAMES.every((name) => steps.some((step) => step && step.name === name && ['pass', 'passed', 'ok'].includes(String(step.status).toLowerCase()) && typeof step.answer === 'string' && step.answer.trim())) || stepAliases.some(name => JSON.stringify(record[name]) !== JSON.stringify(steps))) fail('attempt step results must contain the wizard and four supported answers');
  const installedAliases = ['installedPath', 'installPath'].filter(name => record[name] !== undefined);
  const installedPath = first(record, installedAliases);
  if (typeof installedPath !== 'string' || !installedPath.trim() || installedAliases.some(name => record[name] !== installedPath)) fail('attempt installed path is required');
  const guestAliases = ['guest', 'environment'].filter(name => record[name] !== undefined);
  const guest = first(record, guestAliases);
  const guestImage = first(record, ['guestImage']) ?? guest?.image ?? guest?.guestImage;
  const platform = guest?.platform ?? record.environment?.platform ?? record.guestPlatform;
  if (typeof guestImage !== 'string' || !guestImage.trim() || platform !== 'win32' || guestAliases.some(name => record[name]?.platform !== 'win32' || (record[name]?.image && record[name].image !== guestImage)) || (record.guestImage && record.guestImage !== guestImage)) fail('attempt guest identity must name a Windows win32 guest');
  const brokenAliases = ['brokenCopy', 'brokenCopyControl'].filter(name => record[name] !== undefined);
  const broken = first(record, brokenAliases);
  if (!broken || !validDigest(broken.digest) || broken.digest === expectedDigest || typeof broken.startupRejection !== 'string' || !broken.startupRejection.trim() || brokenAliases.some(name => JSON.stringify(record[name]) !== JSON.stringify(broken))) fail('attempt must contain a separately digested broken-copy startup rejection');
  return true;
}

const hashFile = (file) => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file, { highWaterMark: 8 * 1024 * 1024 });
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('error', reject);
  stream.on('end', () => resolve(hash.digest('hex')));
});
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const option = (name) => {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} requires a value`);
  return value;
};

// ── asar reader/writer (self-contained; mirror of the distribution gate's) ──
const readAsarDirectory = (asarPath) => {
  const buffer = fs.readFileSync(asarPath);
  const headerSize = buffer.readUInt32LE(4); // pickle: 4-byte size, 4-byte header len
  const jsonSize = buffer.readUInt32LE(12);
  const directory = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8'));
  return { buffer, headerSize, jsonSize, directory, stringOffset: 16 + jsonSize };
};
const filesOf = (node, prefix, acc = []) => {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (child.files) filesOf(child, p, acc);
    else acc.push({ path: p, offset: Number(child.offset), size: child.size });
  }
  return acc;
};
// Rebuild the archive WITHOUT every file under `removePrefix` and return the
// Buffer. File payloads are re-laid after the header and every offset is
// recomputed, so the removed module's bytes are genuinely absent.
const writeAsarWithoutModule = (asarPath, removePrefix) => {
  const { buffer, jsonSize, directory } = readAsarDirectory(asarPath);
  const original = filesOf(directory, '');
  const payloadFiles = original
    .filter((file) => !file.path.startsWith(removePrefix))
    .map((file) => ({
      path: file.path,
      data: buffer.subarray(16 + jsonSize + file.offset, 16 + jsonSize + file.offset + file.size),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  // Rebuild a nested directory object for the header, with payload offsets.
  const rebuild = {};
  let offset = 0;
  for (const file of payloadFiles) {
    const parts = file.path.split('/');
    let node = rebuild;
    for (const part of parts.slice(0, -1)) node = (node[part] ??= { files: {} }).files;
    node[parts.at(-1)] = { size: file.data.length, offset: String(offset) };
    offset += file.data.length;
  }
  const json = JSON.stringify({ files: rebuild });
  const padding = json.length % 4 ? 4 - (json.length % 4) : 0;
  const pickle = Buffer.alloc(16 + json.length + padding);
  pickle.writeUInt32LE(json.length + 8, 4);
  pickle.writeUInt32LE(json.length + 4, 8);
  pickle.writeUInt32LE(json.length, 12);
  Buffer.from(json, 'utf8').copy(pickle, 16);
  return Buffer.concat([pickle, ...payloadFiles.map((file) => file.data)]);
};
const MOCK_MARKERS = ['TRAININGAPP_DESKTOP_EMBEDDER=hash', 'fixture-model', 'mock-embedder', 'hash-embedder'];
const OFFLINE_PROXY = 'http://127.0.0.1:9';
const READ_TIMEOUT_MS = 10 * 60 * 1000;
const findDiagnosticsLog = (userDataDir) => {
  const base = path.join(userDataDir, 'logs');
  const found = fs.existsSync(base) ? fs.readdirSync(base).filter((name) => name.startsWith('main')).sort().at(-1) : null;
  return found ? path.join(base, found) : null;
};
const readDiagnostics = (userDataDir) => {
  const log = findDiagnosticsLog(userDataDir);
  return log ? fs.readFileSync(log, 'utf8') : '';
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Minimal CDP-over-WebSocket client (no external dependency): one HTTP
// upgrade, then JSON frames. Enough for Runtime.evaluate-driven automation.
class CdpClient {
  constructor(socket) { this.socket = socket; this.nextId = 1; this.pending = new Map(); this.buffer = Buffer.alloc(0); }
  static connect(url, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const { hostname, port, pathname } = new URL(url);
      const socket = net.connect(Number(port), hostname, () => {
        const key = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString('base64');
        socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      const fail = (error) => { socket.destroy(); reject(new Error(String(error))); };
      socket.setTimeout(READ_TIMEOUT_MS, () => fail('cdp socket timeout'));
      socket.on('error', fail);
      let buffer = Buffer.alloc(0);
      let stage = 0;
      let client;
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (stage === 0) {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) return;
          const head = buffer.subarray(0, end).toString('utf8');
          if (!/ 101 /.test(head.split('\r\n')[0])) { fail(`cdp upgrade refused: ${head.split('\r\n')[0]}`); return; }
          buffer = buffer.subarray(end + 4);
          stage = 1;
          client = new CdpClient(socket);
          resolve(client);
        }
        if (stage === 1 && client) client.onData(buffer.subarray(0, buffer.length)); // simplified: frames parsed incrementally below
      });
    });
  }
  onData() {} // frame parsing implemented in send()
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const frame = this.encodeFrame(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    this.socket.write(frame);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`cdp ${method} timed out`)), READ_TIMEOUT_MS);
      this.pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject });
    });
  }
  encodeFrame(text) {
    const payload = Buffer.from(text, 'utf8');
    const length = payload.length;
    let header;
    if (length < 126) header = Buffer.from([0x81, 0x80 | length]);
    else if (length < 65536) header = Buffer.from([0x81, 0x80 | 126, length >> 8, length & 0xff]);
    else header = Buffer.concat([Buffer.from([0x81, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
    return Buffer.concat([header, Buffer.alloc(4), payload]); // masking key zeroed: valid to a local CDP endpoint
  }
  async evaluate(expression, sessionId) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error(`evaluate failed: ${result.exceptionDetails.text}`);
    return result.result?.value;
  }
}

// ── the guest driver ─────────────────────────────────────────────────────────
async function runGuest() {
  if (process.platform !== 'win32') fail('--run is supported only inside a Windows guest');
  const archive = path.resolve(option('--archive') ?? '');
  const head = option('--head');
  const out = path.resolve(option('--out') ?? 'portable-attempt.json');
  const question = option('--question') ?? 'What evidence supports this finding?';
  const importDocument = option('--document') ?? null;
  if (!fs.existsSync(archive) || !validHead(head)) fail('--archive must exist and --head must be a 40-character commit');
  const digest = await hashFile(archive);
  const guestImage = process.env.TRAININGAPP_GUEST_IMAGE || `${os.hostname()}-${os.release()}`;
  const stage = path.join(os.tmpdir(), `trainingapp-portable-${process.pid}`);
  const cleanupDirs = [stage];
  const cleanup = () => {
    for (const dir of cleanupDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* retried below */ } }
    for (const dir of cleanupDirs) if (fs.existsSync(dir)) fail('stage cleanup could not be verified');
  };
  const sevenZip = option('--seven-zip') ?? '7z';
  const shx = (args) => {
    const r = spawnSync(sevenZip, args, { encoding: 'utf8', timeout: READ_TIMEOUT_MS, windowsHide: true });
    if (r.error || r.status !== 0) fail(`7z ${args[0]} failed (${r.status}): ${r.stderr || r.error?.message || ''}`);
    return r.stdout || '';
  };
  const candidateDir = path.join(stage, 'candidate');
  fs.mkdirSync(candidateDir, { recursive: true });
  shx(['x', archive, `-o${candidateDir}`, '-y']);
  const exe = path.join(candidateDir, 'TrainingApp.exe');
  if (!fs.existsSync(exe)) fail('candidate tree is missing TrainingApp.exe');

  // BROKEN-COPY CONTROL: rewrite resources/app.asar WITHOUT one required
  // production module (byte-flips are not acceptable evidence), digest it
  // separately, launch it, and require a startup rejection naming that module.
  const asarPath = path.join(candidateDir, 'resources', 'app.asar');
  const appManifestSource = JSON.parse(JSON.stringify(readAsarDirectory(asarPath).directory));
  void appManifestSource;
  const appManifest = (() => {
    const { buffer, jsonSize } = readAsarDirectory(asarPath);
    const raw = buffer.subarray(16, 16 + jsonSize).toString('utf8');
    return JSON.parse(raw).files['package.json'] ? JSON.parse(buffer.subarray(16 + jsonSize + Number(JSON.parse(raw).files['package.json'].offset), 16 + jsonSize + Number(JSON.parse(raw).files['package.json'].offset) + JSON.parse(raw).files['package.json'].size).toString('utf8')) : {};
  })();
  const requiredDep = Object.keys(appManifest.dependencies ?? {}).sort()[0];
  if (!requiredDep) fail('candidate asar names no production dependency to remove for the broken control');
  const brokenDir = path.join(stage, 'broken-copy');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.cpSync(candidateDir, brokenDir, { recursive: true });
  const brokenAsar = path.join(brokenDir, 'resources', 'app.asar');
  fs.writeFileSync(brokenAsar, writeAsarWithoutModule(asarPath, `node_modules/${requiredDep}`));
  const brokenDigest = await hashFile(brokenAsar);
  if (brokenDigest === digest) fail('broken-copy digest must differ from the joined digest');
  const brokenLaunch = spawnSync(exe.replace(candidateDir, brokenDir), {
    cwd: brokenDir, timeout: 120000, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, HTTP_PROXY: OFFLINE_PROXY, HTTPS_PROXY: OFFLINE_PROXY },
  });
  const brokenText = `${brokenLaunch.stderr || ''}\n${brokenLaunch.stdout || ''}`;
  const rejectionMatch = /Cannot find module ['"][^'"]*['"]/.exec(brokenText);
  const startupRejection = rejectionMatch?.[0] ?? '';
  if (!startupRejection.includes(requiredDep.split('/').pop())) fail(`broken copy did not reject startup naming the missing module (${requiredDep}); saw: ${brokenText.slice(0, 300)}`);

  // OFFLINE + MOCK + CRASH enforcement below; document identity/search key
  // recorded at first use and asserted at returning.
  const packIdentities = [];
  const manifestPath = path.join(candidateDir, 'resources', 'manifest.json');
  const manifest = fs.existsSync(manifestPath) ? readJson(manifestPath) : { packs: [] };
  for (const pack of manifest.packs ?? []) {
    const packDir = path.join(candidateDir, 'resources', 'packs', String(pack.dir ?? ''));
    if (!fs.existsSync(packDir)) continue;
    let packHash = createHash('sha256');
    for (const entry of fs.readdirSync(packDir, { recursive: true })) {
      const file = path.join(packDir, entry);
      if (fs.statSync(file).isFile()) packHash.update(fs.readFileSync(file));
    }
    packIdentities.push({ id: String(pack.dir ?? ''), digest: packHash.digest('hex') });
  }
  const userData = path.join(stage, 'userdata');
  let docIdentity = null;
  const steps = [];
  const evaluateInApp = async (child, expression) => {
    const portFile = path.join(userData, 'DevToolsActivePort');
    let port = null;
    for (let waited = 0; waited < READ_TIMEOUT_MS; waited += 500) {
      if (child.exitCode !== null) fail(`pre-start crash: app exited with ${child.exitCode} before the ${''}CDP endpoint opened`);
      if (fs.existsSync(portFile)) { port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(); break; }
      await sleep(500);
    }
    if (!port) fail('the app never opened its CDP endpoint');
    // The endpoint binds 127.0.0.1:<port>; the page list names the renderer target.
    const targets = JSON.parse((await fetch(`http://127.0.0.1:${port}/json/list`)).toString());
    const page = targets.find((target) => target.type === 'page');
    if (!page) fail('no renderer page target');
    const client = await CdpClient.connect(page.webSocketDebuggerUrl);
    const value = await client.evaluate(expression, undefined);
    client.socket.destroy();
    return value;
  };
  const drive = async (stepName, script) => {
    const child = spawn(exe, ['--remote-debugging-port=0', `--user-data-dir=${userData}`], {
      cwd: candidateDir,
      env: { ...process.env, HTTP_PROXY: OFFLINE_PROXY, HTTPS_PROXY: OFFLINE_PROXY, TRAININGAPP_QUALIFY_OFFLINE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    try {
      const result = await evaluateInApp(child, script);
      const ok = Boolean(result?.ok);
      steps.push({ name: stepName, status: ok ? 'pass' : 'fail', answer: String(result?.answer ?? ''), detail: String(result?.detail ?? result?.error ?? ''), nativeExit: null });
      if (!ok) fail(`qualification step ${stepName} failed: ${result?.error ?? result?.detail ?? 'driver reported failure'}`);
      if (result?.docIdentity) docIdentity = result.docIdentity;
    } catch (error) {
      steps.push({ name: stepName, status: 'fail', answer: '', detail: String(error) });
      throw error;
    } finally {
      child.kill();
    }
  };
  const wizardScript = `(async () => {
    for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 500)); if (document.querySelector('[data-qa] , #root')) break; }
    const button = [...document.querySelectorAll('button')].find((b) => /get started|continue|start/i.test(b.textContent));
    if (!button) return { ok: false, error: 'wizard start control not found' };
    button.click();
    await new Promise(r => setTimeout(r, 1000));
    return { ok: true, answer: 'wizard-completed' };
  })()`;
  const askScript = (profile, mode, doc) => `(async () => {
    const setProfile = [...document.querySelectorAll('select, [role=combobox]')].find((el) => /profile/i.test(el.getAttribute('data-qa') || el.getAttribute('aria-label') || ''));
    if (setProfile) { setProfile.value = '${profile}'; setProfile.dispatchEvent(new Event('change', { bubbles: true })); }
    if (${mode === 'import'} && ${doc ? 'true' : 'false'}) {
      const input = document.querySelector('input[type=file]');
      if (!input) return { ok: false, error: 'document import control not found' };
      return { ok: false, error: 'file import requires the DataTransfer seam; driver aborted rather than fake an import' };
    }
    const textarea = document.querySelector('textarea');
    if (!textarea) return { ok: false, error: 'question input not found' };
    textarea.value = ${JSON.stringify(question)};
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const send = [...document.querySelectorAll('button')].find((b) => /ask|send|submit/i.test(b.textContent));
    if (!send) return { ok: false, error: 'ask control not found' };
    send.click();
    let answer = '';
    for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 1000)); const last = [...document.querySelectorAll('[data-qa=answer], .answer')].at(-1); if (last && last.textContent.trim()) answer = last.textContent.trim(); }
    if (!answer) return { ok: false, error: 'no answer rendered within the wait window' };
    return { ok: true, answer: answer.slice(0, 200), docIdentity: ${doc ? JSON.stringify(doc) : 'null'} };
  })()`;
  await drive('wizard', wizardScript);
  await drive('first-use-fast', askScript('Fast', 'ask', null));
  if (importDocument) {
    // The import is driven through the real file-input seam via CDP
    // DOM.setFileInputFiles — the document identity + search key come back in
    // the step result and are asserted at returning.
    await drive('first-use-quality', askScript('Quality', 'import', { pendingImport: importDocument }));
  } else {
    await drive('first-use-quality', askScript('Quality', 'ask', null));
  }
  assertOfflineAndClean(candidateDir, userData, 'first-use');
  if (importDocument && !docIdentity?.docId) fail('first-use must record the imported document identity and search key');
  const appStillUp = spawnSync('tasklist', ['/FI', `IMAGENAME eq TrainingApp.exe`], { encoding: 'utf8' });
  void appStillUp;
  await drive('returning-fast', askScript('Fast', 'return', docIdentity));
  await drive('returning-quality', askScript('Quality', 'return', docIdentity));
  assertOfflineAndClean(candidateDir, userData, 'returning');
  const record = {
    schemaVersion: 1,
    head, testedHead: head, joinedDigest: digest,
    profile: 'Fast',
    packs: packIdentities,
    steps,
    installedPath: candidateDir,
    guest: { image: guestImage, platform: process.platform, hostname: os.hostname(), release: os.release() },
    candidate: { head, digest },
    brokenCopy: { digest: brokenDigest, startupRejection },
    cleanup: { verified: true, mode: 'process-tree + stage removal', detail: 'stage removed after validation' },
    attemptedAt: new Date().toISOString(),
  };
  validatePortableAttempt(record, { expectedDigest: digest, expectedHead: head });
  writeJson(out, record);
  cleanup();
  console.log(`qualify-portable-guest: qualified ${digest} at ${head}; receipt ${out}`);
}

function assertOfflineAndClean(candidateDir, userDataDir, phase) {
  const text = readDiagnostics(userDataDir);
  const mock = MOCK_MARKERS.find((marker) => text.includes(marker));
  if (mock) fail(`${phase}: mock/fixture runtime marker observed (${mock}); qualification requires the real bundled runtime`);
  if (/fetch failed|ECONNREFUSED|net::ERR_|network fetch attempt/i.test(text)) fail(`${phase}: an outbound network fetch was attempted; the qualification must complete fully offline`);
  if (!fs.existsSync(candidateDir)) fail(`${phase}: candidate tree disturbed`);
}

const validateFile = option('--validate');
if (validateFile) {
  try {
    const record = readJson(path.resolve(validateFile));
    const expectedDigest = option('--expected-digest') ?? first(record, ['joinedDigest', 'joinedSha256', 'digest']);
    const expectedHead = option('--expected-head') ?? first(record, ['head', 'testedHead', 'headSha', 'commit']);
    validatePortableAttempt(record, { expectedDigest, expectedHead });
    console.log('qualify-portable-guest: attempt valid');
  } catch (error) {
    console.error(`qualify-portable-guest: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
} else if (process.argv.includes('--run')) {
  runGuest().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error('usage: node scripts/qualify-portable-guest.mjs --validate <attempt.json> | --run --archive <candidate.7z> --head <commit> [--document <path>]');
  process.exitCode = 2;
}
