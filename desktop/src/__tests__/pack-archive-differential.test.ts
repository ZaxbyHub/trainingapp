// pack-archive-differential.test.ts — AC1 acceptance check (issue #411).
//
// The pack archive pre-filter must be ONE rule for BOTH extractors:
//   - the desktop extractor (desktop/main/backend/packs/pack-extract-child.ts,
//     JSZip) and the browser extractor
//     (web_ui/src/lib/packs/pack-extract-browser.ts, streaming) must reach the
//     SAME verdict on every archive, and
//   - the shared declared-metadata pre-filter
//     (desktop/main/backend/packs/pack-archive-rules.ts and its byte-identical
//     web_ui twin) must not UNDER-count what the extractors actually write.
//
// Two defects are covered:
//
//   1. Trailing central-directory headers. parseCentralDirectory walks
//      EOCD.totalEntries headers and never checks that the walk ENDED at the
//      EOCD, so an archive whose central directory carries MORE headers than
//      the EOCD declares passes the pre-filter with a partial entry list while
//      JSZip loads every header. The archive is malformed and must be REFUSED
//      by both extractors, not silently truncated (browser) or over-admitted
//      (desktop).
//
//   2. Unix S_IFDIR entries whose name has no trailing slash. The shared rules
//      classify such an entry as a DIRECTORY (so the declared byte total skips
//      it), while the browser write path and JSZip treat it as a FILE (so its
//      bytes are really written). The declared limits must count what is
//      written, in both extractors.
//
// RED AT BASE, GREEN AFTER THE FIX (frozen acceptance contract).
//
// The archives here are SYNTHETIC and tiny: a declared size is a number in a
// central-directory header, so no large buffer is ever allocated.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractPackZip as desktopExtract } from '../../main/backend/packs/pack-extract.js';
import { extractPackZip as browserExtract } from '../../../web_ui/src/lib/packs/pack-extract-browser';
import {
  enforceDeclaredLimits as desktopEnforceDeclaredLimits,
  parseCentralDirectory as desktopParseCentralDirectory,
  type PackSecurityLimits as DesktopLimits,
} from '../../main/backend/packs/pack-archive-rules.js';
import {
  enforceDeclaredLimits as browserEnforceDeclaredLimits,
  parseCentralDirectory as browserParseCentralDirectory,
  type PackSecurityLimits as BrowserLimits,
} from '../../../web_ui/src/lib/packs/pack-archive-rules';
import {
  PACK_JSON_STUB,
  buildRawZip,
  type RawEntry,
} from '../../../web_ui/src/lib/packs/__tests__/zip-fixture';

const MiB = 1024 * 1024;

/** Declared limits small enough that a 2 MiB declared entry is over the cap. */
const LIMITS = {
  maxUncompressedBytes: 1 * MiB,
  maxEntries: 50,
  maxCompressionRatio: 100,
};

interface Outcome {
  outcome: 'accepted' | 'rejected';
  message?: string;
}

async function runDesktop(
  zip: Uint8Array,
  filename: string,
  limits?: Partial<DesktopLimits>,
): Promise<Outcome> {
  try {
    const dir = await desktopExtract(zip, filename, limits);
    fs.rmSync(dir, { recursive: true, force: true });
    return { outcome: 'accepted' };
  } catch (error) {
    return { outcome: 'rejected', message: (error as Error).message };
  }
}

async function runBrowser(
  zip: Uint8Array,
  filename: string,
  limits?: Partial<BrowserLimits>,
): Promise<Outcome> {
  try {
    await browserExtract(zip, filename, limits);
    return { outcome: 'accepted' };
  } catch (error) {
    return { outcome: 'rejected', message: (error as Error).message };
  }
}

/**
 * The declared-metadata pre-filter alone (parse + declared limits), run
 * against the DESKTOP twin and the BROWSER twin. Returns the refusal message
 * or null when the archive passes the pre-filter.
 */
function unitRefusal(zip: Uint8Array, limits: DesktopLimits & BrowserLimits): {
  desktop: string | null;
  browser: string | null;
} {
  const fail = (message: string): Error => new Error(message);
  const one = (
    parse: typeof desktopParseCentralDirectory,
    enforce: typeof desktopEnforceDeclaredLimits,
  ): string | null => {
    try {
      const directory = parse(zip, 'unit.zip', fail);
      enforce(directory.entries, limits, 'unit.zip', fail);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
  return {
    desktop: one(desktopParseCentralDirectory, desktopEnforceDeclaredLimits),
    browser: one(browserParseCentralDirectory, browserEnforceDeclaredLimits),
  };
}

/** Unix S_IFDIR mode on an entry whose name carries no trailing slash. */
const S_IFDIR_ATTRS = (0o040755 << 16) >>> 0;
/** A plain 0644 regular file (the control's mode). */
const REGULAR_ATTRS = (0o100644 << 16) >>> 0;

const PACK_JSON_ENTRY: RawEntry = { name: 'pack.json', data: PACK_JSON_STUB };

describe('AC1 pack archive differential (issue #411)', () => {
  it('refuses an archive whose central directory holds more headers than the EOCD declares', async () => {
    // Two central headers, but the EOCD declares ONE entry. The walk stops
    // after the first header and the second one is invisible to the
    // declared-limits pre-filter.
    const zip = buildRawZip(
      [PACK_JSON_ENTRY, { name: 'docs/a.txt', data: 'x' }],
      { eocdEntriesOverride: 1 },
    );

    // The shared parser must refuse the count mismatch (both twins).
    const unit = unitRefusal(zip, LIMITS);
    expect(unit.desktop, 'desktop twin refused the trailing central header').not.toBeNull();
    expect(unit.browser, 'browser twin refused the trailing central header').not.toBeNull();

    // Both extractors must reach the same verdict: refused.
    const desktop = await runDesktop(zip, 'trailing-central.zip', LIMITS);
    const browser = await runBrowser(zip, 'trailing-central.zip', LIMITS);
    expect(desktop.outcome, `desktop said: ${desktop.message ?? 'accepted'}`).toBe('rejected');
    expect(browser.outcome, `browser said: ${browser.message ?? 'accepted'}`).toBe('rejected');
  });

  it('accepts the same archive when the EOCD count matches the central directory (intact control)', async () => {
    const zip = buildRawZip([PACK_JSON_ENTRY, { name: 'docs/a.txt', data: 'x' }]);
    const unit = unitRefusal(zip, LIMITS);
    expect(unit.desktop).toBeNull();
    expect(unit.browser).toBeNull();
    const desktop = await runDesktop(zip, 'intact.zip', LIMITS);
    const browser = await runBrowser(zip, 'intact.zip', LIMITS);
    expect(desktop.outcome, `desktop said: ${desktop.message ?? 'accepted'}`).toBe('accepted');
    expect(browser.outcome, `browser said: ${browser.message ?? 'accepted'}`).toBe('accepted');
  });

  it('counts a Unix S_IFDIR entry without a trailing slash against the declared limits in both extractors', async () => {
    // The entry declares 2 MiB of payload (over the 1 MiB cap) while carrying
    // only 8 real bytes: the classic "declared metadata lies" shape. A file
    // with the same declared size is refused by the pre-filter; the same
    // bytes behind an S_IFDIR mode must not slip past it.
    const sifdir: RawEntry = {
      name: 'docs/pad.bin',
      data: 'eightchr',
      declaredUncompressed: 2 * MiB,
      madeBy: 3,
      externalAttrs: S_IFDIR_ATTRS,
    };
    const regularFile: RawEntry = { ...sifdir, madeBy: 0, externalAttrs: REGULAR_ATTRS };

    // Control: the identical entry as a regular file IS refused (base + fixed).
    const controlZip = buildRawZip([PACK_JSON_ENTRY, regularFile]);
    const controlUnit = unitRefusal(controlZip, LIMITS);
    expect(controlUnit.desktop, 'regular-file control must be refused').not.toBeNull();
    expect(controlUnit.browser, 'regular-file control must be refused').not.toBeNull();

    // Subject: the same entry behind an S_IFDIR mode.
    const subjectZip = buildRawZip([PACK_JSON_ENTRY, sifdir]);
    const subjectUnit = unitRefusal(subjectZip, LIMITS);
    expect(subjectUnit.desktop, 'S_IFDIR entry must count against the declared limits').not.toBeNull();
    expect(subjectUnit.browser, 'S_IFDIR entry must count against the declared limits').not.toBeNull();

    const desktop = await runDesktop(subjectZip, 'sifdir.zip', LIMITS);
    const browser = await runBrowser(subjectZip, 'sifdir.zip', LIMITS);
    expect(desktop.outcome, `desktop said: ${desktop.message ?? 'accepted'}`).toBe('rejected');
    expect(browser.outcome, `browser said: ${browser.message ?? 'accepted'}`).toBe('rejected');
    // The refusal must be a deliberate limit refusal, not the incidental
    // per-entry size-mismatch error the browser raises when it treats the
    // entry as a file with a lying declared size.
    expect(desktop.message ?? '').not.toMatch(/uncompressed data size mismatch/);
    expect(browser.message ?? '').not.toMatch(/uncompressed data size mismatch/);
  });

  it('counts a DOS directory-bit entry without a trailing slash as a conservative file', async () => {
    const zip = buildRawZip([
      PACK_JSON_ENTRY,
      {
        name: 'docs/dos-dir',
        data: 'tiny',
        declaredUncompressed: 2 * MiB,
        madeBy: 0,
        externalAttrs: 0x10,
      },
    ]);
    const unit = unitRefusal(zip, LIMITS);
    expect(unit.desktop).not.toBeNull();
    expect(unit.browser).not.toBeNull();
    expect((await runDesktop(zip, 'dos-dir.zip', LIMITS)).outcome).toBe('rejected');
    expect((await runBrowser(zip, 'dos-dir.zip', LIMITS)).outcome).toBe('rejected');
  });

  it('does not decompress a slash-named directory even when its declared size is nonzero', async () => {
    const zip = buildRawZip([
      PACK_JSON_ENTRY,
      { name: 'docs/empty/', data: 'tiny', declaredUncompressed: 2 * MiB },
    ]);
    const unit = unitRefusal(zip, LIMITS);
    expect(unit.desktop).toBeNull();
    expect(unit.browser).toBeNull();
    expect((await runDesktop(zip, 'slash-dir.zip', LIMITS)).outcome).toBe('accepted');
    expect((await runBrowser(zip, 'slash-dir.zip', LIMITS)).outcome).toBe('accepted');
  });

  it('accepts an ordinary small archive under the same limits (intact control)', async () => {
    const zip = buildRawZip([
      PACK_JSON_ENTRY,
      { name: 'docs/a.txt', data: 'x' },
      { name: 'assets/player/story.html', data: '<html></html>' },
    ]);
    const unit = unitRefusal(zip, LIMITS);
    expect(unit.desktop).toBeNull();
    expect(unit.browser).toBeNull();
    const desktop = await runDesktop(zip, 'ordinary.zip', LIMITS);
    const browser = await runBrowser(zip, 'ordinary.zip', LIMITS);
    expect(desktop.outcome, `desktop said: ${desktop.message ?? 'accepted'}`).toBe('accepted');
    expect(browser.outcome, `browser said: ${browser.message ?? 'accepted'}`).toBe('accepted');
  });
});
