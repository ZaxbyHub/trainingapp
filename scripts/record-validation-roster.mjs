#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const harness = path.join(root, 'scripts', 'quality-harness.mjs');
const fail = (message) => { throw new Error(`record-validation-roster: ${message}`); };
const rosterNames = () => {
  const result = spawnSync(process.execPath, [harness, '--list'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  if (result.status !== 0) fail(`cannot read canonical harness roster: ${result.stderr}`);
  return result.stdout.split(/\r?\n/).filter(Boolean).map(line => line.split('\t')[0]);
};
const option = (args, name) => {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} requires a value`);
  return value;
};
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
};
const digest = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const identityOf = (report) => ({ environment: report.environment, guestImage: report.attempt?.guestImage, device: report.attempt?.device });
const identityHeadMarker = (value) => {
  if (!value || typeof value !== 'object') return null;
  let marker = null;
  for (const [key, item] of Object.entries(value)) {
    if (/head|commit|sha/i.test(key) && typeof item === 'string') marker = item;
    const nested = identityHeadMarker(item);
    if (nested) marker = nested;
  }
  return marker;
};
const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const positive = (report) => report.allGreen === true && Array.isArray(report.gates) && report.gates.length === rosterNames().length && report.gates.every(gate => gate.status === 'pass' && gate.exitCode === 0);
const complete = (report) => Array.isArray(report.gates) && report.gates.length === rosterNames().length && rosterNames().every(name => report.gates.some(gate => gate.name === name));
const freshness = (head, createdAt) => ({ head, createdAt, proof: digest({ head, createdAt }) });
const validFreshness = (proof) => Boolean(proof && typeof proof.head === 'string' && proof.head.length > 0 && typeof proof.createdAt === 'string' && proof.proof === digest({ head: proof.head, createdAt: proof.createdAt }));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const currentHead = () => {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  return result.status === 0 ? result.stdout.trim() : null;
};

function refusal(attempts, reason, outPath) {
  const record = { schemaVersion: 1, classification: 'blocked', verdict: 'blocked', reason, refusedAttempts: attempts };
  if (outPath) writeJson(outPath, record);
  const markers = attempts.map(attempt => JSON.stringify(identityOf(attempt))).join(' | ');
  console.error(`record-validation-roster: refused: ${reason}; identities: ${markers}`);
  return 1;
}
function validateRoster(roster, expectedHead) {
  if (!roster || typeof roster !== 'object' || Array.isArray(roster)) fail('roster must be an object');
  const names = rosterNames();
  if (!Array.isArray(roster.suites) || roster.suites.length !== names.length || names.some(name => !roster.suites.some(item => item.suite === name))) fail('suite roster is incomplete or contains duplicates');
  if (!roster.identity || !roster.identity.environment || typeof roster.identity.guestImage !== 'string' || typeof roster.identity.device !== 'string') fail('canonical identity is incomplete');
  for (const entry of roster.suites) {
    if (typeof entry.head !== 'string' || !entry.guestImage || !entry.dependencies || !Array.isArray(entry.selectedCases) || !Number.isInteger(entry.nativeExit) || !entry.verdict || entry.cleanup === undefined || !entry.attemptId) fail(`suite ${entry.suite} has incomplete evidence bindings`);
  }
  const identities = roster.attempts?.map(identityOf) ?? [];
  if (!identities.length || identities.some(identity => !same(identity, roster.identity))) fail('retained attempt identities do not match the canonical identity');
  if (roster.suites.some(entry => entry.head !== roster.testedHead)) fail('suite head bindings differ from testedHead');
  if (roster.freshnessProof?.head !== roster.testedHead || !validFreshness(roster.freshnessProof)) fail('freshnessProof is absent or inconsistent with testedHead');
  if (roster.verdict === 'pass') {
    if (!roster.suites.every(entry => entry.verdict === 'pass' && entry.nativeExit === 0) || !validFreshness(roster.freshnessProof)) fail('positive verdict has inconsistent suite evidence or freshnessProof');
    if (roster.classification === 'full-windows') {
      const actual = expectedHead ?? currentHead();
      if (!actual || actual !== roster.freshnessProof.head) fail('full-windows roster freshness does not match validation-time HEAD');
    }
    // R3: every positive suite binding must be RECONSTRUCTED from one
    // retained complete passing attempt — a modified roster cannot supply
    // unrelated positive suite evidence while keeping a matching-identity
    // retained attempt.
    const attemptIds = [...new Set(roster.suites.map(entry => entry.attemptId))];
    // An attempt id may be shared by a failed run and its passing retry; the
    // binding source is ANY retained attempt with that id whose gates
    // reproduce every positive suite binding.
    const candidates = (roster.attempts ?? []).filter(attempt => {
      const id = attempt.attempt?.id ?? attempt.id;
      return attemptIds.includes(id);
    });
    if (!candidates.length) fail('the suites' + String.fromCharCode(39) + ' attemptId does not resolve to a retained attempt');
    const reproduces = (attempt) => {
      const gates = attempt.gates ?? [];
      const attemptId = attempt.attempt?.id ?? attempt.id;
      // R3: EVERY derived binding must match the retained attempt — gate
      // results, head, and the attempt-derived identity/evidence fields.
      // headEvidence derives per attempt the same way the build derives it
      // (identityHeadMarker over the attempt's own identity).
      const attemptHead = identityHeadMarker(identityOf(attempt)) ?? attempt.environment?.commit ?? attempt.attempt?.head;
      return roster.suites.every(entry => {
        const gate = gates.find(g => g.name === entry.suite);
        if (!gate) return false;
        const evidence = attempt.attempt ?? attempt;
        return gate.exitCode === entry.nativeExit
          && gate.status === entry.verdict
          && entry.attemptId === attemptId
          && entry.head === attemptHead
          && entry.guestImage === evidence.guestImage
          && JSON.stringify(entry.dependencies ?? {}) === JSON.stringify(attempt.environment?.toolchain ?? {})
          && JSON.stringify(entry.selectedCases ?? []) === JSON.stringify(evidence.selectedCases ?? [])
          && JSON.stringify(entry.cleanup ?? {}) === JSON.stringify(evidence.cleanup ?? {});
      });
    };
    const anyRep = candidates.some(reproduces);
    if (!anyRep) {
      const observations = candidates.map(attempt => {
        const gates = attempt.gates ?? [];
        const evidence = attempt.attempt ?? attempt;
        const bad = [];
        for (const entry of roster.suites) {
          const gate = gates.find(g => g.name === entry.suite);
          if (!gate) { bad.push(entry.suite + ':no-gate'); continue; }
          if (gate.exitCode !== entry.nativeExit) bad.push(entry.suite + '.ec:' + gate.exitCode + '!=' + entry.nativeExit);
          if (gate.status !== entry.verdict) bad.push(entry.suite + '.st:' + gate.status + '!=' + entry.verdict);
          if (entry.attemptId !== (attempt.attempt?.id ?? attempt.id)) bad.push(entry.suite + '.aid');
          if (entry.head !== (identityHeadMarker(identityOf(attempt)) ?? attempt.environment?.commit)) bad.push(entry.suite + '.head');
          if (entry.guestImage !== evidence.guestImage) bad.push(entry.suite + '.gi');
          if (JSON.stringify(entry.dependencies ?? null) !== JSON.stringify(attempt.environment?.toolchain ?? null)) bad.push(entry.suite + '.dep');
          if (JSON.stringify(entry.selectedCases ?? null) !== JSON.stringify(evidence.selectedCases ?? null)) bad.push(entry.suite + '.sc');
          if (JSON.stringify(entry.cleanup ?? null) !== JSON.stringify(evidence.cleanup ?? null)) bad.push(entry.suite + '.cl');
        }
        return bad;
      });
      fail('no retained attempt reproduces the positive suite bindings; observations: ' + JSON.stringify(observations).slice(0, 1200));
    }
  }
  return true;
}

const args = process.argv.slice(2);
try {
  const validatePath = option(args, '--validate');
  if (validatePath) {
    validateRoster(readJson(path.resolve(root, validatePath)), option(args, '--expected-head'));
    console.log('record-validation-roster: valid');
  } else {
    const attemptsArg = option(args, '--attempts');
    const outArg = option(args, '--out');
    if (!attemptsArg || !outArg) fail('usage: --attempts <a.json,b.json> --out <roster.json>');
    const attempts = attemptsArg.split(',').map(file => readJson(path.resolve(root, file)));
    if (!attempts.length) fail('at least one attempt is required');
    const identity = identityOf(attempts[0]);
    if (attempts.some(attempt => !same(identityOf(attempt), identity))) process.exitCode = refusal(attempts, 'attempt identities differ', path.resolve(root, outArg));
    else if (!attempts.some(complete)) process.exitCode = refusal(attempts, 'no attempt contains the complete canonical harness roster', path.resolve(root, outArg));
    else {
      const completeRuns = attempts.filter(complete);
      const selected = completeRuns.find(positive);
      if (!selected) process.exitCode = refusal(attempts, 'no complete passing attempt is available', path.resolve(root, outArg));
      else {
        const names = rosterNames();
        const head = selected.environment?.commit;
        const headMarker = attempts.find(attempt => same(identityOf(attempt), identity))?.environment?.commit ?? head;
        const headEvidence = identityHeadMarker(identity) ?? headMarker;
        const suites = names.map(name => {
          const gate = selected.gates.find(entry => entry.name === name);
          return {
            suite: name,
            head: headEvidence,
            guestImage: selected.attempt.guestImage,
            dependencies: selected.environment.toolchain,
            selectedCases: selected.attempt.selectedCases,
            nativeExit: gate.exitCode,
            verdict: gate.status,
            cleanup: selected.attempt.cleanup,
            attemptId: selected.attempt.id,
          };
        });
        const createdAt = new Date().toISOString();
        const roster = {
          schemaVersion: 1,
          testedHead: headEvidence,
          classification: selected.attempt.classification ?? 'ci-only',
          identity,
          suites,
          verdict: 'pass',
          complete: true,
          freshnessProof: freshness(headEvidence, createdAt),
          attempts,
        };
        validateRoster(roster);
        writeJson(path.resolve(root, outArg), roster);
        console.log('record-validation-roster: complete passing roster recorded');
      }
    }
  }
} catch (error) {
  console.error(`record-validation-roster: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
