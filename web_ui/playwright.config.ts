import { defineConfig, devices } from '@playwright/test';

// This acceptance test loads the full bundled Fast model and is a separate,
// explicitly opted-in Windows gate. Ordinary weights-less browser CI must not
// report it as a pass or silently skip it.
const realModelAudit = process.env.TRAININGAPP_REAL_MODEL_E2E === '1';

/**
 * web_ui browser-mode e2e harness (issue #76; browser packs per ADR-0012).
 *
 * Modeled on desktop/playwright.config.ts (issue #67, B9), but this harness
 * exercises the PLAIN-BROWSER surface: Playwright's chromium and firefox projects against
 * `vite preview` of the production renderer build (dist/), with no Electron
 * shell and no window.desktopApi. `npm run test:e2e` builds the renderer
 * first, then runs e2e/packs-browser.spec.ts (browser Knowledge Pack install
 * and course playback on the player origin) through this config. The app
 * runs on 127.0.0.1, so the course player origin is the localhost alias of
 * the same preview server.
 *
 * Port 4174 is pinned with --strictPort (desktop's Electron harness owns
 * 4173) so a stale server on either port can never satisfy the readiness
 * probe. One worker, no retries, no parallelism: the tests assert IndexedDB
 * storage invariants that are cleanest to observe serially, and each test
 * gets an isolated browser context (and therefore an isolated
 * per-context IndexedDB origin).
 */
export default defineConfig({
  testDir: './e2e',
  ...(realModelAudit ? { testMatch: '**/audit-turn-export-restart.spec.ts' } : {}),
  // Lumen visual specs live under e2e/visual and run only through
  // playwright.visual.config.ts. CI runs the a11y subset there (axe, tooltip-overflow,
  // doc-row-reflow, doc-list-scroll: npm run test:visual:a11y:ci); the screenshot spec is a manual Windows gate
  // (e2e/visual/README.md). Never run them in this default harness.
  testIgnore: realModelAudit
    ? ['**/visual/**']
    : ['**/visual/**', '**/audit-turn-export-restart.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4174',
    // The real-model acceptance can stream a 700+ MB GGUF. Tracing that asset
    // would create huge failure artifacts and read no useful UI evidence.
    trace: realModelAudit ? 'off' : 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    // Firefox is a supported, CI-verified browser (PRR-151-030): the required
    // `web-ui e2e` job runs this same spec set under both projects. Safari/WebKit is
    // NOT supported and has no project. The Lumen visual/axe specs stay Chromium-only
    // (playwright.visual.config.ts): pixel baselines are engine-specific.
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
  ],
  webServer: (() => {
    // Issue #34 item 7 (check C2, plan R2): PW_WEB_SERVER selects the serving
    // surface. Default (absent / 'preview'): vite preview of dist — the
    // config's historical behavior, byte-identical when the env is unset.
    // 'serve-offline': scripts/serve-offline.mjs on the same pinned port, the
    // declared deployment server (COI headers included), so the offline-reload
    // spec proves the shipped sw.js serves the shell offline under the real
    // production static server too.
    if (process.env.PW_WEB_SERVER === 'serve-offline') {
      return {
        command: 'node scripts/serve-offline.mjs 4174',
        url: 'http://127.0.0.1:4174',
        reuseExistingServer: false,
        timeout: 60_000,
      };
    }
    return {
      command: 'npm --prefix . run preview -- --host 127.0.0.1 --port 4174 --strictPort',
      url: 'http://127.0.0.1:4174',
      reuseExistingServer: false,
      timeout: 60_000,
    };
  })(),
  outputDir: './test-results',
});
