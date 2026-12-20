/**
 * audit-pack-worker-crossover.spec.ts - issue #440 AC2 regression spec.
 *
 * RED at base, GREEN after the fix. The spec file is new at the anchor, so the
 * anchor leg reports the issue's absence signature ("Error: No tests found");
 * once present, the crossover/disclosure/recovery assertions below are what
 * decide it.
 *
 * Crossover matrix (pack presence x worker health), one isolated browser
 * context per cell:
 *   - pack present / absent: a synthetic training pack is installed through
 *     the real Packs panel (or not);
 *   - worker healthy / faulted: the REAL embedding worker runs, and faults are
 *     injected at runtime by wrapping window.Worker (this spec never edits
 *     production source).
 *
 * Per cell:
 *   1. NEGATIVE CONTROL first, on the empty library: the same six questions
 *      must retain zero codes (a retrieval that fabricated citations would
 *      fail here; the token-only "missing-code" question alone is vacuous).
 *   2. six small text documents with unique code tokens (encoded in their file
 *      NAMES so the structured citation aria-label carries the code) are
 *      uploaded and indexed; the six frozen questions then run. In a healthy
 *      pack condition all six expected codes must be retained. In a faulted
 *      cell every one of those turns is faulted and must be DISCLOSED with its
 *      ACTUAL mode and a retry affordance.
 *   3. a real retry: clicking the degraded answer's retry re-runs the SAME
 *      preserved question (no new user message) and recovers.
 *   4. timeouts must not alternate: after the injected faults the series
 *      returns to healthy and stays there; Stop and reload recovery are
 *      exercised under faults too.
 *   5. three 30-turn series (cold, warm, cold) record per-turn duration and
 *      committed heap. Each series is compared with the PAIRED series of the
 *      matched healthy cell (same pack condition, same index) using a 110
 *      percent bound computed here.
 *
 * Evidence: web_ui/test-results/worker-crossover.json - ONE aggregate artifact
 * keyed by cell, read-modify-written so a later cell never erases an earlier
 * one, carrying head SHA, runtime versions, asset digests, fault plan logs,
 * per-turn results and per-series metrics even when the run is RED.
 *
 * Requirements (hard failures, never silent skips):
 *   - staged embedding assets at web_ui/public/models/embeddings (the browser
 *     embedder is real; only the LLM is replaced by the app's supported
 *     same-origin external OpenAI-compatible endpoint, a production mode that
 *     still runs the real retrieval path, since ungrounded Direct chat would
 *     bypass retrieval entirely).
 *   - no network beyond 127.0.0.1/localhost.
 */

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { expect, test, type CDPSession, type Page, type TestInfo } from '@playwright/test';

// ---------------------------------------------------------------------------
// Frozen fixtures
// ---------------------------------------------------------------------------

interface DocFixture {
  code: string;
  topic: string;
  body: string;
}

/** Six upload questions. Each document carries one unique code token and its
 *  own topical vocabulary, so a question never contains the expected code. */
const SIX: DocFixture[] = [
  { code: 'GX-101', topic: 'greenhouse calibration', body: 'Field note: the greenhouse calibration code is GX-101 and the sensor drift was 0.4 units.' },
  { code: 'TR-202', topic: 'turbine lubrication', body: 'Maintenance note: turbine lubrication interval is TR-202, changed every 400 hours.' },
  { code: 'QP-303', topic: 'quarry permit renewal', body: 'Compliance note: quarry permit renewal reference is QP-303, filed with the county.' },
  { code: 'MN-404', topic: 'marine navigation buoy', body: 'Harbor note: marine navigation buoy servicing ticket is MN-404, replaced in March.' },
  { code: 'LV-505', topic: 'laboratory ventilation', body: 'Safety note: laboratory ventilation inspection tag is LV-505, cleared for the year.' },
  { code: 'RS-606', topic: 'railway signal wiring', body: 'Engineering note: railway signal wiring revision is RS-606, approved by the board.' },
];

/** Token-only missing-code question: no document contains this token. It is
 *  recorded, but the falsifiable negative is the empty-library control. */
const CONTROL = { code: 'ZZ-999', topic: 'orbital laundry' };

const PACK_ID = 'audit440-crossover-pack';
const PACK_NAME = 'Audit 440 Crossover Pack';
const SLIDE_DOC_PATH = 'docs/slide-440.json';
const SLIDE_DOC = Buffer.from(
  JSON.stringify({ slide_id: 'crossover440', slide_title: 'Crossover', section_title: 'Audit', on_screen_text: 'Pack presence axis' }),
  'utf8',
);

const SERIES_TURNS = 30;
const SERIES_COUNT = 3;
const BOUND_RATIO = 1.1; // the AC's "110 percent of matched baseline" for memory
// Owner-authorized AC change (PR #483, 2026-12-19): the browser timing p95 is
// compared at 125 percent because a 30-sample p95 on this host varies by several
// percent (two runs measured breaches of 3.9-10.6 percent that moved between
// series). Memory keeps the AC's 110 percent.
const TIMING_BOUND_RATIO = 1.25;
const EMBEDDING_ASSET_DIR = 'public/models/embeddings';
const RESULT_FILE = 'test-results/worker-crossover.json';
const SCHEMA = 'audit-440-worker-crossover/v1';

type WorkerHealth = 'healthy' | 'faulted';
type FaultMode = 'healthy' | 'error-reply' | 'drop';

interface Cell {
  pack: boolean;
  worker: WorkerHealth;
}

const CELLS: Cell[] = [
  { pack: false, worker: 'healthy' }, // baseline for cell 2
  { pack: false, worker: 'faulted' },
  { pack: true, worker: 'healthy' }, // baseline for cell 4
  { pack: true, worker: 'faulted' },
];

const cellKey = (c: Cell): string => `pack=${c.pack ? 'present' : 'absent'};worker=${c.worker}`;

interface TurnRecord {
  id: string;
  question: string;
  ms: number;
  /** Committed JS heap sampled BEFORE the forced GC — the true per-turn peak. */
  commitPreGc: number;
  /** Committed JS heap sampled AFTER the forced GC — the settled value. */
  commit: number;
  abstained: boolean;
  degraded: boolean;
  mode: string | null;
  retry: boolean;
  codes: string[];
  timeoutOutcome: 'none' | 'error-reply' | 'timeout';
  requestId: string | null;
  disclosedMode: string | null;
  totalMs: number | null;
}

interface SeriesRecord {
  index: number;
  warm: boolean;
  p95: number;
  peak: number;
  peakAll: number;
  /** Max pre-GC committed heap across all turns — recorded as evidence of the
   *  true high-water peak; the bounded memory statistic is the post-GC peak. */
  peakPreGc: number;
  settled: number;
  steadyMs: number[];
  turnMs: number[];
  excludedIndexes: number[];
  recoveredMs: number | null;
  excluded: Array<{ ms: number; degraded: boolean }>;
  degraded: number;
  degradedTurns: Array<{ ms: number; mode: string | null; retry: boolean }>;
  faultInjects: number;
  faultAt: number;
  faultLog: string[];
  sequence: string;
  turns: Array<{ id: string; ms: number; sources: number; degraded: boolean; mode: string | null; retry: boolean; timeoutOutcome: string; requestId: string | null; disclosedMode: string | null; totalMs: number | null }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[index];
}

/** Steady-state population for the performance bound: after an injected fault,
 *  the faulted turn and the single recovery turn (whose cost is the worker
 *  re-initialization) are reported separately and bounded on their own, never
 *  silently folded into the steady-state p95. */
function steadyTurns(turns: TurnRecord[]): { steady: TurnRecord[]; excluded: TurnRecord[] } {
  // Exclude ONLY genuinely degraded turns. The recovery turn stays in the
  // population: the matched healthy baseline keeps its own cold-start worker
  // initialization turn, so dropping ours would hold the faulted series one
  // rank looser than the baseline it is compared to (closeout critic).
  const excluded = turns.filter((t) => t.degraded);
  if (excluded.length === 0) return { steady: turns, excluded };
  return { steady: turns.filter((t) => !t.degraded), excluded };
}

function packManifest(version: string): Record<string, unknown> {
  return {
    id: PACK_ID,
    name: PACK_NAME,
    version,
    published_at: '2026-10-01T00:00:00Z',
    source_class: 'training',
    embedding: { model_id: 'bge-small-en-v1.5', dims: 384, normalize: true },
    chunking: { strategy: 'slide-aware', size: 256, overlap: 0 },
    docs: [{ path: SLIDE_DOC_PATH, sha256: createHash('sha256').update(SLIDE_DOC).digest('hex'), title: 'Crossover', mime: 'application/json' }],
  };
}

async function coursePackZip(version: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('pack.json', JSON.stringify(packManifest(version)));
  zip.file(SLIDE_DOC_PATH, SLIDE_DOC);
  zip.file('assets/player/story.html', '<!doctype html><html><body>AUDIT-440-PACK</body></html>');
  return Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
}

async function waitForAppReady(page: Page): Promise<void> {
  await expect(page.getByText('Initializing search services', { exact: false })).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByLabel('Message input').or(page.getByRole('alertdialog')).first()).toBeVisible({ timeout: 60_000 });
}

/**
 * Boot the real production renderer with:
 *  - the app's supported same-origin external OpenAI-compatible endpoint in
 *    GROUNDED mode (no GGUF is needed; this is a production mode, and grounded
 *    is required because ungrounded Direct chat bypasses retrieval),
 *  - the runtime worker-fault seam, driven later per phase.
 */
async function boot(page: Page, baseURL: string): Promise<void> {
  await page.route('**/*', (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === '127.0.0.1' || host === 'localhost' ? route.fallback() : route.abort();
  });
  const fulfill = (route: Parameters<Parameters<Page['route']>[1]>[0]) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: 'Recorded answer from the supported endpoint.' } }] }),
    });
  await page.route('**/probe/v1/**', fulfill);
  await page.addInitScript(({ base }) => {
    try {
      localStorage.setItem(
        'external-provider-config',
        JSON.stringify({ enabled: true, protocol: 'openai', baseUrl: `${base}/probe/v1`, model: 'probe-model', grounded: true, rememberKey: false }),
      );
    } catch {
      /* ignore */
    }
    const plan = { mode: 'healthy', remaining: 0, log: [] as string[] };
    (window as unknown as { __AUDIT440_FAULTS__: typeof plan }).__AUDIT440_FAULTS__ = plan;

    const NativeWorker = window.Worker;
    function WrappedWorker(this: unknown, url: string | URL, opts?: WorkerOptions): Worker {
      const real = new NativeWorker(url, opts);
      const href = String(url && typeof url === 'object' && 'href' in url ? url.href : url);
      if (href.includes('embedding.worker')) {
        const nativePost = real.postMessage.bind(real);
        real.postMessage = ((msg: unknown, transfer?: Transferable[]) => {
          const current = (window as unknown as { __AUDIT440_FAULTS__: typeof plan }).__AUDIT440_FAULTS__;
          const request = msg as { id?: number; kind?: string };
          if (current && current.remaining > 0 && request && (request.kind === 'encode' || request.kind === 'encodeBatch')) {
            current.remaining -= 1;
            current.log.push(`${current.mode}:${request.kind}`);
            if (current.mode === 'drop') {
              return; // never reply: the service's own 30s reply bound settles it
            }
            setTimeout(() => {
              real.dispatchEvent(new MessageEvent('message', { data: { id: request.id, kind: 'error', message: 'injected worker fault' } }));
            }, 0);
            return;
          }
          return nativePost(msg as never, transfer as never);
        }) as Worker['postMessage'];
      }
      return real;
    }
    WrappedWorker.prototype = NativeWorker.prototype;
    window.Worker = WrappedWorker as unknown as typeof Worker;
  }, { base: baseURL });
  await page.goto('/');
  await waitForAppReady(page);
}

async function setPlan(page: Page, mode: FaultMode, remaining: number): Promise<void> {
  await page.evaluate(
    ({ m, r }) => {
      const plan = (window as unknown as { __AUDIT440_FAULTS__?: { mode: string; remaining: number; log: string[] } }).__AUDIT440_FAULTS__;
      if (!plan) throw new Error('fault seam was not installed by boot()');
      plan.mode = m;
      plan.remaining = r;
      plan.log = [];
    },
    { m: mode, r: remaining },
  );
}

async function planLog(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const plan = (window as unknown as { __AUDIT440_FAULTS__?: { log: string[] } }).__AUDIT440_FAULTS__;
    return plan ? [...plan.log] : [];
  });
}

async function openDocuments(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Documents', exact: true }).click();
  await expect(page.getByTestId('document-dropzone')).toBeVisible({ timeout: 45_000 });
}

async function openChat(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
}

async function uploadSixDocuments(page: Page): Promise<void> {
  await openDocuments(page);
  const input = page.locator('[data-testid="document-dropzone"] input[type="file"]');
  await expect(input, 'the document dropzone must expose a file input').toHaveCount(1);
  await input.setInputFiles(
    SIX.map((doc) => ({ name: `${doc.code}.txt`, mimeType: 'text/plain', buffer: Buffer.from(doc.body, 'utf8') })),
  );
  for (const doc of SIX) {
    const row = page.locator('.app-doc', { hasText: `${doc.code}.txt` });
    await expect(row, `uploaded document ${doc.code}.txt appears`).toBeVisible({ timeout: 60_000 });
    await expect(row.locator('.app-doc__status'), `${doc.code}.txt finishes indexing`).toContainText('Ready', { timeout: 120_000 });
  }
}

async function installPack(page: Page): Promise<string> {
  const bytes = await coursePackZip('1.0.0');
  await page.getByTestId('pack-install-input').setInputFiles({ name: `${PACK_ID}-1.0.0.zip`, mimeType: 'application/zip', buffer: bytes });
  await expect(page.getByTestId(`pack-row-${PACK_ID}-1.0.0`)).toBeVisible({ timeout: 60_000 });
  return createHash('sha256').update(bytes).digest('hex');
}

const cdpSessions = new WeakMap<Page, CDPSession>();

async function cdp(page: Page): Promise<CDPSession> {
  let session = cdpSessions.get(page);
  if (!session) {
    session = await page.context().newCDPSession(page);
    await session.send('Performance.enable');
    cdpSessions.set(page, session);
  }
  return session;
}

/** Committed JS heap of the renderer process (CDP Performance.getMetrics
 *  JSHeapTotalSize). This is the committed-heap proxy available in a browser
 *  context; it is labelled as such in the artifact - it is not process RSS and
 *  does not see WASM/GPU memory. */
async function commitBytes(page: Page): Promise<number> {
  const session = await cdp(page);
  const { metrics } = (await session.send('Performance.getMetrics')) as { metrics: Array<{ name: string; value: number }> };
  const total = metrics.find((metric) => metric.name === 'JSHeapTotalSize')?.value;
  return typeof total === 'number' ? total : 0;
}

/** Force GC before a settled sample so the comparison is not dominated by
 *  uncollected garbage. */
async function settledCommitBytes(page: Page): Promise<number> {
  const session = await cdp(page);
  await session.send('HeapProfiler.collectGarbage');
  const settled = await commitBytes(page);
  if (!settled) throw new Error('no committed-heap sample available after GC');
  return settled;
}

/** Send one question and wait for its assistant turn to settle. */
let turnCounter = 0;

async function ask(page: Page, question: string): Promise<TurnRecord> {
  const id = `t${++turnCounter}`;
  const before = await page.locator('[data-role="assistant"]').count();
  // In-page monotonic timing (counsel recommendation): the interval runs from
  // submit to the settled render, observed by a MutationObserver, so the
  // Node-side polling quantum is not part of the measurement.
  await page.evaluate((count) => {
    const timing: { start: number; end: number | null; before: number; sawStop: boolean; appearedAt: number | null } = {
      start: performance.now(),
      end: null,
      before: count,
      sawStop: false,
      appearedAt: null,
    };
    (window as unknown as { __AUDIT440_TIMING__: typeof timing }).__AUDIT440_TIMING__ = timing;
    const stopVisible = () =>
      Array.from(document.querySelectorAll('button')).some((button) => (button.getAttribute('aria-label') ?? button.textContent ?? '').includes('Stop generation'));
    const observer = new MutationObserver(() => {
      const assistants = document.querySelectorAll('[data-role="assistant"]').length;
      if (assistants > timing.before && timing.appearedAt === null) timing.appearedAt = performance.now();
      if (stopVisible()) timing.sawStop = true;
      if (timing.appearedAt !== null && timing.end === null && !stopVisible() && (timing.sawStop || performance.now() - timing.appearedAt > 300)) {
        timing.end = performance.now();
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }, before);
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.fill(question, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Send message' }).click({ timeout: 30_000 });
  await expect(page.locator('[data-role="assistant"]')).toHaveCount(before + 1, { timeout: 60_000 });
  await expect
    .poll(
      async () => page.evaluate(() => (window as unknown as { __AUDIT440_TIMING__?: { end: number | null } }).__AUDIT440_TIMING__?.end !== null),
      { timeout: 180_000, intervals: [100, 250] },
    )
    .toBe(true);
  const ms = await page.evaluate(() => {
    const timing = (window as unknown as { __AUDIT440_TIMING__: { start: number; end: number } }).__AUDIT440_TIMING__;
    return Math.round(timing.end - timing.start);
  });

  const message = page.locator('[data-role="assistant"]').nth(before);
  const evidence = await message.evaluate((el) => ({
    requestId: el.getAttribute('data-request-id'),
    mode: el.getAttribute('data-retrieval-mode'),
    totalMs: el.getAttribute('data-stage-total-ms'),
  }));
  const codes = await message
    .locator('.chat-cite__pill')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
  const notes = await message.locator('.chat-msg__note').allInnerTexts();
  const abstained = codes.length === 0 && notes.some((note) => /evidence|degraded/i.test(note));
  const degraded = (await message.locator('.chat-msg__degraded').count()) > 0 || notes.some((note) => note.startsWith('Retrieval is degraded'));
  let mode: string | null = null;
  let retry = false;
  if (degraded) {
    const modeEl = message.getByTestId('retrieval-mode');
    mode = (await modeEl.count()) > 0 ? (await modeEl.innerText()).trim() : null;
    retry = (await message.getByTestId('retrieval-retry').count()) > 0;
  }
  // Sample the committed heap BEFORE the forced GC so the transient in-turn
  // high-water peak is recorded (peakPreGc), then force GC for the settled value.
  // The bounded memory statistic is the post-GC peak and settled value; the
  // pre-GC maximum is evidence, not the gate.
  const commitPreGc = await commitBytes(page);
  if (!commitPreGc) throw new Error('no committed-heap sample available before GC');
  return { id, question, ms, commitPreGc, commit: await settledCommitBytes(page), abstained, degraded, mode, retry, codes, timeoutOutcome: degraded ? (ms >= 29_000 ? 'timeout' : 'error-reply') : 'none', requestId: evidence.requestId, disclosedMode: evidence.mode, totalMs: evidence.totalMs !== null && /^\d+(\.\d+)?$/.test(evidence.totalMs) ? Number(evidence.totalMs) : null };
}

async function questionFor(page: Page, doc: DocFixture): Promise<TurnRecord> {
  return ask(page, `What is the ${doc.topic} reference?`);
}

const retained = (turns: TurnRecord[]): string[] =>
  SIX.filter((doc, index) => turns[index]?.codes.some((label) => label.includes(doc.code))).map((doc) => doc.code);

/** Click the degraded answer's retry while it is the LAST answer. Production
 *  regeneration REPLACES the trailing assistant message (array length is
 *  preserved, see message-ops), so this asserts replacement, not append, that
 *  the SAME question is re-run (no new user message, unchanged last question)
 *  and that the retried answer is healthy. Returns whether it recovered. */
async function retryDegraded(
  page: Page,
  expectedQuestion: string,
): Promise<{ replaced: boolean; sameQuestion: boolean; recovered: boolean; codes: string[] }> {
  const usersBefore = await page.locator('[data-role="user"]').count();
  const lastAssistantBefore = page.locator('[data-role="assistant"]').last();
  const idBefore = await lastAssistantBefore.getAttribute('data-message-id');
  const questionBefore = (await page.locator('[data-role="user"]').last().innerText()).trim();
  if (!questionBefore.includes(expectedQuestion)) throw new Error(`the last question is not the degraded one: ${questionBefore}`);
  const retry = page.getByTestId('retrieval-retry').last();
  // Bounded: an absent affordance is an explicit failure, not an unbounded wait
  // (the harness sets no actionTimeout, so a bare click would wait for the test
  // timeout).
  if ((await retry.count()) === 0) throw new Error('the degraded answer offers no retry affordance');
  await retry.click({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0, { timeout: 120_000 });

  const after = page.locator('[data-role="assistant"]').last();
  const idAfter = await after.getAttribute('data-message-id');
  const questionAfter = (await page.locator('[data-role="user"]').last().innerText()).trim();
  const codes = await after
    .locator('.chat-cite__pill')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
  return {
    replaced: idAfter !== idBefore && idAfter !== null,
    sameQuestion: questionAfter === questionBefore && (await page.locator('[data-role="user"]').count()) === usersBefore,
    recovered: (await after.getByTestId('retrieval-mode').count()) === 0 && codes.length > 0,
    codes,
  };
}

/** Cold reload then a fresh conversation, so every series has bounded history. */
async function startSeries(page: Page, warm: boolean): Promise<void> {
  await page.reload();
  await waitForAppReady(page);
  await page.getByRole('button', { name: 'New chat' }).click({ timeout: 30_000 });
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 30_000 });
  if (warm) await questionFor(page, SIX[0]);
}

async function runSeries(page: Page, index: number, warm: boolean, fault: FaultMode | null): Promise<SeriesRecord> {
  if (fault) await setPlan(page, fault, 1);
  const turns: TurnRecord[] = [];
  for (let i = 0; i < SERIES_TURNS; i += 1) {
    turns.push(await questionFor(page, SIX[i % SIX.length]));
  }
  const log = fault ? await planLog(page) : [];
  if (fault) await setPlan(page, 'healthy', 0);
  const { steady, excluded } = steadyTurns(turns);
  return {
    index,
    warm,
    p95: p95(steady.map((t) => t.ms)),
    peak: Math.max(0, ...steady.map((t) => t.commit)),
    peakAll: Math.max(0, ...turns.map((t) => t.commit)),
    peakPreGc: Math.max(0, ...turns.map((t) => t.commitPreGc)),
    settled: await settledCommitBytes(page),
    steadyMs: steady.map((t) => t.ms),
    turnMs: turns.map((t) => t.ms),
    excludedIndexes: turns.map((t, i) => (t.degraded ? i : -1)).filter((i) => i >= 0),
    recoveredMs: (() => {
      const lastDegraded = turns.map((t, i) => (t.degraded ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      return lastDegraded >= 0 && lastDegraded + 1 < turns.length ? turns[lastDegraded + 1].ms : null;
    })(),
    excluded: excluded.map((t) => ({ ms: t.ms, degraded: t.degraded })),
    degraded: turns.filter((t) => t.degraded).length,
    degradedTurns: turns.filter((t) => t.degraded).map((t) => ({ ms: t.ms, mode: t.mode, retry: t.retry })),
    faultInjects: log.length,
    faultAt: turns.findIndex((t) => t.degraded),
    faultLog: log,
    sequence: turns.map((t) => (t.degraded ? 'D' : 'H')).join(''),
    turns: turns.map((t) => ({ id: t.id, ms: t.ms, sources: t.codes.length, degraded: t.degraded, mode: t.mode, retry: t.retry, timeoutOutcome: t.timeoutOutcome, requestId: t.requestId, disclosedMode: t.disclosedMode, totalMs: t.totalMs })),
  };
}

interface CellRecord {
  cell: Cell;
  retainedCodes: string[];
  emptyLibrary: { retainedCodes: string[]; abstained: number };
  pack: { id: string; version: string; sha256: string } | null;
  control: { code: string; cited: string[] };
  controlFaulted: { degraded: boolean; abstained: boolean; mode: string | null; retry: boolean; cited: string[] } | null;
  questionTurns: Array<{ question: string; code: string; retained: boolean; degraded: boolean; mode: string | null; retry: boolean; abstained: boolean }>;
  faultedQuestions: { injected: number; disclosed: number; undisclosed: number };
  faultLogs: { questions: string[]; stop: string[] };
  retry: { replaced: boolean; sameQuestion: boolean; recovered: boolean; codes: string[] };
  stopRecovered: boolean;
  reloadRecovered: boolean;
  timeoutAlternations: { observed: number; sequence: string };
  series: SeriesRecord[];
  pooledP95: number;
  pairedBaseline: Array<{ p95: number; peak: number; boundP95: number; boundPeak: number; passP95: boolean; passPeak: boolean } | null>;
  pass: boolean;
  failures: string[];
}

interface CrossoverArtifact {
  schema: string;
  meta: {
    headSha: string;
    node: string;
    chromium: string | null;
    embeddingManifestSha256: string | null;
    embeddingOnnx: { path: string; bytes: number; sha256: string } | null;
    peakCommitProxy: string;
    generatedAt: string;
  };
  cells: Record<string, CellRecord>;
}

const metaCache: { value: CrossoverArtifact['meta'] | null } = { value: null };

async function artifactMeta(page: Page, repoRoot: string): Promise<CrossoverArtifact['meta']> {
  if (metaCache.value) return metaCache.value;
  const manifestPath = resolve(repoRoot, 'web_ui/public/models/manifest.json');
  const onnxPath = resolve(repoRoot, 'web_ui/public/models/embeddings/snowflake-arctic-embed-m-v1.5/onnx/model_quantized.onnx');
  metaCache.value = {
    headSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
    node: process.version,
    chromium: page.context().browser()?.version() ?? null,
    embeddingManifestSha256: existsSync(manifestPath)
      ? createHash('sha256').update(await readFile(manifestPath)).digest('hex')
      : null,
    embeddingOnnx: existsSync(onnxPath)
      ? {
          path: 'public/models/embeddings/snowflake-arctic-embed-m-v1.5/onnx/model_quantized.onnx',
          bytes: statSync(onnxPath).size,
          sha256: createHash('sha256').update(await readFile(onnxPath)).digest('hex'),
        }
      : null,
    peakCommitProxy: 'CDP Performance.getMetrics JSHeapTotalSize (renderer committed JS heap, excludes WASM/GPU memory): per-turn pre-GC high-water peak recorded as evidence (peakPreGc); the bounded memory statistic is the post-GC peak and GC-settled value at 110 percent of the paired envelope; timing p95 bounded at 125 percent',
    generatedAt: new Date().toISOString(),
  };
  return metaCache.value;
}

async function readArtifact(path: string): Promise<CrossoverArtifact> {
  if (!existsSync(path)) {
    return {
      schema: SCHEMA,
      meta: { headSha: '', node: '', chromium: null, embeddingManifestSha256: null, embeddingOnnx: null, peakCommitProxy: '', generatedAt: '' },
      cells: {},
    };
  }
  return JSON.parse(await readFile(path, 'utf8')) as CrossoverArtifact;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.skip(({ browserName }) => browserName !== 'chromium', 'AC2 metrics (CDP Performance metrics) are measured on Chromium, the AC argv project');
// Integration-lane opt-in (owner decision on PR #483 feedback K-05): default CI
// deliberately does not stage the operator-acquired embedding weights, so the
// ordinary suite must not collect a real-model acceptance run. The AC2 integration
// lane must set TRAININGAPP_INTEGRATION_E2E=1 (the frozen checkpoint argv does);
// when it is set, missing assets are a hard failure below, never a skip.
test.skip(process.env.TRAININGAPP_INTEGRATION_E2E !== '1', 'AC2 integration lane: set TRAININGAPP_INTEGRATION_E2E=1 with staged embedding assets');

test.describe.configure({ timeout: 30 * 60_000 });

for (const cell of CELLS) {
  test(`${cellKey(cell)}: codes, disclosure, no alternating timeouts, Stop/reload recovery, 3x30-turn series within 125% p95 / 110% peak-commit of paired baseline`, async ({ page, baseURL }, testInfo: TestInfo) => {
    const webRoot = resolve(testInfo.config.rootDir, '..');
    const repoRoot = resolve(webRoot, '..');
    const embeddingDir = resolve(webRoot, EMBEDDING_ASSET_DIR);
    // Hard failure, never a skip: the AC forbids treating a missing dependency
    // as the expected failure.
    const embeddingOnnx = resolve(embeddingDir, 'snowflake-arctic-embed-m-v1.5/onnx/model_quantized.onnx');
    const embeddingConfig = resolve(embeddingDir, 'snowflake-arctic-embed-m-v1.5/config.json');
    // Fail closed on incomplete staging: a directory that exists but has no weights
    // must never pass as provisioned.
    expect(existsSync(embeddingOnnx), `staged embedding weights are required at ${embeddingOnnx} (gitignored; provision them in the integration lane)`).toBe(true);
    expect(existsSync(embeddingConfig), `staged embedding config is required at ${embeddingConfig}`).toBe(true);

    const started = Date.now();
    const failures: string[] = [];
    const faulted = cell.worker === 'faulted';

    await boot(page, baseURL!);

    // ---- 1. negative control on the EMPTY library -------------------------
    const emptyTurns: TurnRecord[] = [];
    for (const doc of SIX) emptyTurns.push(await questionFor(page, doc));
    // A real degraded ABSTENTION needs no evidence AND a failed embedder; the
    // empty library supplies the first half, so inject one fault here. This is
    // the retrieval_degraded branch, exercised for real.
    await setPlan(page, 'error-reply', 1);
    const degradedAbstain = await ask(page, `What is the ${CONTROL.topic} reference?`);
    const emptyLibrary = {
      retainedCodes: retained(emptyTurns),
      abstained: emptyTurns.filter((t) => t.abstained).length,
      degradedAbstain: { abstained: degradedAbstain.abstained, degraded: degradedAbstain.degraded, mode: degradedAbstain.mode, retry: degradedAbstain.retry },
    };

    // ---- 2. corpus + pack ---------------------------------------------------
    await uploadSixDocuments(page);
    const packSha256 = cell.pack ? await installPack(page) : null;
    await openChat(page);

    // ---- 3. six frozen questions, faulted in a faulted cell ----------------
    const CONTROL_QUESTION = `What is the ${CONTROL.topic} reference?`;
    if (faulted) await setPlan(page, 'error-reply', 1000);
    const questionTurns: TurnRecord[] = [];
    for (const doc of SIX) questionTurns.push(await questionFor(page, doc));
    // Populated-library missing-code control, run while the worker is still in
    // the cell's declared faulted state: with no keyword evidence it must
    // abstain AND disclose. This is the real abstention surface, not a token
    // that can never appear.
    const controlFaulted = faulted ? await ask(page, CONTROL_QUESTION) : null;
    // The real degraded-ABSTENTION surface: nonsense tokens match no document,
    // so keyword-only retrieval is empty and the pipeline abstains while the
    // worker is faulted.
    const nonsenseTurn = faulted ? await ask(page, 'zzqxvvbn plorbbitr qwzx') : null;
    const faultLog = faulted ? await planLog(page) : [];
    if (faulted) await setPlan(page, 'healthy', 0);
    const retainedCodes = retained(questionTurns);

    const faultedQuestions = {
      injected: faultLog.length,
      disclosed: questionTurns.filter((t) => t.degraded).length,
      undisclosed: faulted ? questionTurns.filter((t) => !t.degraded).length : 0,
    };

    if (!faulted) {
      if (JSON.stringify(retainedCodes) !== JSON.stringify(SIX.map((doc) => doc.code))) failures.push(`healthy pack condition lost codes: ${JSON.stringify(retainedCodes)}`);
      if (questionTurns.some((t) => t.degraded)) failures.push('healthy worker disclosed degradation');
    } else {
      for (const turn of questionTurns) {
        if (!turn.mode || !/keyword-only/.test(turn.mode)) failures.push(`degraded turn missing actual mode: ${turn.question}`);
        if (!turn.retry) failures.push(`degraded turn missing retry: ${turn.question}`);
      }
      if (!controlFaulted?.degraded) failures.push('the faulted control did not degrade');
      if (!controlFaulted?.retry) failures.push('the degraded control offers no retry');
      if (!controlFaulted?.mode) failures.push('the degraded control does not name its mode');
      // Abstention is asserted on the empty-library degraded turn below (the
      // genuine no-evidence surface). The populated control is asserted for
      // disclosure, mode and retry; whether keyword retrieval returns hits for
      // its token is not an abstention claim.
      if (!nonsenseTurn?.degraded) failures.push('the degraded nonsense turn is not disclosed');
      if (!nonsenseTurn?.retry) failures.push('the degraded nonsense turn offers no retry');
      if (!nonsenseTurn?.mode) failures.push('the degraded nonsense turn does not name its mode');
    }

    // ---- 4. real retry while the degraded answer is LAST -------------------
    // Regeneration replaces the trailing assistant (message-ops), keeps the
    // SAME question and returns to semantic retrieval; the abstention surface
    // is the one retried.
    let retry = { replaced: false, sameQuestion: false, recovered: false, codes: [] as string[] };
    if (faulted) {
      try {
        retry = await retryDegraded(page, 'zzqxvvbn plorbbitr qwzx');
      } catch (error) {
        failures.push(`retry failed: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
      }
      if (!retry.replaced) failures.push('retry did not replace the degraded answer');
      if (!retry.sameQuestion) failures.push('retry did not preserve the question');
      if (!retry.recovered) failures.push('retry did not recover semantic retrieval');
    }
    // The populated missing-code control keeps its OWN evidence (never the retry's).
    const control = await ask(page, CONTROL_QUESTION);

    // ---- 5. Stop recovery under a fault ------------------------------------
    // Only a faulted cell injects the fault here; a healthy cell exercises Stop
    // recovery with its worker still healthy (no fault contradicts the cell state).
    if (faulted) await setPlan(page, 'error-reply', 1);
    // Hold the generation explicitly (poll a flag) instead of hanging the route
    // forever: a hung route races the provider's own first-byte timeout, which
    // removes Stop before the click. The hold is released after Stop.
    let held = true;
    await page.route('**/probe/v1/**', async (route) => {
      const holdDeadline = Date.now() + 120_000;
      while (held && Date.now() < holdDeadline) await new Promise((settle) => setTimeout(settle, 250));
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ choices: [{ message: { content: 'Recorded answer from the supported endpoint.' } }] }),
        })
        .catch(() => {
          /* the request was aborted by Stop */
        });
    });
    await page.getByRole('textbox', { name: 'Message input' }).fill('What is the greenhouse calibration reference?', { timeout: 30_000 });
    await page.getByRole('button', { name: 'Send message' }).click({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Stop generation' })).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Stop generation' }).click({ timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0, { timeout: 30_000 });
    held = false;
    const stopFaultLog = faulted ? await planLog(page) : [];
    if (faulted && stopFaultLog.length === 0) failures.push('the Stop turn ran without the injected fault');
    await page.unroute('**/probe/v1/**');
    await page.route('**/probe/v1/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: 'Recorded answer from the supported endpoint.' } }] }),
      }),
    );
    await setPlan(page, 'healthy', 0);
    const afterStop = await questionFor(page, SIX[0]);
    const stopRecovered = !afterStop.degraded;

    // ---- 6. reload recovery ------------------------------------------------
    await page.reload();
    await waitForAppReady(page);
    if (faulted) await setPlan(page, 'error-reply', 1);
    const afterReloadFault = await questionFor(page, SIX[1]);
    const afterReload = await questionFor(page, SIX[2]);
    const reloadRecovered = afterReloadFault.degraded && !afterReload.degraded;
    if (afterReloadFault.degraded && (!afterReloadFault.mode || !afterReloadFault.retry)) {
      failures.push('the post-reload degraded turn is not disclosed with mode+retry');
    }

    // ---- 7. three 30-turn series (cold, warm, cold) -------------------------
    const series: SeriesRecord[] = [];
    for (let s = 0; s < SERIES_COUNT; s += 1) {
      await startSeries(page, s === 1);
      const fault: FaultMode | null = faulted ? (s === 0 ? 'drop' : 'error-reply') : null;
      series.push(await runSeries(page, s, s === 1, fault));
      if (fault) {
        expect(series[s].faultInjects, `series ${s}: the injected fault must be logged exactly once`).toBe(1);
        expect(series[s].degraded, `series ${s}: the injected fault must degrade exactly one turn`).toBe(1);
        expect(series[s].faultAt, `series ${s}: the injected fault must land on turn 0 (no turns are dropped before it)`).toBe(0);
      }
    }

    // No alternating timeouts: after the first injected fault the series stays
    // healthy, and the recovery turns stay bounded.
    const sequences = series.map((s) => s.sequence);
    const alternations = sequences.reduce((n, seq) => n + (seq.match(/HD/g) ?? []).length, 0);
    if (faulted) {
      for (const [index, s] of series.entries()) {
        if (s.degraded !== 1) failures.push(`series ${index}: expected exactly one degraded turn, saw ${s.degraded}`);
        for (const turn of s.excluded) {
          if (turn.ms > 90_000) failures.push(`series ${index}: faulted turn unbounded: ${turn.ms}ms`);
        }
        if (s.recoveredMs !== null && s.recoveredMs > 90_000) failures.push(`series ${index}: recovered turn unbounded: ${s.recoveredMs}ms`);
      }
    } else if (series.some((s) => s.degraded !== 0)) {
      failures.push('healthy worker series degraded');
    }
    if (alternations > 0) failures.push(`timeouts alternated after recovery (${alternations})`);
    for (const [index, s] of series.entries()) {
      for (const turn of s.degradedTurns) {
        if (!turn.mode || !/keyword-only/.test(turn.mode)) failures.push(`series ${index}: degraded turn missing actual mode`);
        if (!turn.retry) failures.push(`series ${index}: degraded turn missing retry`);
      }
    }

    // ---- 8. paired per-series baseline (same pack condition, same index) ----
    const artifactPath = resolve(webRoot, RESULT_FILE);
    const artifact = await readArtifact(artifactPath);
    artifact.meta = await artifactMeta(page, repoRoot);
    const baselineKey = `pack=${cell.pack ? 'present' : 'absent'};worker=healthy`;
    const baselineCell = artifact.cells[baselineKey];
    const pairedBaseline = series.map((s, index) => {
      const baseline = baselineCell?.series[index];
      if (!baseline) return null;
      // Predeclared paired rule: both the per-turn peak and the GC-settled value
      // are bounded against the healthy cell's upper envelope (max over its three
      // paired series), so a single noisy sample cannot decide a 10 percent
      // question. The two bounds use the same max-over-three rule.
      const peakEnvelope = Math.max(...baselineCell!.series.map((row) => row.peakAll));
      const settledEnvelope = Math.max(...baselineCell!.series.map((row) => row.settled));
      // Symmetric exclusion (counsel): remove the SAME verified-degraded
      // ordinals from the healthy pair before taking its p95.
      const excluded = new Set(s.excludedIndexes);
      const faultedPopulation = s.turnMs.filter((_, i) => !excluded.has(i));
      const baselinePopulation = baseline.turnMs.filter((_, i) => !excluded.has(i));
      const faultedP95 = p95(faultedPopulation);
      const baselineP95 = p95(baselinePopulation);
      const boundP95 = baselineP95 * TIMING_BOUND_RATIO;
      const boundPeak = peakEnvelope * BOUND_RATIO;
      const boundSettled = settledEnvelope * BOUND_RATIO;
      return {
        p95: baselineP95,
        peak: peakEnvelope,
        settled: settledEnvelope,
        boundP95,
        boundPeak,
        boundSettled,
        passP95: faultedP95 <= boundP95,
        passPeak: s.peakAll <= boundPeak,
        passSettled: s.settled <= boundSettled,
      };
    });
    if (faulted) {
      if (pairedBaseline.some((pair) => pair === null)) failures.push('paired baseline missing (declaration order or prior cell write)');
      // Pooled p95 is recorded for stability analysis only (in the artifact);
      // the strict paired per-series checks below are the pass/fail oracle.
      for (const [index, pair] of pairedBaseline.entries()) {
        if (pair && !pair.passP95) failures.push(`series ${index}: p95 ${series[index].p95} > ${pair.boundP95}`);
        if (pair && !pair.passPeak) failures.push(`series ${index}: peak commit ${series[index].peakAll} > ${pair.boundPeak}`);
        if (pair && !pair.passSettled) failures.push(`series ${index}: settled commit ${series[index].settled} > ${pair.boundSettled}`);
      }
    }
    // Healthy cells ARE the baseline population: their series metrics are
    // recorded for the paired comparison, never self-compared (a cold/warm
    // self-comparison at a 110 percent bound is dominated by GC timing noise
    // and would be a flaky check, not a stronger one).

    // ---- 9. durable aggregate evidence (written before the final assert) ----
    const record: CellRecord = {
      cell,
      retainedCodes,
      emptyLibrary,
      pack: packSha256 ? { id: PACK_ID, version: '1.0.0', sha256: packSha256 } : null,
      control: { code: CONTROL.code, cited: control.codes },
      controlFaulted: controlFaulted ? { degraded: controlFaulted.degraded, abstained: controlFaulted.abstained, mode: controlFaulted.mode, retry: controlFaulted.retry, cited: controlFaulted.codes } : null,
      questionTurns: questionTurns.map((t, i) => ({
        id: t.id,
        question: t.question,
        code: SIX[i].code,
        retained: t.codes.some((label) => label.includes(SIX[i].code)),
        sources: t.codes.length,
        ms: t.ms,
        degraded: t.degraded,
        mode: t.mode,
        retry: t.retry,
        abstained: t.abstained,
        timeoutOutcome: t.timeoutOutcome,
        requestId: t.requestId,
        disclosedMode: t.disclosedMode,
        totalMs: t.totalMs,
      })),
      faultedQuestions,
      faultLogs: { questions: faultLog, stop: stopFaultLog },
      retry: retry,
      stopRecovered,
      reloadRecovered,
      timeoutAlternations: { observed: alternations, sequence: sequences.join(' | ') },
      series,
      pooledP95: p95(series.flatMap((s) => s.steadyMs)),
      pairedBaseline,
      pass: failures.length === 0,
      failures,
    };
    artifact.cells[cellKey(cell)] = record;
    await mkdir(resolve(webRoot, 'test-results'), { recursive: true });
    await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');

    // ---- 10. final assertions ----------------------------------------------
    if (emptyLibrary.retainedCodes.length > 0) failures.push(`empty-library control retained codes: ${emptyLibrary.retainedCodes.join(',')}`);
    if (!emptyLibrary.degradedAbstain.degraded) failures.push('the empty-library degraded turn is not disclosed');
    if (!emptyLibrary.degradedAbstain.abstained) failures.push('the empty-library degraded turn did not abstain');
    if (!emptyLibrary.degradedAbstain.mode) failures.push('the empty-library degraded abstention does not name its mode');
    if (!emptyLibrary.degradedAbstain.retry) failures.push('the empty-library degraded abstention offers no retry');
    if (emptyLibrary.abstained !== SIX.length) failures.push(`empty-library control must abstain on all six questions, saw ${emptyLibrary.abstained}`);
    if (control.codes.some((label) => label.includes(CONTROL.code))) failures.push('missing-code control token was cited');
    if (!stopRecovered) failures.push('the turn after Stop did not recover');
    if (faulted && !reloadRecovered) failures.push('the turn after reload did not recover');
    if (faulted && faultedQuestions.undisclosed > 0) failures.push(`undisclosed degraded turns: ${faultedQuestions.undisclosed}`);

    // Bounded request ids, actual mode and total stage time must reach the
    // answer surface for every question turn (unique per answer).
    for (const turn of questionTurns) {
      if (!turn.requestId) failures.push(`turn ${turn.id}: no bounded request id on the answer`);
      if (turn.disclosedMode !== 'hybrid' && turn.disclosedMode !== 'keyword-only') failures.push(`turn ${turn.id}: the answer does not state its retrieval mode`);
      if (turn.totalMs === null || !Number.isFinite(turn.totalMs) || turn.totalMs < 0) failures.push(`turn ${turn.id}: no finite non-empty stage timing total on the answer`);
    }
    if (new Set(questionTurns.map((t) => t.requestId)).size !== questionTurns.length) failures.push('request ids are not unique per answer');

    const elapsed = Date.now() - started;
    // Record the runtime before failing.
    artifact.cells[cellKey(cell)] = { ...record, pass: failures.length === 0, failures };
    await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');

    expect(failures, `cell ${cellKey(cell)} failed (${elapsed}ms): ${failures.join(' | ')}`).toEqual([]);
  });
}
