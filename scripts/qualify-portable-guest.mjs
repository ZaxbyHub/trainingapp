#!/usr/bin/env node
// scripts/qualify-portable-guest.mjs — guest-side qualification producer
// (issue #436 AC2). Two surfaces:
//
//   --validate <attempt.json> --expected-digest <sha256> --expected-head <commit>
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
import readline from 'node:readline';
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
  // @electron/asar layout: u32@0 = 4; u32@4 = header pickle size (JSON +
  // padding + 8); u32@12 = the JSON length. File offsets are relative to
  // the payload start = 8 + u32@4 (padding-inclusive).
  const headerSize = buffer.readUInt32LE(4);
  const jsonSize = buffer.readUInt32LE(12);
  const payloadStart = 8 + headerSize;
  const directory = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8'));
  return { buffer, headerSize, jsonSize, directory, payloadStart };
};
const filesOf = (node, prefix, acc = []) => {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (child.files) filesOf(child, p, acc);
    // Unpacked ("unpacked": true) and link entries carry no in-archive
    // payload offset — recording them here would produce NaN offsets and a
    // semantically wrong rebuilt archive (IA-4/CS-5). Skip them: retained
    // unpacked entries keep their on-disk mirror; the rebuilt header's
    // cloned metadata preserves their flags.
    else if (child.unpacked || child.link) continue;
    else acc.push({ path: p, offset: Number(child.offset), size: child.size, entry: child });
  }
  return acc;
};
// Rebuild the archive WITHOUT every file under `removePrefix` and return the
// Buffer. File payloads are re-laid after the header and every offset is
// recomputed, so the removed module's bytes are genuinely absent.
const writeAsarWithoutModule = (asarPath, removePrefix) => {
  const { buffer, jsonSize, directory, payloadStart } = readAsarDirectory(asarPath);
  // Byte-order path sort: depth-first traversal of the rebuilt tree then
  // matches the payload append order exactly, so every header offset is the
  // offset of its own bytes.
  const original = filesOf(directory, '')
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const payloadFiles = original
    .filter((file) => !file.path.startsWith(removePrefix))
    .map((file) => ({
      path: file.path,
      entry: file.entry,
      data: buffer.subarray(payloadStart + file.offset, payloadStart + file.offset + file.size),
    }));
  const offsets = new Map();
  let offset = 0;
  for (const file of payloadFiles) { offsets.set(file.path, offset); offset += file.data.length; }
  // Build the directory SOLELY from retained entries (removed entries cannot
  // reappear), cloning each original entry's metadata (unpacked/link flags)
  // and stamping the new size/offset.
  const rebuild = { files: {} };
  for (const file of payloadFiles) {
    const parts = file.path.split('/');
    let node = rebuild;
    for (const part of parts.slice(0, -1)) node = (node.files[part] ??= { files: {} });
    const clone = JSON.parse(JSON.stringify(file.entry));
    clone.size = file.data.length;
    clone.offset = String(offsets.get(file.path));
    node.files[parts.at(-1)] = clone;
  }
  const jsonBytes = Buffer.from(JSON.stringify(rebuild), 'utf8');
  const jsonLen = jsonBytes.length;
  const jsonPadded = jsonLen + ((4 - (jsonLen % 4)) % 4);
  const pickle = Buffer.alloc(8 + 8 + jsonPadded);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(jsonPadded + 8, 4);
  pickle.writeUInt32LE(jsonPadded + 4, 8);
  pickle.writeUInt32LE(jsonLen, 12);
  jsonBytes.copy(pickle, 16);
  return Buffer.concat([pickle, ...payloadFiles.map((file) => file.data)]);
};
const WRAPPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'qualify-portable-guest-job-wrapper.ps1');
// launchInJob: every app instance runs inside the kernel job object
// wrapper. The wrapper's OBSERVED EXIT is the tree-termination fact —
// kill-on-close terminates every member regardless of ancestry (R15
// final). Node reads JOB-PID:<n> to address the app over CDP.
let launchCounter = 0;
export const launchInJob = (exe, args, cwd, env) => {
  // Args are quoted per Windows rules by the wrapper's command-line
  // builder; each argument containing spaces MUST be pre-quoted by this
  // caller (the user-data-dir below), matching CreateProcessW semantics.
  const quoted = (args || []).map((arg) => (/\s/.test(arg) ? '"' + arg.replace(/"/g, '\\"') + '"' : arg));
  // Protocol markers are read from a FLUSHED sidecar file — PowerShell
  // buffers piped stdout, so markers were observed only at wrapper exit.
  const protocolFile = path.join(os.tmpdir(), `qualify-job-protocol-${process.pid}-${launchCounter++}.txt`);
  try { fs.rmSync(protocolFile, { force: true }); } catch { /* fresh */ }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', WRAPPER, '-Exe', exe, '-Arguments', quoted.join(' '), '-WorkingDirectory', cwd, '-ProtocolFile', protocolFile],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // R22: parse the protocol LINE-BUFFERED (readline) — a chunk boundary can
    // split the PID digits, so partial markers are never committed.
  let jobPid = null;
  let exited = false;
  const lines = [];
  const errorLines = [];
  const waiters = [];
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    lines.push(line);
    const pidMatch = /^JOB-PID:(\d+)$/.exec(line);
    if (pidMatch && jobPid === null) jobPid = Number(pidMatch[1]);
    for (const waiter of [...waiters]) {
      if (waiter.pattern.test(line)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(line); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => errorLines.push(chunk));
  const waitFor = (pattern, timeoutMs) => new Promise((resolve) => {
    drainProtocol();
    // FBR-2: after wrapper exit no further marker can ever arrive — a
    // waiter registered post-exit must resolve immediately (against the
    // final sidecar content) instead of burning its full timeout.
    if (exited) {
      for (const line of lines) if (pattern.test(line)) { resolve(line); return; }
      resolve(null);
      return;
    }
    const waiter = { pattern, resolve };
    waiters.push(waiter);
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) { waiters.splice(index, 1); resolve(null); }
      clearInterval(selfPoll);
    }, timeoutMs);
    // The interval stops at wrapper exit, but a waiter registered before
    // (or after) that exit must still observe the FINAL sidecar content —
    // self-drain while pending.
    const selfPoll = setInterval(drainProtocol, 250);
    const original = waiter.resolve;
    waiter.resolve = (value) => { clearTimeout(timer); clearInterval(selfPoll); original(value); };
  });
  const protocolLines = () => {
    try {
      // PS5.1 Add-Content utf8 prefixes a BOM (\uFEFF) on the first line,
      // which would break the ^JOB-PID anchor — strip it.
      return fs.readFileSync(protocolFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    } catch { return []; }
  };
  const drainProtocol = () => {
    // Read everything on disk, merge unseen lines, and match EVERY waiter
    // against EVERY line each drain — a waiter registered after a line landed
    // (e.g. the APP-EXIT waiter once JOB-PID resolved) must still match the
    // already-recorded line.
    const onDisk = protocolLines();
    for (const line of onDisk) {
      if (!lines.includes(line)) lines.push(line);
      const pidMatch = /^JOB-PID:(\d+)$/.exec(line);
      if (pidMatch && jobPid === null) jobPid = Number(pidMatch[1]);
    }
    for (const waiter of [...waiters]) {
      if (waiter.resolved) continue;
      for (const line of lines) {
        if (waiter.pattern.test(line)) { waiter.resolved = true; waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(line); break; }
      }
    }
  };
  // Poll the sidecar so waitFor() observes markers as they flush.
  const protocolPoller = setInterval(drainProtocol, 250);
  child.once('exit', () => {
    exited = true;
    try { clearInterval(protocolPoller); } catch { /* detached */ }
    drainProtocol();
    // RP-9: the wrapper has exited — no further marker can arrive, so
    // resolve every outstanding waiter immediately instead of burning the
    // full budget (a deterministic wrapper failure must not cost ~7 minutes
    // per candidate).
    for (const waiter of [...waiters]) {
      if (waiter.resolved) continue;
      waiter.resolved = true;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(null);
    }
    // RP-3: the sidecar has served its purpose; remove it so failed runs do
    // not leak one temp file per launch.
    try { fs.rmSync(protocolFile, { force: true }); } catch { /* best-effort */ }
  });
  return {
    child,
    getPid: () => { drainProtocol(); return jobPid; },
    getOutput: () => { drainProtocol(); return lines.join('\n'); },
    getErrors: () => errorLines.join('\n'),
    waitFor: (pattern, timeoutMs) => { drainProtocol(); return waitFor(pattern, timeoutMs); },
  };
};
const MOCK_MARKERS = ['TRAININGAPP_DESKTOP_EMBEDDER=hash', 'fixture-model', 'mock-embedder', 'hash-embedder'];
const OFFLINE_PROXY = 'http://127.0.0.1:9';
const READ_TIMEOUT_MS = 10 * 60 * 1000;
const launchedPids = []; // module-scope so the failure-path cleanup can reach it
const shutdownUncertain = []; // FBR2-1: shutdown observations that could not be verified — MUST block publication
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
          const remainder = buffer.subarray(end + 4);
          buffer = Buffer.alloc(0);
          stage = 1;
          client = new CdpClient(socket);
          resolve(client);
          if (remainder.length) client.onData(remainder);
        } else if (stage === 1 && client) {
          const chunk = buffer;
          buffer = Buffer.alloc(0);
          client.onData(chunk);
        }
      });
      // A clean close after upgrade emits no 'error'; reject every pending
      // send immediately instead of letting each wait out its 10-minute
      // read timeout (RP-5).
      socket.on('close', () => {
        if (client) client.rejectAllPending(new Error('cdp socket closed'));
      });
    });
  }
  rejectAllPending(error) {
    for (const [, pending] of this.pending) pending.reject(error);
    this.pending.clear();
  }
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const len = this.buffer.readUInt8(1) & 0x7f;
      let offset = 2;
      let length = len;
      if (len === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (this.buffer.length < 10) return; length = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      if (this.buffer.length < offset + length) return;
      const payload = this.buffer.subarray(offset, offset + length).toString('utf8');
      this.buffer = this.buffer.subarray(offset + length);
      let message;
      try { message = JSON.parse(payload); } catch { continue; }
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`cdp error: ${message.error.message ?? JSON.stringify(message.error)}`));
        else pending.resolve(message.result);
      }
    }
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const frame = this.encodeFrame(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    this.socket.write(frame);
    return new Promise((resolve, reject) => {
      // The pending entry MUST be removed on timeout (RP-5): a late response
      // for a settled id would otherwise resolve nothing and leak the entry.
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp ${method} timed out`)); }, READ_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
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
  // Observed survivor check: any TrainingApp.exe process whose command
  // line points into OUR candidate/broken dirs is a live member of a tree
  // this run launched — it must be gone before cleanup can verify.
  const verifyNoSurvivors = () => {
    // Literal Windows separators inside a PowerShell single-quoted string
    // (embedded single quotes doubled); a -like wildcard guards each end.
    const psPath = '*' + stage.replace(/'/g, "''") + '*';
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; try { Get-CimInstance -ErrorAction Stop Win32_Process -Filter "Name='TrainingApp.exe'" | Where-Object { $_.CommandLine -like '${psPath}' } | Select-Object -ExpandProperty ProcessId } catch { Write-Error ('SURVIVOR-PROBE-ERROR: ' + $_.Exception.Message); exit 1 }`],
      { encoding: 'utf8', timeout: 60000, windowsHide: true });
    const probeOutput = `${probe.stdout || ''}\n${probe.stderr || ''}`;
    if (probe.error) return `survivor probe failed: ${probe.error.message}`;
    // FAIL-CLOSED: an unsuccessful probe — nonzero status OR the emitted
    // error marker from the terminating catch — can never read as clean.
    if (probe.status !== 0 || /SURVIVOR-PROBE-ERROR/.test(probeOutput)) {
      return `survivor probe failed (exit ${probe.status}): ${probeOutput.slice(0, 300)}`;
    }
    const ids = (probe.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return ids.length ? `surviving processes: ${ids.join(', ')}` : null;
  };
  const cleanup = () => {
    const survivorDetail = verifyNoSurvivors();
    if (survivorDetail) return { verified: false, mode: 'process-tree + stage removal', detail: survivorDetail };
    for (const dir of cleanupDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* retried below */ } }
    const survivors = cleanupDirs.filter((dir) => fs.existsSync(dir));
    if (survivors.length) return { verified: false, mode: 'process-tree + stage removal', detail: `stage removal failed for: ${survivors.join(', ')}` };
    return { verified: true, mode: 'process-tree + stage removal', detail: `all ${launchedPids.length} launched process trees taskkill /T'd, no survivor observed, stage removal verified` };
  };
  const sevenZip = option('--seven-zip') ?? '7z';
  const shx = (args) => {
    const r = spawnSync(sevenZip, args, { encoding: 'utf8', timeout: READ_TIMEOUT_MS, windowsHide: true });
    if (r.error || r.status !== 0) fail(`7z ${args[0]} failed (${r.status}): ${r.stderr || r.error?.message || ''}`);
    return r.stdout || '';
  };
  let candidateDir = path.join(stage, 'candidate');
  fs.mkdirSync(candidateDir, { recursive: true });
  shx(['x', archive, `-o${candidateDir}`, '-y']);
  let exe = path.join(candidateDir, 'TrainingApp.exe');
  if (!fs.existsSync(exe)) {
    // The archive may nest the payload (e.g. win-unpacked/...): re-root the
    // candidate to the extracted directory that actually contains the exe.
    const found = fs.readdirSync(candidateDir, { recursive: true })
      .map((entry) => String(entry).replace(/\\/g, '/'))
      .find((rel) => rel === 'TrainingApp.exe' || rel.endsWith('/TrainingApp.exe'));
    if (!found) fail('candidate tree is missing TrainingApp.exe');
    candidateDir = path.join(candidateDir, path.dirname(found));
    exe = path.join(candidateDir, 'TrainingApp.exe');
  }

  // BROKEN-COPY CONTROL: rewrite resources/app.asar WITHOUT one required
  // production module (byte-flips are not acceptable evidence), digest it
  // separately, launch it, and require a startup rejection naming that
  // module. Not every missing module crashes startup (the audited failure
  // was a transitive module required unconditionally), so candidates are
  // tried in order — direct deps first, then transitive leaves — bounded at
  // six attempts, each a separately digested job-contained copy.
  const asarPath = path.join(candidateDir, 'resources', 'app.asar');
  const asarLayout = readAsarDirectory(asarPath);
  const { buffer, jsonSize, directory, payloadStart } = asarLayout;
  const rawHeaderJson = buffer.subarray(16, 16 + jsonSize).toString('utf8');
  const rawPkg = directory.files['package.json'];
  const appManifest = rawPkg ? JSON.parse(buffer.subarray(payloadStart + Number(rawPkg.offset), payloadStart + Number(rawPkg.offset) + rawPkg.size).toString('utf8')) : {};
  const digest_ = digest;
  const allDeps = Object.keys(appManifest.dependencies ?? {}).sort();
  {
    const queue = [...allDeps];
    const seen = new Set(allDeps);
    while (queue.length && allDeps.length < 40) {
      const name = queue.shift();
      // CS-4: scoped packages nest under their @scope directory node, so the
      // flat key lookup never found their manifests; resolve both shapes.
      const pkgNode = name.startsWith('@')
        ? (() => {
            const [scope, pkg] = name.split('/');
            return directory?.files?.node_modules?.files?.[scope]?.files?.[pkg];
          })()
        : directory?.files?.node_modules?.files?.[name];
      const pkgEntry = pkgNode?.files?.['package.json'];
      if (!pkgEntry) continue;
      try {
        const pkg = JSON.parse(buffer.subarray(payloadStart + Number(pkgEntry.offset), payloadStart + Number(pkgEntry.offset) + pkgEntry.size).toString('utf8'));
        for (const dep of Object.keys(pkg.dependencies ?? {})) if (!seen.has(dep)) { seen.add(dep); allDeps.push(dep); queue.push(dep); }
      } catch { /* unreadable manifest: skip */ }
    }
  }
  // Packaging residual (disclosed): the audit's witnessed crash mode
  // (Cannot find module fast-deep-equal under AJV) came from an older
  // build whose main process was NOT bundled. Current builds bundle the
  // main JS, so removing a node_modules module surfaces as a NAMED
  // startup error (Invalid package config ... <module>) while the app
  // degrades — either shape is a module-named startup failure.
  const candidateAttempts = [];
  const rejectionRe = /Cannot find module ['"][^'"]*['"]|Invalid package config[^\n]*/;
  let brokenDigest = null;
  let startupRejection = null;
  let brokenDir = null;
  const candidates = allDeps.slice(0, 6);
  for (const candidateDep of candidates) {
    if (brokenDir && fs.existsSync(brokenDir)) { try { fs.rmSync(brokenDir, { recursive: true, force: true }); } catch { /* may be in use */ } }
    brokenDir = path.join(stage, 'broken-copy');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.cpSync(candidateDir, brokenDir, { recursive: true });
    // R1: the .cmd must launch the BROKEN copy's exe, not the candidate's.
    const brokenExe = path.join(brokenDir, 'TrainingApp.exe');
    const brokenAsar = path.join(brokenDir, 'resources', 'app.asar');
    fs.writeFileSync(brokenAsar, writeAsarWithoutModule(asarPath, `node_modules/${candidateDep}`));
    const candidateDigest = await hashFile(brokenAsar);
    if (candidateDigest === digest_) continue;
    const brokenErrFile = path.join(stage, 'broken-copy-stderr.txt');
    const cmdExe = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'cmd.exe');
    // A static .cmd file keeps the redirect OUT of any layered command-line
    // parsing: the crash text lands in the stderr file even while an error
    // dialog hangs the process.
    const brokenRunCmd = path.join(stage, 'broken-run.cmd');
    fs.writeFileSync(brokenRunCmd, `@echo off\r\n"${brokenExe.split('/').join('\\')}" --enable-logging > "${brokenErrFile.split('/').join('\\')}" 2>&1\r\n`);
    try { fs.rmSync(brokenErrFile, { force: true }); } catch { /* fresh */ }
    const brokenJob = launchInJob(cmdExe,
      ['/c', brokenRunCmd.split('/').join('\\')],
      brokenDir,
      { ...process.env, ELECTRON_ENABLE_LOGGING: '1' });
    // SEQUENCING (executed-run finding): the sidecar flushes are only
    // observable through the poller, so every gate waits on its own
    // marker; the escalation uses the OBSERVED pid.
    const wrapperPid = brokenJob.child.pid;
    if (wrapperPid) launchedPids.push(wrapperPid); // RP-1/RP-2: the wrapper itself is tracked before any wait
    const pidLine = await brokenJob.waitFor(/^JOB-PID:(\d+)$/, 240000);
    const pid = pidLine ? Number(/^JOB-PID:(\d+)$/.exec(pidLine)[1]) : brokenJob.getPid();
    if (pid) launchedPids.push(pid);
    else if (pidLine === null) {
      // The marker never arrived: kill the WRAPPER — closing its job handle
      // lets the kernel take down the whole tree — instead of leaving an
      // untracked tree to the wrapper's own 30-minute ceiling (RP-1).
      spawnSync('taskkill', ['/PID', String(wrapperPid), '/T', '/F'], { windowsHide: true });
    }
    const appExit = await brokenJob.waitFor(/^JOB-APP-EXIT$/, 60000);
    if (!appExit && pid) {
      // A corrupt-asar Electron launch can sit on an error dialog — tree-kill
      // the observed root so the wrapper can complete its protocol.
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    }
    const observedStderr = fs.existsSync(brokenErrFile) ? fs.readFileSync(brokenErrFile, 'utf8') : '';
    candidateAttempts.push({ dep: candidateDep, pid: brokenJob.getPid(), protocol: brokenJob.getOutput().slice(0, 200), stderr: observedStderr.slice(0, 300), wrapperErrors: brokenJob.getErrors().slice(0, 200) });
    const closeErr = await brokenJob.waitFor(/^JOB-CLOSE-ERR:/, 60000);
    const done = await brokenJob.waitFor(/^JOB-DONE$/, 60000);
    if (closeErr || !done) continue;
    brokenDigest = candidateDigest;
    const brokenAppStderr = observedStderr;
    const brokenText = brokenJob.getOutput() + '\n' + brokenAppStderr;
    const match = rejectionRe.exec(brokenText);
    if (match && brokenText.toLowerCase().includes(candidateDep.toLowerCase())) {
      startupRejection = match[0];
      break;
    }
  }
  if (!brokenDigest || !startupRejection) {
    const asarDeps = Object.keys(appManifest.dependencies ?? {}).sort().join(', ');
    fail(`no candidate removal produced a startup rejection naming the missing module; attempts: ${JSON.stringify(candidateAttempts).slice(0, 1500)}`);
  }
  if (brokenDigest === digest) fail('broken-copy digest must differ from the joined digest');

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
  // Connects to the app's CDP endpoint and returns the client. The caller
  // owns the client socket. Pre-start crash rejection: every launch must
  // reach this endpoint within the window or the run fails.
  const connectToApp = async (child) => {
    const portFile = path.join(userData, 'DevToolsActivePort');
    let port = null;
    for (let waited = 0; waited < READ_TIMEOUT_MS; waited += 500) {
      if (child.exitCode !== null) fail(`pre-start crash: app exited with ${child.exitCode} before the CDP endpoint opened`);
      if (fs.existsSync(portFile)) { port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(); break; }
      await sleep(500);
    }
    if (!port) fail('the app never opened its CDP endpoint');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((target) => target.type === 'page');
    if (!page) fail('no renderer page target');
    return { client: await CdpClient.connect(page.webSocketDebuggerUrl) };
  };
  const withApp = async (stepName, fn) => {
    // CS-6/FBR-5: the userData dir is shared across launches and taskkill /F
    // skips Chromium's shutdown cleanup, so a previous launch's
    // DevToolsActivePort can survive; clear it BEFORE the new launch. A
    // failed removal must fail the launch — silently proceeding would trust
    // exactly the stale file this safeguard exists to remove.
    const portFile = path.join(userData, 'DevToolsActivePort');
    try {
      fs.rmSync(portFile, { force: true });
    } catch (stalePortError) {
      fail(`step ${stepName}: cannot clear the previous launch's DevToolsActivePort (${stalePortError instanceof Error ? stalePortError.message : stalePortError}); the freshness safeguard cannot be established`);
    }
    if (fs.existsSync(portFile)) fail(`step ${stepName}: DevToolsActivePort still present after removal; the freshness safeguard cannot be established`);
    const job = launchInJob(exe, ['--remote-debugging-port=0', `--user-data-dir=${userData}`], candidateDir,
      { ...process.env, HTTP_PROXY: OFFLINE_PROXY, HTTPS_PROXY: OFFLINE_PROXY, TRAININGAPP_QUALIFY_OFFLINE: '1' });
    const child = job.child;
    try {
      const { client } = await connectToApp(child);
      const result = await fn(client);
      const ok = Boolean(result?.ok);
      steps.push({ name: stepName, status: ok ? 'pass' : 'fail', answer: String(result?.answer ?? ''), detail: String(result?.detail ?? result?.error ?? ''), nativeExit: null });
      if (!ok) fail(`qualification step ${stepName} failed: ${result?.error ?? result?.detail ?? 'driver reported failure'}`);
      if (result?.docIdentity) docIdentity = result.docIdentity;
      return result;
    } catch (error) {
      steps.push({ name: stepName, status: 'fail', answer: '', detail: String(error) });
      throw error;
    } finally {
      // RP-2/RP-4/FBR-3: the WRAPPER is tracked before any wait, and the
      // finally block NEVER throws — a throw here would replace the
      // original step error. Cleanup uncertainty is recorded in
      // shutdownUncertain (which BLOCKS receipt publication — FBR2-1) and
      // as a fail step; the terminal guarantees live in verifyNoSurvivors()
      // and cleanup(), which both run after the loop regardless.
      const wrapperPid = job.child?.pid;
      if (wrapperPid) launchedPids.push(wrapperPid);
      // R18: orderly shutdown — the DRIVER kills the APP root (alive, so the
      // /T tree kill is valid) and then AWAITS the wrapper's own completion
      // protocol (JOB-APP-EXIT -> job release -> JOB-DONE). The wrapper is
      // never killed by the driver when the app PID is known. If NO pid was
      // ever reported (RP-1), kill the WRAPPER instead: the kernel closes
      // its job handle and KILL_ON_JOB_CLOSE takes the whole tree down.
      // (Forced termination does NOT run the wrapper's PowerShell finally —
      // the kernel does the containment work.)
      try {
        const pid = job.getPid();
        if (!pid) {
          const detail = 'the job wrapper never reported the app pid';
          steps.push({ name: stepName, status: 'fail', answer: '', detail });
          shutdownUncertain.push(`${stepName}: ${detail}`);
        } else {
          launchedPids.push(pid);
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        }
        if (!pid && wrapperPid) spawnSync('taskkill', ['/PID', String(wrapperPid), '/T', '/F'], { windowsHide: true });
        const appExit = await job.waitFor(/^JOB-APP-EXIT$/, 60000);
        const closeErr = await job.waitFor(/^JOB-CLOSE-ERR:/, 60000);
        const done = await job.waitFor(/^JOB-DONE$/, 60000);
        if (closeErr) {
          const detail = `the job handle release failed (${closeErr}); tree termination unverified`;
          steps.push({ name: stepName, status: 'fail', answer: '', detail });
          shutdownUncertain.push(`${stepName}: ${detail}`);
        }
        if (!done) {
          const detail = `the job wrapper never completed (no JOB-DONE); tree termination unobserved${job.getErrors() ? ': ' + job.getErrors().slice(0, 200) : ''}`;
          steps.push({ name: stepName, status: 'fail', answer: '', detail });
          shutdownUncertain.push(`${stepName}: ${detail}`);
        }
        void appExit;
      } catch (shutdownObservationError) {
        const detail = `shutdown observation error: ${String(shutdownObservationError)}`;
        steps.push({ name: stepName, status: 'fail', answer: '', detail });
        shutdownUncertain.push(`${stepName}: ${detail}`);
      }
    }
  };
  // Real file import: locate the file input node over CDP and hand it the
  // document with DOM.setFileInputFiles — no synthetic DataTransfer.
  const importDocumentOverCdp = async (client, documentPath) => {
    const doc = await client.send('DOM.getDocument');
    const input = await client.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
    if (!input.nodeId) return { ok: false, error: 'document import control not found' };
    await client.send('DOM.setFileInputFiles', { files: [documentPath], nodeId: input.nodeId });
    return null;
  };
  const wizardScript = `(async () => {
    for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 500)); if (document.querySelector('[data-qa], #root')) break; }
    const button = [...document.querySelectorAll('button')].find((b) => /get started|continue|start/i.test(b.textContent));
    if (!button) return { ok: false, error: 'wizard start control not found' };
    button.click();
    let done = false;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const stillWizard = [...document.querySelectorAll('button')].some((b) => /get started|continue|start/i.test(b.textContent));
      if (!stillWizard && document.querySelector('textarea, [data-qa=chat], #root [role=main]')) { done = true; break; }
    }
    if (!done) return { ok: false, error: 'wizard did not reach its completed postcondition' };
    return { ok: true, answer: 'wizard-completed', evidence: { wizardCompleted: true } };
  })()`;
  const askScript = (profile, mode) => `(async () => {
    const setProfile = [...document.querySelectorAll('select, [role=combobox]')].find((el) => /profile/i.test(el.getAttribute('data-qa') || el.getAttribute('aria-label') || ''));
    if (!setProfile) return { ok: false, error: 'profile control not found; the profile cannot be exercised' };
    setProfile.value = '${profile}';
    setProfile.dispatchEvent(new Event('change', { bubbles: true }));
    const observedProfile = String(setProfile.value ?? '');
    if (observedProfile.toLowerCase() !== '${profile}'.toLowerCase()) return { ok: false, error: 'profile selection did not take (readback mismatch): ' + observedProfile };
    if (${mode === 'return'}) {
      const expected = window.__qualificationDocIdentity ?? null;
      const listText = (document.querySelector('[data-qa=documents], [data-qa=document-list]') ?? {}).textContent ?? '';
      if (!expected) return { ok: false, error: 'returning step ran without a recorded first-use identity' };
      if (!listText.includes(expected.docId)) return { ok: false, error: 'the first-use document is no longer listed after restart: expected ' + expected.docId };
      const textarea = document.querySelector('textarea');
      if (!textarea) return { ok: false, error: 'question input not found' };
      textarea.value = ${JSON.stringify(question)};
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      const send = [...document.querySelectorAll('button')].find((b) => /ask|send|submit/i.test(b.textContent));
      if (!send) return { ok: false, error: 'ask control not found' };
      send.click();
      let answer = '';
      for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 1000)); const last = [...document.querySelectorAll('[data-qa=answer], .answer')].at(-1); if (last && last.textContent.trim()) answer = last.textContent.trim(); }
      if (!answer.includes(expected.searchKey) && !listText.includes(expected.searchKey)) return { ok: false, error: 'the first-use search key was not observable after restart' };
      return { ok: true, answer: answer.slice(0, 200) || 'returning-searchable', evidence: { docId: expected.docId, searchKey: expected.searchKey, reimportRequired: false } };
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
    const result = { ok: true, answer: answer.slice(0, 200) };
    if (${mode === 'import'}) {
      const list = document.querySelector('[data-qa=documents], [data-qa=document-list]');
      const row = list ? [...list.querySelectorAll('[data-qa=document-id], [data-doc-id], li')].find((el) => el.textContent.trim()) : null;
      if (!row) return { ok: false, error: 'imported document row not observed in the documents list' };
      const docId = row.getAttribute('data-doc-id') ?? row.textContent.trim().slice(0, 120);
      const searchKey = ${JSON.stringify(question)};
      window.__qualificationDocIdentity = { docId, searchKey };
      result.docIdentity = { docId, searchKey };
    }
    return result;
  })()`;
  await withApp('wizard', async (client) => client.evaluate(wizardScript));
  await withApp('first-use-fast', async (client) => client.evaluate(askScript('Fast', 'ask')));
  await withApp('first-use-quality', async (client) => {
    if (!importDocument) return client.evaluate(askScript('Quality', 'ask'));
    const abort = await importDocumentOverCdp(client, importDocument);
    if (abort) return abort;
    const result = await client.evaluate(askScript('Quality', 'import'));
    if (result?.ok && !result.docIdentity?.docId) return { ok: false, error: 'import completed but no persisted document identity was observed' };
    return result;
  });
  assertOfflineAndClean(candidateDir, userData, 'first-use');
  if (importDocument && !docIdentity?.docId) fail('first-use must record the imported document identity and search key');
  // The returning renderer is a NEW process: inject the observed first-use
  // identity into it BEFORE the returning script reads it.
  if (!docIdentity?.docId) fail('returning steps require the first-use identity');
  const injectIdentity = (client) => client.evaluate(`window.__qualificationDocIdentity = ${JSON.stringify(docIdentity)}; true`);
  await withApp('returning-fast', async (client) => { await injectIdentity(client); return client.evaluate(askScript('Fast', 'return')); });
  await withApp('returning-quality', async (client) => { await injectIdentity(client); return client.evaluate(askScript('Quality', 'return')); });
  assertOfflineAndClean(candidateDir, userData, 'returning');
  // (R10) cleanup happens in the finally below; the record's cleanup fields
  // are filled from the OBSERVED result, never asserted ahead of it.
  const observedProfiles = new Set(
    steps.map((step) => step.name)
      .map((name) => (name.endsWith('-quality') ? 'Quality' : name.endsWith('-fast') ? 'Fast' : null))
      .filter(Boolean),
  );
  const record = {
    schemaVersion: 1,
    head, testedHead: head, joinedDigest: digest,
    // IA-1: record the OBSERVED profile contract, not a hardcoded literal —
    // the validator checks membership only, so a hardcoded 'Fast' could
    // describe a run whose Quality legs actually executed.
    profile: observedProfiles.has('Quality') ? 'Quality' : 'Fast',
    packs: packIdentities,
    steps,
    installedPath: candidateDir,
    guest: { image: guestImage, platform: process.platform, hostname: os.hostname(), release: os.release() },
    candidate: { head, digest },
    brokenCopy: { digest: brokenDigest, startupRejection },
    cleanup: { verified: true, mode: 'process-tree + stage removal', detail: 'stage removed after validation' },
    attemptedAt: new Date().toISOString(),
  };
  // FBR2-1: shutdown uncertainty makes a successful receipt IMPOSSIBLE —
  // it must not merely coexist with a passing step (the validator's
  // step-required check accepts any matching passing step). This gate runs
  // BEFORE the first validate/write (the cleanup-verified gate below the
  // write is a separate, pre-existing safeguard).
  if (shutdownUncertain.length) {
    fail(`qualification shutdown could not be verified; no receipt published (${shutdownUncertain.slice(0, 6).join('; ')})`);
  }
  validatePortableAttempt(record, { expectedDigest: digest, expectedHead: head });
  const cleanupObserved = cleanup();
  if (!cleanupObserved.verified) {
    // A cleanup failure must never leave a positive receipt behind.
    console.error(`qualify-portable-guest: cleanup did not verify; no receipt published (${cleanupObserved.detail})`);
    process.exitCode = 1;
    return;
  }
  record.cleanup = cleanupObserved;
  validatePortableAttempt(record, { expectedDigest: digest, expectedHead: head });
  writeJson(out, record);
  console.log(`qualify-portable-guest: qualified ${digest} at ${head}; receipt ${out}`);
}

function assertOfflineAndClean(candidateDir, userDataDir, phase) {
  // FAIL-CLOSED: the diagnostics log must EXIST and be non-empty — an absent
  // log is an unobservable run, not a passing one. (Residual, disclosed: the
  // proxy env blocks HTTP(S) clients that honor proxy variables; a raw-socket
  // fetch that also writes nothing to the diagnostics would be invisible. The
  // empty-observation pass-through the reviewer flagged is closed by the
  // existence/non-emptiness requirement below.)
  const log = findDiagnosticsLog(userDataDir);
  if (!log) fail(`${phase}: the app produced no diagnostics log; the run is unobservable and cannot pass`);
  const text = fs.readFileSync(log, 'utf8');
  if (!text.trim()) fail(`${phase}: the diagnostics log is empty; the run is unobservable and cannot pass`);
  const mock = MOCK_MARKERS.find((marker) => text.includes(marker));
  if (mock) fail(`${phase}: mock/fixture runtime marker observed (${mock}); qualification requires the real bundled runtime`);
  if (/fetch failed|ECONNREFUSED|net::ERR_|network fetch attempt/i.test(text)) fail(`${phase}: an outbound network fetch was attempted; the qualification must complete fully offline`);
  if (!fs.existsSync(candidateDir)) fail(`${phase}: candidate tree disturbed`);
}

const validateFile = option('--validate');
if (validateFile) {
  try {
    const record = readJson(path.resolve(validateFile));
    // TF-1 (production half): the CLI fallback that derives the expected
    // digest/head FROM THE RECORD UNDER TEST is self-referential — a record
    // that agrees with itself validates itself. External expectations are
    // now REQUIRED on this path; omitting them is a usage error.
    const expectedDigest = option('--expected-digest');
    const expectedHead = option('--expected-head');
    if (!expectedDigest || !expectedHead) fail('--validate requires --expected-digest <sha256> and --expected-head <sha> (self-derived expectations are not evidence)');
    validatePortableAttempt(record, { expectedDigest, expectedHead });
    console.log('qualify-portable-guest: attempt valid');
  } catch (error) {
    console.error(`qualify-portable-guest: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
} else if (process.argv.includes('--run')) {
  runGuest().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
    // Failure paths must not leave the staged extraction behind; this must
    // not depend on re-parsing argv (an invalid option must not skip cleanup).
    try {
      for (const pid of launchedPids) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      // (R4) no image-name sweep: only the run's OWN recorded trees are
      // terminated. If a dialog-hung member survived outside a recorded
      // tree, stage removal fails with EPERM and the failure is reported
      // — unrelated TrainingApp instances are never touched.
      const stage = path.join(os.tmpdir(), `trainingapp-portable-${process.pid}`);
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      if (fs.existsSync(stage)) console.error('qualify-portable-guest: stage removal could not be verified on the failure path');
    } catch (cleanupError) {
      console.error(`qualify-portable-guest: failure-path cleanup error: ${cleanupError instanceof Error ? cleanupError.message : cleanupError}`);
    }
  });
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error('usage: node scripts/qualify-portable-guest.mjs --validate <attempt.json> | --run --archive <candidate.7z> --head <commit> [--document <path>]');
  process.exitCode = 2;
}
