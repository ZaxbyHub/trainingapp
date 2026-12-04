/**
 * app-training-navigation-lockdown.spec.ts — the C3 iframe/main-frame control
 * (issue #410, AC3): a main-frame navigation into the `app://training/`
 * namespace is REFUSED, and the course frame — which navigates inside itself —
 * is UNAFFECTED.
 *
 * Why this is an e2e spec and not a vitest spec: the desktop vitest specs
 * STUB `electron` (`desktop/test/electron-stub.ts`), so they can extract the
 * registered `will-navigate` listener and test the MAIN-FRAME refusal, but
 * they cannot observe a real FRAME navigation. The real-Electron leg is the
 * Playwright-under-Electron suite (`npm --prefix desktop run test:e2e`), and
 * `desktop/e2e/training-player.spec.ts` already boots the REAL app in
 * PRODUCTION mode with the committed Storyline fixture served through
 * `app://training/<packId>/`, driving the course inside
 * `iframe[data-testid="training-player-frame"]`.
 *
 * What this spec asserts (and why each assertion is here):
 *
 *  1. THE FRAME REALLY LOADED. React sets the `src` attribute whether or not
 *     the nested navigation succeeded, so a visible iframe can hold an error
 *     page or no course at all. The spec therefore asserts the FRAME
 *     OBJECT's loaded URL (`page.frames()`), not the element's attribute.
 *  2. THE COURSE IS READY — the player's own readiness signal
 *     (`[data-testid="training-player-slide"]` carries an `id|title` text),
 *     the same signal the shipped player spec uses.
 *  3. A MAIN-FRAME navigation into the training namespace is REFUSED: the
 *     navigation is initiated by the RENDERER (`window.location.href`), which
 *     is the path Electron's `will-navigate` actually intercepts, and the
 *     page's URL must be unchanged afterwards.
 *  4. The course frame is STILL LOADED and STILL READY after the refused
 *     navigation — a regression that breaks the training subframe cannot pass
 *     this control, because the readiness signal is asserted again AFTER the
 *     refusal.
 *
 *     The post-refusal readiness signal is READ DIRECTLY and polled, not
 *     asserted with `expect(locator).toHaveText(...)`. A refused navigation
 *     leaves the frame with a PENDING navigation — the renderer asked to
 *     navigate, the browser cancelled it, and the frame's navigation never
 *     settles — and Playwright's web-first assertion waits for the page to
 *     settle before it evaluates, so it can never observe the state. The
 *     executed evidence for this (the control failing reproducibly at this
 *     assertion while the pre-existing training-player spec passed in the
 *     same environment, and a probe showing the readiness text, the
 *     readyState and the URL all unchanged across the refusal) is recorded in
 *     the trace. The renderer is additionally asserted alive after the
 *     refusal, which the web-first form could not assert at all.
 *
 * The e2e specs are NOT collected by the desktop vitest suite
 * (`desktop/vitest.config.ts` includes only the `*.test.ts` files under `src/__tests__`), so
 * this spec does not change the frozen C5 collected-file count.
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { closeAllApps, closeApp, launchElectron, makeTempDir, makeUserDataDir, removeTempDir } from './launch-helpers.js';

const PACK_ID = 'opmed-cdp-mlc';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(THIS_DIR, 'fixtures', 'storyline-nav');

/** The training namespace a main-frame navigation must NOT reach. */
const TRAINING_URL = `app://training/${PACK_ID}/story.html`;

const tempDirs: string[] = [];

test.beforeAll(() => {
  if (!existsSync(path.join(FIXTURE_DIR, 'story.html'))) {
    throw new Error(
      `storyline-nav fixture missing: ${FIXTURE_DIR}/story.html not found — build it per ${FIXTURE_DIR}/FIXTURE_CONTRACT.md`,
    );
  }
});

test.afterAll(async () => {
  await closeAllApps();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) removeTempDir(dir);
  }
});

/** Boot the REAL app in production mode with the fixture pack staged. */
async function launchTrainingApp(): Promise<{ app: ElectronApplication; page: Page }> {
  const packsRoot = makeTempDir('nav-lockdown-packs-');
  tempDirs.push(packsRoot);
  const playerDir = path.join(packsRoot, PACK_ID, 'assets', 'player');
  mkdirSync(playerDir, { recursive: true });
  cpSync(FIXTURE_DIR, playerDir, { recursive: true });

  const storeDir = makeTempDir('nav-lockdown-store-');
  tempDirs.push(storeDir);
  const storePath = path.join(storeDir, 'profiles', 'default', 'store.sqlite');
  mkdirSync(path.dirname(storePath), { recursive: true });

  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  // PRODUCTION mode: no ELECTRON_START_URL, no --dev — app:// is registered
  // and the window loads app://index.html from desktop/renderer.
  delete env.ELECTRON_START_URL;
  env.TRAININGAPP_DESKTOP_PACKS_DIR = packsRoot;
  env.TRAININGAPP_DESKTOP_ENGINE = 'stub';
  env.TRAININGAPP_DESKTOP_EMBEDDER = 'hash';
  env.TRAININGAPP_DESKTOP_STORE_PATH = storePath;

  const { app, page } = await launchElectron({
    userDataDir: makeUserDataDir(storeDir),
    env,
  });
  return { app, page };
}

/** The course frame, identified by its LOADED url (not by its src attribute). */
function loadedCourseFrame(page: Page): ReturnType<Page['frames']>[number] | undefined {
  return page.frames().find((frame) => frame.url().startsWith(`app://training/${PACK_ID}/`));
}

/** Open the training page and start the course. */
async function openCourse(page: Page): Promise<void> {
  await page.goto(`app://index.html?pack=${PACK_ID}`);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('button', { name: 'Training', exact: true }).click();

  // The frame element is visible with the expected src …
  const frame = page.locator('iframe[data-testid="training-player-frame"]');
  await expect(frame).toBeVisible({ timeout: 30_000 });
  await expect(frame).toHaveAttribute('src', new RegExp(`^app://training/${PACK_ID}/story\\.html`), {
    timeout: 30_000,
  });

  // … AND the frame really loaded (its own url), which the attribute does not prove.
  await expect
    .poll(() => loadedCourseFrame(page)?.url() ?? '', { timeout: 30_000 })
    .toMatch(new RegExp(`^app://training/${PACK_ID}/`));

  // Start the course: the player has no window before the course starts.
  const inside = page.frameLocator('iframe[data-testid="training-player-frame"]');
  const startOrRestart = inside
    .locator('[aria-label="Restart"], [aria-label="Start"], button:has-text("Restart"), button:has-text("Start")')
    .first();
  await startOrRestart.click({ timeout: 20_000 }).catch(() => {
    /* already started — the readiness assertion below decides */
  });
  await expect(page.getByTestId('training-player-slide')).toHaveText(/^[^|]+\|.+/, { timeout: 90_000 });
}

test.describe('the app:// training namespace is refused for a MAIN-FRAME navigation', () => {
  test('the course frame renders, and a main-frame navigation into the training namespace is refused', async () => {
    const { app, page } = await launchTrainingApp();
    try {
      await openCourse(page);

      // The course frame is loaded and the course is ready BEFORE the attempt.
      expect(loadedCourseFrame(page)?.url(), 'the course frame is loaded').toMatch(
        new RegExp(`^app://training/${PACK_ID}/`),
      );
      await expect(page.getByTestId('training-player-slide')).toHaveText(/^[^|]+\|.+/, { timeout: 90_000 });

      const urlBefore = page.url();
      expect(urlBefore, 'the main frame is the app document').toMatch(/^app:\/\/index\.html/);

      // A RENDERER-initiated main-frame navigation into the training namespace.
      // This is the path Electron's `will-navigate` intercepts; a programmatic
      // webContents.loadURL would NOT be routed there.
      await page.evaluate((target) => {
        window.location.href = target;
      }, TRAINING_URL);
      await page.waitForTimeout(3_000);

      // REFUSED: the main frame never left the app document.
      expect(page.url(), 'the main-frame navigation into app://training/ was refused').toBe(urlBefore);

      // The course frame is STILL loaded and STILL ready after the refusal.
      expect(loadedCourseFrame(page)?.url(), 'the course frame survived the refused navigation').toMatch(
        new RegExp(`^app://training/${PACK_ID}/`),
      );
      // The readiness signal is READ DIRECTLY and polled, not asserted
      // through `expect(locator).toHaveText(...)`: a REFUSED navigation
      // leaves the frame with a PENDING navigation (the renderer asked to
      // navigate, the browser cancelled it, and the frame's navigation
      // never settles), and Playwright's web-first assertion waits for the
      // page to settle before it evaluates - so it can never observe the
      // state, and the control FAILED whatever the app did. The executed
      // evidence for this is recorded in the trace; the property asserted
      // here is the same one the plan requires, observed through a
      // mechanism that can see it. The renderer is ALSO asserted alive,
      // which the old form could not assert at all.
      await expect
        .poll(() => page.getByTestId('training-player-slide').textContent().catch(() => ''), {
          timeout: 90_000,
        })
        .toMatch(/^[^|]+\|.+/);
      expect(
        await page.evaluate(() => document.readyState),
        'the renderer is still alive after the refused navigation',
      ).toBe('complete');
    } finally {
      await closeApp(app);
    }
  });
});
