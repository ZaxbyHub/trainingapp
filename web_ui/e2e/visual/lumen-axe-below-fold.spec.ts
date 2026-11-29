/**
 * lumen-axe-below-fold.spec.ts — the tripwire for the whole-page scan geometry
 * of the Lumen axe gates (issue #146).
 *
 * lumen-axe.spec.ts historically scanned each surface from a 900px-tall viewport, and
 * axe-core reports offscreen nodes as `incomplete`, never as violations: any
 * contrast failure below the first fold passed CI. The surface scans now grow
 * the viewport until nothing scrolls before axe runs (e2e/visual/
 * axe-full-page.ts fitViewportToContent). This spec pins that geometry: on the
 * Settings surface (the app's tall, scroll-settling page — the chat hero's
 * min-height follows the viewport, so a planted node there would chase it) it
 * plants a deliberate serious color-contrast violation ~3000px below the last
 * section and requires the shared full-page scan to REPORT it. With the
 * geometry reverted to a single 900px pass the row goes red (the node stays
 * offscreen and axe defers it) — never by baselining or exempting it.
 *
 * Runs in CI with the a11y subset (`lumen-axe` matches this file by name; see
 * README.md), and the title carries the `axe` token so the frozen C4 command
 * (`lumen-axe -g "axe"`) runs it too.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { axeSeriousCriticalNodes, fitViewportToContent, wholePageAxeExpectClean } from './axe-full-page';
import { assertOverlayOptOutAllowed, hideModelGate, settleFontsAndFrames } from '../model-gate';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

// PRR-151-054: the LUMEN_ALLOW_NO_OVERLAY opt-out is refused under CI.
assertOverlayOptOutAllowed();

test.describe.configure({ timeout: 180_000 });

async function openSettings(page: Page): Promise<void> {
  await page.route('**/*', (route) => {
    const hostname = new URL(route.request().url()).hostname;
    if (hostname === '127.0.0.1' || hostname === 'localhost') return route.continue();
    return route.abort();
  });
  await page.addInitScript(() => {
    try {
      localStorage.setItem('theme-preference', 'light');
    } catch {
      /* ignore */
    }
  });
  await page.goto('/');
  await expect(page.getByText('Initializing search services', { exact: false })).toHaveCount(0, {
    timeout: 60_000,
  });
  await page.evaluate(() => document.fonts.ready);
  // Scan Settings itself, not the model-gate overlay stacked on it (tolerant:
  // after navigating away the chat page and its gate are unmounted).
  await hideModelGate(page, { expectGate: false });
  await page.getByRole('button', { name: 'Settings', exact: true }).click({ force: true });
  await page.mouse.move(0, 0);
  await expect(page.getByRole('heading', { name: 'About' })).toBeAttached();
}

test.describe('axe below-fold geometry', () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

  test('the full-page axe scan reports a below-fold color-contrast violation', async ({ page }) => {
    await openSettings(page);

    // Plant the violation ~3000px below the last Settings section: light gray
    // text on a white background is ~1.9:1, a serious color-contrast failure
    // wherever it sits. Settings' sections are natural-height, so the grown
    // viewport settles instead of chasing the content.
    //
    // The plant lives INSIDE the Settings surface (.settings-page), not as a
    // sibling of it in the scroller: the Settings page fills the viewport
    // (min-height: 100%), so the scroller's content height grows with the
    // viewport the shared grow loop sets. A plant parked at the END of the
    // scroller's content therefore moves down by exactly as much as the
    // viewport grows and can never come on screen - the grow loop would run to
    // its cap with the node still below the fold. Inside the surface the
    // plant is part of the page's own content (which stays put while the
    // extra viewport height is added BELOW it), so the grow loop fits it and
    // the tripwire keeps its meaning.
    const planted = await page.evaluate(() => {
      const surface = document.querySelector('.settings-page') as HTMLElement | null;
      const scroller = document.querySelector('.ui-shell__main') as HTMLElement | null;
      const host = surface ?? scroller ?? document.body;
      const spacer = document.createElement('div');
      spacer.style.height = '3000px';
      const node = document.createElement('p');
      node.id = 'below-fold-violation';
      node.textContent = 'deliberate below-fold contrast violation planted for the axe gate geometry check';
      node.style.color = '#cfcfcf';
      node.style.background = '#ffffff';
      host.append(spacer, node);
      return {
        scroller: scroller?.tagName ?? null,
        host: host.className,
        top: node.getBoundingClientRect().top,
      };
    });
    // Non-vacuous geometry: the node starts below the initial 900px fold, so a
    // single fixed-viewport pass could never see it.
    expect(planted.scroller, 'the app scroller exists (.ui-shell__main)').toBe('MAIN');
    expect(planted.host, 'the plant sits inside the Settings surface').toBe('settings-page');
    expect(planted.top, 'the planted node starts below the initial fold').toBeGreaterThan(900);

    await page.waitForTimeout(500);
    await settleFontsAndFrames(page);
    await fitViewportToContent(page, 1440);
    // Settings content still trickles in asynchronously (the Updates note and
    // friends) and can push the planted node back below the fold AFTER the
    // grow loop settled; re-fit, bounded, until the node is really on screen.
    for (let i = 0; i < 6; i++) {
      const b = await page.locator('#below-fold-violation').boundingBox();
      const vhNow = page.viewportSize()?.height ?? 0;
      if (b !== null && b.y + b.height <= vhNow) break;
      await page.waitForTimeout(250);
      await fitViewportToContent(page, 1440);
    }
    // Non-vacuous geometry: after the grow loop the node is on screen.
    const vh = page.viewportSize()?.height ?? 0;
    const box = await page.locator('#below-fold-violation').boundingBox();
    expect(box, 'the planted node has a box after the viewport grew').not.toBeNull();
    expect((box?.y ?? Infinity) + (box?.height ?? 0), 'the planted node is inside the grown viewport').toBeLessThanOrEqual(vh);

    // The tripwire: the shared full-page scan reports the planted node as a
    // serious violation instead of deferring it as offscreen.
    await settleFontsAndFrames(page);
    const found = await axeSeriousCriticalNodes(page);
    expect(found, 'the below-fold violation is reported by the whole-page scan').toContain('color-contrast | #below-fold-violation');
  });
});

test.describe('axe gate wiring (issue #146: the gate itself must grow)', () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

  test('gate wiring: the shared whole-page gate rejects a planted below-fold violation', async ({ page }) => {
    await openSettings(page);

    // Absolute-positioned plant (containing block = the scroller after
    // position:relative): later async Settings content cannot push it down,
    // and the row itself NEVER calls fitViewportToContent — a row-side grow
    // would mask the exact wiring under test. With the gate's own grow call
    // removed or neutralized the viewport stays 900px, axe defers the plant
    // as offscreen `incomplete`, and the gate goes vacuously green — which is
    // what makes this row the named killer for that mutant.
    const planted = await page.evaluate(() => {
      const scroller = document.querySelector('.ui-shell__main') ?? document.body;
      scroller.setAttribute('style', `${scroller.getAttribute('style') ?? ''};position:relative`);
      const node = document.createElement('p');
      node.id = 'below-fold-violation';
      node.textContent = 'deliberate below-fold contrast violation planted for the axe gate wiring check';
      node.style.position = 'absolute';
      node.style.top = '2500px';
      node.style.color = '#cfcfcf';
      node.style.background = '#ffffff';
      scroller.append(node);
      return { scroller: scroller.tagName, top: node.getBoundingClientRect().top };
    });
    expect(planted.scroller, 'the app scroller exists (.ui-shell__main)').toBe('MAIN');
    expect(planted.top, 'the planted node starts below the initial fold').toBeGreaterThan(900);

    await expect(
      wholePageAxeExpectClean(page, { key: 'below-fold-wiring', knownBaseline: {} }),
    ).rejects.toThrow(/below-fold-violation/);
  });

  test('gate wiring: lumen-axe expectAxeClean delegates to the shared whole-page gate', () => {
    // Source pin for the call-site twin: the behavioral row above covers the
    // gate's internals, this covers the delegation every surface scan rides
    // on. Named mutant: revert expectAxeClean to the old viewport-only body
    // (drop the delegation call) — every C4 surface row then scans 900px only
    // and stays green, so only this row can see that revert.
    const source = fs.readFileSync(path.join(THIS_DIR, 'lumen-axe.spec.ts'), 'utf8');
    // Line-anchored code shape (leading indent + await, no comment marker):
    // a comment-only mention cannot satisfy it.
    expect(source, 'lumen-axe.spec.ts must route expectAxeClean through wholePageAxeExpectClean').toMatch(
      /^ {2}await wholePageAxeExpectClean\(page, \{ key, knownBaseline: KNOWN_BASELINE/m,
    );
  });
});

test.describe('axe gate post-condition rows (issue #207)', () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

  test('axe gate convergence: a chasey never-settling surface makes the shared gate fail loud naming it', async ({ page }) => {
    // Frozen C5 row (driver repro/check-c5.sh). The chasey element keeps its
    // height 800px ahead of the viewport: every growth the loop performs is
    // answered by new overflow, so the 6-iteration budget AND the
    // MAX_SCAN_HEIGHT cap end with the page STILL scrolling. The gate must
    // throw naming the surface instead of scanning anyway - the exact
    // silent fall-out this row kills (named mutant: delete the convergence
    // post-condition in axe-full-page.ts and the gate scans a
    // still-scrolling page, this expect never rejects -> red).
    await openSettings(page);
    await page.evaluate(() => {
      const scroller = document.querySelector('.ui-shell__main') ?? document.body;
      const chasey = document.createElement('div');
      chasey.id = 'convergence-chasey';
      const grow = () => {
        chasey.style.height = `${window.innerHeight + 800}px`;
      };
      grow();
      window.addEventListener('resize', grow);
      scroller.append(chasey);
    });
    await expect(
      wholePageAxeExpectClean(page, { key: 'convergence-chasey', knownBaseline: {} }),
    ).rejects.toThrow(/convergence-chasey did not converge/);
  });

  test('axe gate stabilization: content appended after the grow snapshot is re-fitted before the scan', async ({ page }) => {
    // Frozen C6 row (driver repro/check-c6.sh). The late plant is appended
    // through the gate's row-controlled onAfterGrow seam (a wall-clock timer
    // could race the grow snapshot). With stabilization in place the gate
    // re-measures, re-fits, and the scan REPORTS the late below-fold
    // contrast violation (rejects naming it). Named mutant: delete the
    // stabilization re-measure (settle -> grow -> scan once, the base
    // sequence) - the plant stays below the scanned fold, axe defers it as
    // offscreen `incomplete`, the gate goes vacuously green -> red.
    await openSettings(page);
    await expect(
      wholePageAxeExpectClean(page, {
        key: 'stabilization-late',
        knownBaseline: {},
        onAfterGrow: async (target) => {
          await target.evaluate(() => {
            const scroller = (document.querySelector('.ui-shell__main') ?? document.body) as HTMLElement;
            if (getComputedStyle(scroller).position === 'static') scroller.style.position = 'relative';
            const node = document.createElement('p');
            node.id = 'stabilization-late-violation';
            node.textContent = 'deliberate late below-fold contrast violation planted after the grow snapshot';
            node.style.position = 'absolute';
            node.style.top = `${scroller.scrollHeight + 400}px`;
            node.style.color = '#cfcfcf';
            node.style.background = '#ffffff';
            scroller.append(node);
          });
        },
      }),
    ).rejects.toThrow(/stabilization-late-violation/);
  });
});

test.describe('axe gate production path (issue #207 AC2)', () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

  test('axe gate production path: a no-seam surface still re-measures after the grow snapshot', async ({ page }) => {
    // The production path passes NO onAfterGrow seam: the row above pins the
    // seam path, and only THIS row sees what a real surface scan does.
    // Named mutants: delete the stabilization loop in axe-full-page.ts (the
    // gate then runs ZERO re-measure rounds -> this row goes red), or
    // re-gate that loop on fit.converged (a converged surface - which is the
    // common case - runs zero rounds -> red). The surface is a settled blank
    // page, so the scan itself is clean: the row asserts the gate's
    // BEHAVIOUR (it re-measures after the grow snapshot), not a violation.
    await page.setContent(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Settled surface</title></head>' +
        '<body><main><h1>Settled surface</h1><p>This page never changes after it loads.</p></main></body></html>',
    );
    const result = await wholePageAxeExpectClean(page, { key: 'production-remeasure', knownBaseline: {} });
    expect(
      result.stabilizationRounds,
      'the gate re-measures after the grow snapshot on every path (no seam required)',
    ).toBeGreaterThanOrEqual(1);
  });
});
