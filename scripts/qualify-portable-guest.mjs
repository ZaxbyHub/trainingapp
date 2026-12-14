#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

async function runGuest() {
  if (process.platform !== 'win32') fail('--run is supported only inside a Windows guest');
  const archive = path.resolve(option('--archive') ?? '');
  const head = option('--head');
  const out = path.resolve(option('--out') ?? 'portable-attempt.json');
  const runner = path.resolve(option('--runner') ?? 'portable-qualification-runner.ps1');
  if (!fs.existsSync(archive) || !validHead(head)) fail('--archive must exist and --head must be a 40-character commit');
  if (!fs.existsSync(runner)) fail(`qualification runner is missing: ${runner}`);
  const digest = await hashFile(archive);
  const guestImage = process.env.TRAININGAPP_GUEST_IMAGE || `${os.hostname()}-${os.release()}`;
  const stage = path.join(os.tmpdir(), `trainingapp-portable-${process.pid}`);
  fs.mkdirSync(stage, { recursive: false });
  const candidate = path.join(stage, path.basename(archive));
  const control = path.join(stage, 'broken-copy.7z');
  fs.copyFileSync(archive, candidate);
  const brokenBytes = fs.readFileSync(candidate);
  if (brokenBytes.length < 64) fail('candidate is too small to make a broken-copy control');
  brokenBytes[0] ^= 0xff;
  fs.writeFileSync(control, brokenBytes);
  const brokenDigest = await hashFile(control);
  const invoke = (args) => {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, ...args], { cwd: stage, encoding: 'utf8', timeout: 30 * 60 * 1000, windowsHide: true });
    if (result.error || result.status !== 0) fail(`guest qualification runner failed (${result.status}): ${result.stderr || result.error?.message || ''}`);
    return `${result.stdout || ''}\n${result.stderr || ''}`;
  };
  const cleanup = () => { if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true }); };
  let output;
  try {
    output = invoke(['-Candidate', candidate, '-BrokenCopy', control]);
  } catch (error) {
    cleanup();
    throw error;
  }
  let observations;
  try { observations = JSON.parse(output.trim().split(/\r?\n/).filter(Boolean).at(-1)); } catch (error) { fail(`runner did not produce a JSON result: ${error}`); }
  const record = {
    schemaVersion: 1,
    head,
    testedHead: head,
    joinedDigest: digest,
    profile: observations.profile,
    packs: observations.packs,
    steps: observations.steps,
    installedPath: observations.installedPath,
    guest: { image: guestImage, platform: process.platform, hostname: os.hostname(), release: os.release() },
    candidate: { head, digest },
    brokenCopy: { digest: brokenDigest, startupRejection: observations.brokenCopyStartupRejection },
    cleanup: observations.cleanup,
    attemptedAt: new Date().toISOString(),
  };
  validatePortableAttempt(record, { expectedDigest: digest, expectedHead: head });
  writeJson(out, record);
  cleanup();
  console.log(`qualify-portable-guest: qualified ${digest} at ${head}; receipt ${out}`);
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
  console.error('usage: node scripts/qualify-portable-guest.mjs --validate <attempt.json> --expected-digest <sha256> --expected-head <commit> | --run --archive <candidate.7z> --head <commit>');
  process.exitCode = 2;
}
