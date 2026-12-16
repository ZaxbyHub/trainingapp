#!/usr/bin/env node
/**
 * Build the FULL offline-capable testers bundle for a release.
 *
 * Usage:
 *   node scripts/build-portable-release.mjs [--mx <0-9>]            (staging build)
 *   node scripts/build-portable-release.mjs --emit-distribution \
 *        --archive <staged-candidate.7z> [--allow-unqualified]     (promotion;
 *        reads the guest receipt from staging/portable-attempt.json)
 *
 * The output directory is FIXED at desktop/desktop-release/staging/:
 *   TrainingApp-portable-<version>-<sha>-win64.7z.part-00, ...part-01, ...
 *   SHA256SUMS-parts.txt, <archive>.sha256, README-portable.txt
 *
 * A CI build.yml ZIP is NOT a testers release: it lacks the staged real
 * weights and both knowledge packs. This script is the canonical recipe.
 * Requires real model weights under models/ and both course packs under
 * desktop/knowledge-pack-src/, plus 7-Zip on PATH or at a standard location.
 *
 * The recipe is Windows-first (7-Zip, TrainingApp.exe, npm.cmd) but every
 * step below is a plain program invocation.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = process.argv.slice(2);

const fail = (msg) => { console.error(`build-portable-release: ${msg}`); process.exit(1); };

/** Read a flag that REQUIRES a value. A dangling flag (or a flag followed by
 * another flag) is an operator error and must say so, not resolve to
 * `undefined` and crash inside path.resolve. */
const flagValue = (name) => {
  const idx = args.indexOf(name);
  if (idx < 0) return null;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) {
    fail(`${name} requires a value (got ${value === undefined ? 'no value' : value})`);
  }
  return value;
};

const outValue = flagValue('--out');
const mxValue = flagValue('--mx');
const emitDistribution = args.includes('--emit-distribution');
const allowUnqualified = args.includes('--allow-unqualified');
if (emitDistribution && allowUnqualified) fail('--allow-unqualified cannot be combined with --emit-distribution');
const STAGING = path.join(ROOT, 'desktop/desktop-release/staging');
const DISTRIBUTION = path.join(ROOT, 'desktop/desktop-release/distribution');
const OUT = path.resolve(outValue ?? STAGING);
const MX = mxValue ?? '5';
const PART_BYTES = 1900 * 1024 * 1024; // under GitHub's 2 GiB per-asset cap

// Windows batch shims (.cmd/.bat) cannot be spawned without a shell on
// modern Node (CVE-2024-27980), so ONLY those go through cmd.exe. Every
// other program is spawned directly, so its arguments - including paths
// with spaces - reach it unchanged instead of being re-parsed by a shell.
// A build step that hangs forever (a stalled download, a wedged
// electron-builder) would leave the operator with no release and no
// diagnosis. The ceiling is deliberately generous - a real 15 GB build
// takes minutes, not hours - so it bounds a hang without ever aborting a
// legitimate build.
const STEP_TIMEOUT_MS = 4 * 60 * 60 * 1000;

const needsShell = (cmd) => process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
const quoteArg = (a) => (/[\s"&<>^()|]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
const run = (cmd, cmdArgs, cwd = ROOT) => {
  const shell = needsShell(cmd);
  const argv = shell ? cmdArgs.map(quoteArg) : cmdArgs;
  console.log(`\n> ${cmd} ${argv.join(' ')}  [${cwd}]`);
  const r = spawnSync(cmd, argv, {
    cwd,
    stdio: 'inherit',
    shell,
    timeout: STEP_TIMEOUT_MS,
  });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    fail(`command timed out after ${STEP_TIMEOUT_MS / 60000} minutes: ${cmd} ${argv.join(' ')}`);
  }
  if (r.status !== 0) fail(`command failed (${r.status}): ${cmd} ${argv.join(' ')}`);
};
const npm = (cmd) => (process.platform === 'win32' ? `${cmd}.cmd` : cmd);

if (!/^[0-9]$/.test(MX)) fail('--mx must be a single digit 0-9');

if (emitDistribution) {
  const archiveArg = flagValue('--archive');
  if (!archiveArg) fail('distribution promotion requires --archive <staged-candidate.7z>');
  const candidate = path.resolve(archiveArg);
  // Windows paths are case-insensitive; compare the prefix case-blindly so
  // equivalent spellings of the staging directory are not spuriously refused.
  const norm = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
  if (!norm(candidate).startsWith(norm(`${STAGING}${path.sep}`))) fail('distribution promotion accepts candidates only from desktop/desktop-release/staging/');
  const archiveName = path.basename(candidate);
  const sidecar = path.join(path.dirname(candidate), `${archiveName}.sha256`);
  const partsFile = path.join(path.dirname(candidate), 'SHA256SUMS-parts.txt');
  const candidatePath = candidate;
  const failPromotion = (message) => fail(`distribution promotion refused: ${message}`);
  if (!fs.existsSync(candidatePath) || !fs.existsSync(partsFile) || !fs.existsSync(sidecar)) failPromotion('candidate archive and both checksum files are required');
  const digestStream = async (file) => {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  const sidecarMatch = fs.readFileSync(sidecar, 'utf8').trim().match(/^([0-9a-f]{64})\s+/i);
  if (!sidecarMatch || sidecarMatch[1].toLowerCase() !== await digestStream(candidatePath)) failPromotion('joined archive sidecar checksum mismatch');
  const partRows = fs.readFileSync(partsFile, 'utf8').split(/\r?\n/).filter(Boolean);
  if (!partRows.length) failPromotion('per-part checksum file is empty');
  const joinedPartsHash = createHash('sha256');
  for (let index = 0; index < partRows.length; index += 1) {
    const row = partRows[index];
    const match = row.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (!match) failPromotion(`malformed per-part checksum row: ${row}`);
    const expectedName = `${archiveName}.part-${String(index).padStart(2, '0')}`;
    if (path.basename(match[2]) !== expectedName) failPromotion(`unexpected or out-of-order part: ${match[2]}`);
    const partPath = path.join(path.dirname(candidatePath), expectedName);
    if (!fs.existsSync(partPath) || (await digestStream(partPath)) !== match[1].toLowerCase()) failPromotion(`part checksum mismatch: ${match[2]}`);
    for await (const chunk of fs.createReadStream(partPath)) joinedPartsHash.update(chunk);
  }
  if (joinedPartsHash.digest('hex') !== sidecarMatch[1].toLowerCase()) failPromotion('verified parts do not join to the archive digest');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: STEP_TIMEOUT_MS });
  if (head.status !== 0) failPromotion('cannot resolve current head');
  const attemptFile = path.join(STAGING, 'portable-attempt.json');
  if (!fs.existsSync(attemptFile)) failPromotion('portable-attempt.json is missing');
  const validator = await import(pathToFileURL(path.join(ROOT, 'scripts/qualify-portable-guest.mjs')).href);
  const attempt = JSON.parse(fs.readFileSync(attemptFile, 'utf8'));
  validator.validatePortableAttempt(attempt, { expectedDigest: sidecarMatch[1].toLowerCase(), expectedHead: head.stdout.trim() });
  fs.mkdirSync(DISTRIBUTION, { recursive: true });
  const promoted = path.join(DISTRIBUTION, archiveName);
  if (fs.existsSync(promoted)) failPromotion(`distribution archive already exists: ${archiveName}`);
  if (await digestStream(candidatePath) !== sidecarMatch[1].toLowerCase()) failPromotion('candidate changed before promotion');
  // R5: failure-safe promotion — compute the FULL move plan (archive +
  // support assets), verify no destination collides, then move everything
  // in one pass. Any failure rolls the archive back to staging so a retry
  // is possible; if any rollback rename itself fails, the aggregate error
  // names every unrestored path so the partial state is never silent.
  const stageDir = path.dirname(candidatePath);
  const partPrefix = archiveName + '.part-';
  const readme = path.join(stageDir, 'README-portable.txt');
  if (!fs.existsSync(readme)) failPromotion('staged README-portable.txt is required for promotion');
  const moves = [];
  for (const entry of fs.readdirSync(stageDir)) {
    if (entry.startsWith(partPrefix)
        || entry === archiveName + '.sha256'
        || entry === 'SHA256SUMS-parts.txt'
        || entry === 'README-portable.txt') {
      moves.push([path.join(stageDir, entry), path.join(DISTRIBUTION, entry)]);
    }
  }
  for (const [, dest] of moves) {
    if (fs.existsSync(dest)) failPromotion(`distribution destination already exists: ${dest}`);
  }
  const moved = [];
  try {
    fs.renameSync(candidatePath, promoted);
    moved.push([promoted, candidatePath]);
    for (const [src, dest] of moves) {
      fs.renameSync(src, dest);
      moved.push([dest, src]);
    }
  } catch (error) {
    // Roll back everything this run moved, then re-raise. Rollback is
    // best-effort but never silent: collect every restore failure and
    // surface them so the operator knows exactly which paths ended up
    // where before retrying or repairing manually.
    const rollbackFailures = [];
    for (const [dest, src] of moved.reverse()) {
      try { fs.renameSync(dest, src); } catch (rollbackError) {
        rollbackFailures.push(`${dest} -> ${src}: ${rollbackError.message}`);
      }
    }
    if (rollbackFailures.length) {
      failPromotion(`rollback incomplete after move failure (${error.message}); unrestored paths: ${rollbackFailures.join('; ')}`);
    }
    throw error;
  }
  // The unqualified-candidate marker describes the archive while it is
  // still in staging; once promoted it is qualified — remove the marker
  // so staging cannot contradict the distribution set.
  const marker = path.join(stageDir, 'UNQUALIFIED-CANDIDATE.txt');
  if (fs.existsSync(marker)) fs.rmSync(marker);
  console.log(`build-portable-release: promoted qualified archive ${promoted}`);
  process.exit(0);
}
const { STAGED_MODELS } = await import(pathToFileURL(path.join(ROOT, 'desktop/scripts/stage-installer-resources.mjs')).href);
for (const model of STAGED_MODELS) {
  for (const rel of model.files) {
    const file = path.join(ROOT, 'models', model.id, rel);
    if (!fs.existsSync(file)) fail(`required real model weight missing: models/${model.id}/${rel} (stage it per PACKAGING.md; fixtures are forbidden)`);
    // Only weight binaries must be real; tokenizer/config files are legitimately small.
    if (/\.(gguf|onnx)$/.test(rel)) {
      const size = fs.statSync(file).size;
      if (size < 1024 * 1024) fail(`suspicious ${size}-byte model weight: models/${model.id}/${rel}`);
    }
  }
}
const packSrc = path.join(ROOT, 'desktop/knowledge-pack-src');
if (!fs.existsSync(packSrc) || fs.readdirSync(packSrc).length < 2) fail('both knowledge packs must be present in desktop/knowledge-pack-src/');

const sha = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: STEP_TIMEOUT_MS });
if (sha.status !== 0) fail('cannot resolve short HEAD sha');
const shortSha = (sha.stdout ?? '').trim();
if (!/^[0-9a-f]{7,40}$/.test(shortSha)) fail(`cannot resolve short HEAD sha (got ${JSON.stringify(shortSha)})`);
const branchOut = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: STEP_TIMEOUT_MS });
const branch = branchOut.status === 0 ? (branchOut.stdout ?? '').trim() : '';
// A detached HEAD has no branch name; say "detached HEAD" rather than
// printing a branch the build did not come from.
const branchLabel = branch && branch !== 'HEAD' ? branch : 'detached HEAD';
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop/package.json'), 'utf8')).version ?? '0.1.0';
const archiveName = `TrainingApp-portable-${version}-${shortSha}-win64.7z`;
const archive = path.join(OUT, archiveName);
if (allowUnqualified && OUT !== STAGING) fail('--allow-unqualified is permitted only for the canonical staging directory');

// A dirty tree means the shipped bytes do not match the named commit (the
// staged weights and packs are not in git at all). Say so in the build log
// and in the README rather than implying a clean provenance.
const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', timeout: STEP_TIMEOUT_MS });
const isDirty = dirty.status === 0 && (dirty.stdout ?? '').trim().length > 0;
if (isDirty) {
  console.warn(`build-portable-release: WARNING — the working tree is dirty; the archive does not match commit ${shortSha} exactly`);
}

if (OUT !== STAGING) fail('portable archive output is fixed at desktop/desktop-release/staging/; --out may only repeat that path');
fs.mkdirSync(OUT, { recursive: true });
// A previous run into the same OUT can leave an archive and split parts
// behind. `7z a` UPDATES an existing archive (it keeps entries that are no
// longer in the source) and stale parts would be uploaded next to the new
// ones, so the output set is cleared before anything is written.
for (const stale of [
  archive,
  path.join(OUT, `${archiveName}.sha256`),
  path.join(OUT, 'SHA256SUMS-parts.txt'),
  path.join(OUT, 'UNQUALIFIED-CANDIDATE.txt'),
  ...fs.readdirSync(OUT).filter((f) => f.startsWith(`${archiveName}.part-`)).map((f) => path.join(OUT, f)),
]) {
  if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
}

run(npm('npm'), ['--prefix', 'web_ui', 'run', 'prepare-models']);
run(npm('npm'), ['--prefix', 'web_ui', 'run', 'build:desktop']);
run(npm('npm'), ['--prefix', 'desktop', 'run', 'compile']);
run(process.execPath, ['desktop/scripts/stage-installer-resources.mjs']);
run(process.execPath, ['desktop/scripts/build-installer-manifest.mjs', '--stage-dir', 'desktop/installer-resources', '--out', 'desktop/installer-resources/manifest.json']);
run(npm('npx'), ['electron-builder', '--win', '--dir', '--x64'], path.join(ROOT, 'desktop'));

const unpacked = path.join(ROOT, 'desktop/desktop-release/win-unpacked');

const readme = `TrainingApp portable build (real weights, offline-capable)
===========================================================
Build: ${isDirty ? 'DIRTY WORKING TREE at' : branchLabel} ${shortSha} (${new Date().toISOString().slice(0, 10)}), win-unpacked dir target
Contains: full real model weights (embedding, fast LLM, quality LLM,
reranker), both bundled knowledge packs, docs. Fully offline-capable.

${isDirty ? 'WARNING: the working tree was dirty at build time, so these bytes do\nnot match commit ' + shortSha + ' exactly.\n\n' : ''}Run: unpack the archive, then run TrainingApp.exe from the
win-unpacked folder. The app self-verifies resources/manifest.json at
every startup (a missing/corrupt file fails closed with named files).

Unsigned build (code signing deferred - ADR-0010): SmartScreen will
show an unknown-publisher warning on first run; choose More info ->
Run anyway.

Rejoining the split parts
-------------------------
The release publishes the archive in sub-2GiB parts
(${archiveName}.part-00, .part-01, ...). Rejoin them BYTE FOR BYTE, in
order, then verify:

  Windows (PowerShell):
    $parts = Get-ChildItem "${archiveName}.part-*" | Sort-Object Name
    $out = [System.IO.File]::Create("${archiveName}")
    foreach ($p in $parts) { $s = [System.IO.File]::OpenRead($p.FullName); $s.CopyTo($out); $s.Dispose() }
    $out.Dispose()

  Linux/macOS:
    cat ${archiveName}.part-* > ${archiveName}

Verify each part, then the rejoined archive:

  Windows (PowerShell) - COMPARE against the published checksums; the
  published files are the evidence and must not be overwritten:
    Get-ChildItem "${archiveName}.part-*" | Sort-Object Name | ForEach-Object {
      $want = (Select-String -Path SHA256SUMS-parts.txt -SimpleMatch $_.Name).Line
      $got = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
      if ($want -notmatch $got) { throw "checksum mismatch: $($_.Name)" }
      "ok $($_.Name)"
    }
    $want = (Get-Content "${archiveName}.sha256").Split()[0]
    $got = (Get-FileHash "${archiveName}" -Algorithm SHA256).Hash.ToLower()
    if ($want -ne $got) { throw "whole-archive checksum mismatch" }

  Linux/macOS:
    sha256sum -c SHA256SUMS-parts.txt          # every part
    sha256sum ${archiveName}                   # must equal ${archiveName}.sha256

The whole-archive digest is in ${archiveName}.sha256 (the ".sha256" sidecar).
`;
fs.writeFileSync(path.join(unpacked, 'README-portable.txt'), readme);
fs.writeFileSync(path.join(OUT, 'README-portable.txt'), readme);

// The bundle gate runs AFTER the README is in place so the README is
// verified too, and with --verify-hashes so the packaged bytes are checked
// against the manifest instead of only their sizes.
run(process.execPath, ['scripts/check-portable-bundle.mjs', unpacked, '--verify-hashes']);

const sevenZip = [
  'C:/Program Files/7-Zip/7z.exe',
  'C:/Program Files (x86)/7-Zip/7z.exe',
  '7z',
].find((candidate) => spawnSync(candidate, ['i'], { encoding: 'utf8', timeout: STEP_TIMEOUT_MS }).status === 0);
if (!sevenZip) fail('7-Zip not found (PATH or standard Windows install path)');
run(sevenZip, ['a', '-t7z', `-mx=${MX}`, '-y', archive, 'win-unpacked'], path.join(ROOT, 'desktop/desktop-release'));
run(sevenZip, ['t', archive]);

const hashFile = (file) => {
  const h = createHash('sha256');
  const input = fs.createReadStream(file);
  return new Promise((resolve, reject) => {
    input.on('data', (chunk) => h.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolve(h.digest('hex')));
  });
};

const wholeHash = await hashFile(archive);
fs.writeFileSync(path.join(OUT, `${archiveName}.sha256`), `${wholeHash}  ${archiveName}\n`);

const partLines = [];
const input = fs.createReadStream(archive);
let partIndex = 0;
let partBytes = 0;
let partStream = null;
let partHash = createHash('sha256');
for await (const chunk of input) {
  let offset = 0;
  while (offset < chunk.length) {
    if (!partStream) {
      const name = `${archiveName}.part-${String(partIndex).padStart(2, '0')}`;
      partStream = fs.createWriteStream(path.join(OUT, name));
      partStream.on('error', (err) => fail(`failed writing ${name}: ${err instanceof Error ? err.message : err}`));
      partBytes = 0;
      partHash = createHash('sha256');
    }
    const room = PART_BYTES - partBytes;
    const take = Math.min(room, chunk.length - offset);
    const slice = chunk.subarray(offset, offset + take);
    // Honour the write stream's backpressure: a slow disk must not let the
    // queued buffer grow without bound while the archive is streamed.
    if (!partStream.write(slice)) await once(partStream, 'drain');
    partHash.update(slice);
    partBytes += take;
    offset += take;
    if (partBytes === PART_BYTES) {
      await new Promise((resolve) => partStream.end(resolve));
      partLines.push(`${partHash.digest('hex')}  ${archiveName}.part-${String(partIndex).padStart(2, '0')}`);
      partStream = null;
      partIndex += 1;
    }
  }
}
if (partStream) {
  await new Promise((resolve) => partStream.end(resolve));
  partLines.push(`${partHash.digest('hex')}  ${archiveName}.part-${String(partIndex).padStart(2, '0')}`);
}
fs.writeFileSync(path.join(OUT, 'SHA256SUMS-parts.txt'), partLines.join('\n') + '\n');
const partsVerified = fs.readFileSync(path.join(OUT, 'SHA256SUMS-parts.txt'), 'utf8').trim().split(/\r?\n/);
for (const line of partsVerified) {
  const match = line.match(/^([0-9a-f]{64})  (.+)$/i);
  if (!match) fail(`malformed part checksum row: ${line}`);
  const partPath = path.join(OUT, path.basename(match[2]));
  if (!fs.existsSync(partPath) || await hashFile(partPath) !== match[1].toLowerCase()) fail(`per-part checksum verification failed: ${match[2]}`);
}
if (await hashFile(archive) !== wholeHash || fs.readFileSync(path.join(OUT, `${archiveName}.sha256`), 'utf8').trim().split(/\s+/)[0] !== wholeHash) fail('joined archive checksum verification failed');
if (allowUnqualified) fs.writeFileSync(path.join(OUT, 'UNQUALIFIED-CANDIDATE.txt'), `CANDIDATE — NOT QUALIFIED\nArchive: ${archiveName}\nSHA-256: ${wholeHash}\nHead: ${shortSha}\n`);
console.log(`\nbuild-portable-release: CANDIDATE — NOT QUALIFIED — ${archiveName} (${wholeHash})`);
console.log(`Staged ${partLines.length} checked parts + SHA256SUMS-parts.txt + ${archiveName}.sha256 + README-portable.txt in ${OUT}`);
for (const line of partLines) console.log(`  ${line.split('  ')[1]}`);
console.log(`Output directory: ${OUT}`);
