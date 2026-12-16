// AC-436.2 (issue #436) — the offline Windows portable bundle must be
// qualified inside a clean Windows guest before distribution, and the
// qualification receipt must be validated, not trusted.
//
// RED at base, GREEN after the fix.
//
// The producer under test is scripts/qualify-portable-guest.mjs. It runs
// inside the Windows guest, stages only the joined candidate plus a
// standalone runner, and records the attempt in portable-attempt.json. This
// spec drives the producer's VALIDATION surface over synthetic attempt
// records: a fully formed, artifact-bound attempt must be ACCEPTED, and an
// attempt that is missing a required field, stale, synthetic, non-Windows,
// digest-mismatched, incomplete, or that carries no broken-copy control must
// be REJECTED.
//
// Contract this spec freezes for the fix (the implementer conforms to it):
//   * scripts/qualify-portable-guest.mjs exists and exposes a validation
//     surface: either an exported validator function
//     (validatePortableAttempt(record, { expectedDigest, expectedHead })) or
//     a `--validate <file>` command line mode. The spec uses whichever the
//     producer exposes.
//   * An accepted attempt record carries: the tested head, the joined
//     archive digest, the observed profile (Fast or Quality), the pack
//     identities, the per-step results (the wizard step plus the four
//     supported first-use/returning answers), the installed path, the guest
//     identity with platform win32, and an independent broken-copy control
//     (its own digest plus the recorded startup rejection).
//   * The validator rejects an attempt whose head or joined digest does not
//     match the artifact under test, whose guest identity is absent or
//     reports a platform other than win32, whose step list is short, or
//     whose broken-copy control is absent, unrejected or not separately
//     digested.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'vitest';

const TAG = 'AC-436.2-qualification-receipt';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const PRODUCER = path.join(REPO_ROOT, 'scripts', 'qualify-portable-guest.mjs');

const HEAD = 'a'.repeat(40);
const STALE_HEAD = 'b'.repeat(40);
const DIGEST = 'c'.repeat(64);
const WRONG_DIGEST = 'd'.repeat(64);
const BROKEN_DIGEST = 'e'.repeat(64);
const GUEST_IMAGE = 'windows-2022-eval-23H2';
const INSTALLED_PATH = 'C:\\Users\\Public\\TrainingApp';

const STEP_NAMES = [
  'wizard',
  'first-use-fast',
  'first-use-quality',
  'returning-fast',
  'returning-quality',
];

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function fail(detail: string): never {
  throw new Error(`${TAG}: ${detail}`);
}

function requireTrue(condition: boolean, detail: string): void {
  if (!condition) fail(detail);
}

type Attempt = Record<string, unknown>;

function baseAttempt(): Attempt {
  const steps = STEP_NAMES.map((name) => ({ name, status: 'pass', answer: `${name}-answer` }));
  const packs = [
    { id: 'bundled-docs/opmed-initial-1.0.0', digest: '1'.repeat(64) },
    { id: 'training/opmed-cdp-mlc-1.0.1', digest: '2'.repeat(64) },
  ];
  return {
    schemaVersion: 1,
    // tested head (canonical name plus the tolerated synonyms)
    head: HEAD,
    testedHead: HEAD,
    headSha: HEAD,
    // joined archive digest
    joinedDigest: DIGEST,
    joinedSha256: DIGEST,
    digest: DIGEST,
    // observed profile
    profile: 'Fast',
    observedProfile: 'Fast',
    // pack identities
    packs,
    packIdentities: packs,
    // per-step results: the wizard step plus four supported answers
    steps,
    stepResults: steps,
    perStepResults: steps,
    // installed path
    installedPath: INSTALLED_PATH,
    installPath: INSTALLED_PATH,
    // guest identity
    guest: { image: GUEST_IMAGE, platform: 'win32' },
    guestImage: GUEST_IMAGE,
    environment: { image: GUEST_IMAGE, platform: 'win32' },
    // the artifact binding the attempt claims to have qualified
    candidate: { head: HEAD, digest: DIGEST },
    // the independent broken-copy control
    brokenCopy: {
      digest: BROKEN_DIGEST,
      startupRejection: 'app exited during setup: Cannot find module fast-deep-equal',
    },
    brokenCopyControl: {
      digest: BROKEN_DIGEST,
      startupRejection: 'app exited during setup: Cannot find module fast-deep-equal',
    },
  };
}

function attemptWith(mutate: (attempt: Attempt) => void): Attempt {
  const attempt = baseAttempt();
  mutate(attempt);
  return attempt;
}

const EXPECTATIONS = {
  expectedDigest: DIGEST,
  expectedHead: HEAD,
  digest: DIGEST,
  head: HEAD,
  expected: { digest: DIGEST, head: HEAD },
};

type Decision = { accepted: boolean; detail: string };

function classify(value: unknown, threw: string | null): Decision | null {
  if (threw) return { accepted: false, detail: `validator threw: ${threw}` };
  if (value === true) return { accepted: true, detail: 'validator returned true' };
  if (value === false) return { accepted: false, detail: 'validator returned false' };
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    return value.trim() === ''
      ? { accepted: true, detail: 'validator returned an empty reason' }
      : { accepted: false, detail: `validator returned a rejection: ${value}` };
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['ok', 'valid', 'accepted', 'pass', 'passed', 'success']) {
      if (typeof record[key] === 'boolean') {
        return record[key]
          ? { accepted: true, detail: `validator reported ${key}=true` }
          : { accepted: false, detail: `validator reported ${key}=false` };
      }
    }
    for (const key of ['errors', 'failures', 'reasons', 'problems', 'issues']) {
      if (Array.isArray(record[key])) {
        const list = record[key] as unknown[];
        return list.length > 0
          ? { accepted: false, detail: `validator reported ${list.length} problem(s): ${JSON.stringify(list)}` }
          : { accepted: true, detail: `validator reported no ${key}` };
      }
    }
    for (const key of ['error', 'message', 'reason', 'detail']) {
      if (typeof record[key] === 'string' && record[key].trim() !== '') {
        return { accepted: false, detail: `validator reported ${key}: ${record[key]}` };
      }
    }
  }
  return null;
}

// Drive the producer's exported validator in a plain node process (no test
// runner module interception), so the real exported function is exercised.
function validateThroughExport(attempt: Attempt, expectations: Record<string, unknown> = EXPECTATIONS): Decision | null {
  const attemptPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-portable-attempt-')), 'attempt.json');
  tempDirs.push(path.dirname(attemptPath));
  fs.writeFileSync(attemptPath, JSON.stringify(attempt, null, 2));
  const driver = `
    const { readFileSync } = await import('node:fs');
    const module = await import(${JSON.stringify(pathToFileURL(PRODUCER).href)});
    const names = Object.keys(module).filter((name) => typeof module[name] === 'function');
    const preferred = ['validatePortableAttempt', 'validateAttempt', 'validatePortableAttemptRecord', 'validateAttemptRecord', 'validate'];
    let fn = null;
    let used = null;
    for (const candidate of preferred) {
      if (typeof module[candidate] === 'function') { fn = module[candidate]; used = candidate; break; }
    }
    if (!fn) {
      const fallback = names.find((name) => /^validate/i.test(name));
      if (fallback) { fn = module[fallback]; used = fallback; }
    }
    if (!fn) { console.log(JSON.stringify({ kind: 'no-export', names })); process.exit(0); }
    const record = JSON.parse(readFileSync(${JSON.stringify(attemptPath)}, 'utf8'));
    let value;
    let threw = null;
    try {
      value = fn(record, ${JSON.stringify(expectations)});
      if (value && typeof value.then === 'function') value = await value;
    } catch (error) {
      threw = String((error && error.message) || error);
    }
    console.log(JSON.stringify({ kind: 'result', used, threw, value: value === undefined ? '__undefined__' : value }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  const line = (result.stdout ?? '').trim().split('\n').filter(Boolean).pop();
  if (!line) return null;
  let payload: any;
  try {
    payload = JSON.parse(line);
  } catch {
    return null;
  }
  if (payload.kind !== 'result') return null;
  return classify(payload.value, payload.threw ?? null);
}

// Drive the producer's command line validation mode.
function validateThroughCli(attempt: Attempt): Decision | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-portable-cli-'));
  tempDirs.push(dir);
  const attemptPath = path.join(dir, 'portable-attempt.json');
  fs.writeFileSync(attemptPath, JSON.stringify(attempt, null, 2));
  const result = spawnSync(process.execPath, [PRODUCER, '--validate', attemptPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error) return null;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.status === 0) return { accepted: true, detail: 'the producer accepted the attempt (exit 0)' };
  return { accepted: false, detail: `the producer rejected the attempt (exit ${String(result.status)}): ${output.trim()}` };
}

function validateAttempt(attempt: Attempt): Decision {
  requireTrue(
    fs.existsSync(PRODUCER),
    `the guest qualification producer ${path.relative(REPO_ROOT, PRODUCER)} does not exist`,
  );
  const decision = validateThroughExport(attempt) ?? validateThroughCli(attempt);
  requireTrue(
    decision !== null,
    'the producer exposes no decidable validation surface (expected an exported validate* function or a --validate <file> mode)',
  );
  return decision as Decision;
}

function expectRejected(attempt: Attempt, why: string): void {
  const decision = validateAttempt(attempt);
  requireTrue(!decision.accepted, `${why} must be rejected, but it was accepted (${decision.detail})`);
}

describe('portable guest qualification receipt', () => {
  it('accepts a fully formed, artifact-bound attempt record', () => {
    const decision = validateAttempt(baseAttempt());
    requireTrue(
      decision.accepted,
      `a complete attempt record must be accepted, but it was rejected (${decision.detail})`,
    );
  });

  it('rejects an attempt whose joined digest is missing', () => {
    expectRejected(
      attemptWith((attempt) => {
        delete attempt.joinedDigest;
        delete attempt.joinedSha256;
        delete attempt.digest;
      }),
      'an attempt without the joined archive digest',
    );
  });

  it('rejects an attempt whose installed path is missing', () => {
    expectRejected(
      attemptWith((attempt) => {
        delete attempt.installedPath;
        delete attempt.installPath;
      }),
      'an attempt without the installed path',
    );
  });

  it('rejects an attempt whose guest identity is absent (synthetic proof)', () => {
    expectRejected(
      attemptWith((attempt) => {
        delete attempt.guest;
        delete attempt.guestImage;
        delete attempt.environment;
      }),
      'an attempt without a guest identity',
    );
  });

  it('rejects an attempt whose self-reported platform is not win32', () => {
    expectRejected(
      attemptWith((attempt) => {
        attempt.guest = { image: GUEST_IMAGE, platform: 'linux' };
        attempt.environment = { image: GUEST_IMAGE, platform: 'linux' };
      }),
      'an attempt recorded on a non-Windows platform',
    );
  });

  it('rejects a stale attempt whose tested head is not the head under test', () => {
    expectRejected(
      attemptWith((attempt) => {
        attempt.head = STALE_HEAD;
        attempt.testedHead = STALE_HEAD;
        attempt.headSha = STALE_HEAD;
      }),
      'a stale attempt',
    );
  });

  it('rejects an attempt whose joined digest does not match the candidate digest', () => {
    expectRejected(
      attemptWith((attempt) => {
        attempt.joinedDigest = WRONG_DIGEST;
        attempt.joinedSha256 = WRONG_DIGEST;
        attempt.digest = WRONG_DIGEST;
      }),
      'an attempt whose joined digest does not match',
    );
  });

  // TF-1 (external-binding discrimination): the two rejections above can be
  // produced by a validator that only compares the record against ITSELF —
  // the mutations leave `candidate` (and therefore record-internal
  // consistency) intact. These cases bind the record to the ARTIFACT under
  // test: the record is fully self-consistent, so only a validator that
  // consults the external expected head/digest can reject it.
  it('rejects a self-consistent stale record whose every head field names the stale head', () => {
    const decision = validateThroughExport(
      attemptWith((attempt) => {
        attempt.head = STALE_HEAD;
        attempt.testedHead = STALE_HEAD;
        attempt.headSha = STALE_HEAD;
        if (attempt.candidate && typeof attempt.candidate === 'object') {
          (attempt.candidate as Record<string, unknown>).head = STALE_HEAD;
        }
      }),
    );
    requireTrue(decision !== null, 'the producer exposes no decidable validation surface');
    requireTrue(
      decision!.accepted === false,
      `a record whose every head field names a stale head must be rejected against the expected head, but it was accepted (${decision!.detail})`,
    );
  });

  it('rejects an otherwise-valid record when only the expected digest differs', () => {
    const decision = validateThroughExport(baseAttempt(), {
      ...EXPECTATIONS,
      expectedDigest: WRONG_DIGEST,
      digest: WRONG_DIGEST,
      expected: { digest: WRONG_DIGEST, head: HEAD },
    });
    requireTrue(decision !== null, 'the producer exposes no decidable validation surface');
    requireTrue(
      decision!.accepted === false,
      `an attempt record must be validated against the ARTIFACT digest, not merely against itself; varying only the expectations must reject (${decision!.detail})`,
    );
  });

  it('rejects an attempt whose per-step results are incomplete', () => {
    expectRejected(
      attemptWith((attempt) => {
        const steps = (attempt.steps as any[]).slice(0, 3);
        attempt.steps = steps;
        attempt.stepResults = steps;
        attempt.perStepResults = steps;
      }),
      'an attempt with fewer step results than the wizard plus four answers',
    );
  });

  it('rejects an attempt without a broken-copy control', () => {
    expectRejected(
      attemptWith((attempt) => {
        delete attempt.brokenCopy;
        delete attempt.brokenCopyControl;
      }),
      'an attempt without the broken-copy control',
    );
  });

  it('rejects a broken-copy control that records no startup rejection', () => {
    expectRejected(
      attemptWith((attempt) => {
        const control = { digest: BROKEN_DIGEST };
        attempt.brokenCopy = control;
        attempt.brokenCopyControl = control;
      }),
      'a broken-copy control without a recorded startup rejection',
    );
  });

  it('rejects a broken-copy control that is not separately digested', () => {
    expectRejected(
      attemptWith((attempt) => {
        const control = {
          digest: DIGEST,
          startupRejection: 'app exited during setup: Cannot find module fast-deep-equal',
        };
        attempt.brokenCopy = control;
        attempt.brokenCopyControl = control;
      }),
      'a broken-copy control that carries the candidate digest instead of its own',
    );
  });
});
