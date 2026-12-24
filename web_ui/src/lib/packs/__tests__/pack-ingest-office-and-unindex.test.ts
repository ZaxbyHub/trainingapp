// @vitest-environment node
/**
 * pack-ingest-office-and-unindex.test.ts — issue #414 AC1 (frozen acceptance
 * check; RED at base, GREEN after the fix).
 *
 * Two AC1 contracts:
 *   1. Browser pack ingestion extracts REAL .pdf / .docx / .xlsx documents —
 *      contracts/fixtures/pdf-parity/parity.pdf including its held-out
 *      page-two text, a generated DOCX whose held-out Word table cell must
 *      survive extraction, and contracts/fixtures/xlsx-parity/parity.xlsx
 *      including workbook sheet content — and fails LOUDLY on unsupported or
 *      corrupt binaries instead of silently skipping them.
 *   2. unindexPackDocs against a COLD vector index initializes it first,
 *      removes every docId from keyword AND vector in order, then saves,
 *      leaving persisted vector state empty for the removed pack while a
 *      different pack's persisted entries survive (no collateral deletion).
 *
 * Every buildPackChunks call is awaited: the AC1 contract allows that
 * function to become async, and `await` over today's synchronous return is
 * byte-identical behavior.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { buildPackChunks, unindexPackDocs } from '../pack-ingest';
import { extractPdfText } from '../../processing/pdf-extractor';
import type { PackManifest } from '../pack-manifest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** web_ui root, resolved from THIS file (never a hardcoded absolute path). */
const WEB_UI = path.resolve(HERE, '..', '..', '..', '..');
/** repo/contracts/fixtures — the committed parity fixtures. */
const FIXTURES = path.resolve(WEB_UI, '..', 'contracts', 'fixtures');
const PARITY_PDF = path.join(FIXTURES, 'pdf-parity', 'parity.pdf');
const PARITY_PDF_GOLDEN = path.join(FIXTURES, 'pdf-parity', 'parity.expected.json');
const PARITY_XLSX = path.join(FIXTURES, 'xlsx-parity', 'parity.xlsx');
const PARITY_XLSX_GOLDEN = path.join(FIXTURES, 'xlsx-parity', 'parity.expected.txt');

/** Held-out strings: never asserted from the fixture bytes directly, only
 *  through the extraction result (and pinned here so fixture drift is loud). */
const PDF_PAGE_TWO = 'Page two begins here.';
const PDF_PAGE_TWO_LAST = 'Last line of the parity fixture.';
const DOCX_TABLE_CELL = 'HeldOutTableCell-414';
const XLSX_SHEET_CELL = 'Data Call Workflow';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function manifestFor(docs: Array<{ path: string; mime: string }>): PackManifest {
  return {
    id: 'office-pack',
    name: 'Office Pack',
    version: '1.0.0',
    published_at: '2026-01-01T00:00:00Z',
    source_class: 'user',
    embedding: { model_id: 'bge-small-en-v1.5', dims: 384, normalize: true },
    chunking: { strategy: 'token', size: 512, overlap: 64 },
    docs: docs.map((d) => ({ ...d, sha256: '0'.repeat(64), title: d.path })),
  };
}

const encoder = new TextEncoder();

/** A real (mammoth-readable) minimal DOCX carrying a held-out Word table. */
async function buildDocxWithHeldOutTable(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>Held out docx body paragraph 414</w:t></w:r></w:p>' +
      '<w:tbl><w:tr>' +
      `<w:tc><w:p><w:r><w:t>${DOCX_TABLE_CELL}</w:t></w:r></w:p></w:tc>` +
      '<w:tc><w:p><w:r><w:t>SecondCell-414</w:t></w:r></w:p></w:tc>' +
      '</w:tr></w:tbl>' +
      '</w:body></w:document>',
  );
  return zip.generateAsync({ type: 'uint8array' });
}

/**
 * Test-host pdfjs wiring: pdf-extractor configures GlobalWorkerOptions.workerSrc
 * once from Vite's `?url` asset string, which the Node test host cannot
 * dynamic-import for pdf.js's fake worker. This warm-up triggers that
 * idempotent configuration WITHOUT constructing a PDFWorker (arrayBuffer()
 * rejects before getDocument, so pdf.js's cached worker loader is never
 * touched), then repoints workerSrc at the installed worker file.
 */
async function pointPdfWorkerAtInstalledFile(): Promise<void> {
  const require = createRequire(import.meta.url);
  const workerPath = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs');
  const probe = {
    name: 'warmup.pdf',
    arrayBuffer: () => Promise.reject(new Error('warmup: configure only')),
  } as unknown as File;
  try {
    await extractPdfText(probe);
  } catch {
    // Expected: configuration happened, extraction of the probe failed.
  }
  const pdfjs = (await import('pdfjs-dist')) as { GlobalWorkerOptions: { workerSrc: string } };
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
}

beforeAll(async () => {
  // The committed goldens prove the held-out strings really exist in the
  // fixtures before any extraction is attempted (anti-drift, anti-vacuity).
  const pdfGolden = JSON.parse(fs.readFileSync(PARITY_PDF_GOLDEN, 'utf8')) as {
    pages: Array<{ pageNumber: number; text: string }>;
  };
  expect(pdfGolden.pages, 'AC1: the PDF fixture must stay two pages').toHaveLength(2);
  expect(pdfGolden.pages[1]?.text ?? '', 'AC1: golden page two must carry the held-out text').toContain(PDF_PAGE_TWO);
  const xlsxGolden = fs.readFileSync(PARITY_XLSX_GOLDEN, 'utf8');
  expect(xlsxGolden, 'AC1: the XLSX golden must carry the held-out sheet cell').toContain(XLSX_SHEET_CELL);
  expect(fs.existsSync(PARITY_PDF), 'AC1: parity.pdf fixture must exist').toBe(true);
  expect(fs.existsSync(PARITY_XLSX), 'AC1: parity.xlsx fixture must exist').toBe(true);
  await pointPdfWorkerAtInstalledFile();
}, 60_000);

function chunkTextOf(chunks: Array<{ text: string }>): string {
  return chunks.map((c) => c.text).join('\n');
}

describe('AC1: browser pack ingestion extracts real Office/PDF documents', () => {
  it(
    'extracts held-out text from the real PDF (page two), a generated Word TABLE, and the real XLSX workbook sheet',
    async () => {
      const docx = await buildDocxWithHeldOutTable();
      const manifest = manifestFor([
        { path: 'docs/guide.pdf', mime: 'application/pdf' },
        { path: 'docs/table.docx', mime: DOCX_MIME },
        { path: 'docs/sheet.xlsx', mime: XLSX_MIME },
      ]);
      const docs = new Map<string, Uint8Array>([
        ['docs/guide.pdf', new Uint8Array(fs.readFileSync(PARITY_PDF))],
        ['docs/table.docx', docx],
        ['docs/sheet.xlsx', new Uint8Array(fs.readFileSync(PARITY_XLSX))],
      ]);

      // Awaited: the AC1 contract allows buildPackChunks to become async.
      const chunks = await buildPackChunks(manifest, docs);
      const text = chunkTextOf(chunks);

      expect(chunks.length, 'AC1: office pack documents must produce searchable chunks').toBeGreaterThan(0);
      for (const entry of manifest.docs) {
        expect(
          chunks.some((c) => c.source === entry.path),
          `AC1: ${entry.path} must produce at least one chunk`,
        ).toBe(true);
      }
      expect(text, 'AC1: held-out PDF page-two text must be extracted').toContain(PDF_PAGE_TWO);
      expect(text, 'AC1: held-out PDF page-two last line must be extracted').toContain(PDF_PAGE_TWO_LAST);
      expect(text, 'AC1: held-out Word table cell must be extracted').toContain(DOCX_TABLE_CELL);
      expect(text, 'AC1: held-out workbook sheet cell must be extracted').toContain(XLSX_SHEET_CELL);
      expect(text, 'AC1: held-out docx body paragraph must be extracted').toContain('Held out docx body paragraph 414');
    },
    120_000,
  );

  it('rejects an unsupported binary loudly instead of silently skipping it', async () => {
    const manifest = manifestFor([{ path: 'docs/blob.bin', mime: 'application/octet-stream' }]);
    const docs = new Map<string, Uint8Array>([['docs/blob.bin', encoder.encode('MZ-not-a-real-binary')]]);
    // Async wrapper: at base buildPackChunks is synchronous (returns an array),
    // after the fix it may return a Promise — the wrapper normalizes both into
    // a promise so `.rejects` observes the behavior, not the return type.
    await expect(
      (async () => await buildPackChunks(manifest, docs))(),
      'AC1: an unsupported binary must reject loudly, never resolve as skipped',
    ).rejects.toBeDefined();
  }, 60_000);

  it('rejects a corrupt PDF loudly instead of silently skipping it', async () => {
    const manifest = manifestFor([{ path: 'docs/corrupt.pdf', mime: 'application/pdf' }]);
    const docs = new Map<string, Uint8Array>([
      ['docs/corrupt.pdf', encoder.encode('%PDF-1.4\n% this is not a valid pdf object stream at all\ntrailer\n%%EOF')],
    ]);
    // Async wrapper: same sync/async normalization as the unsupported-binary leg.
    await expect(
      (async () => await buildPackChunks(manifest, docs))(),
      'AC1: a corrupt PDF must reject loudly, never resolve as skipped',
    ).rejects.toBeDefined();
  }, 60_000);
});

describe('AC1: unindexPackDocs clears cold vector state in order', () => {
  it('initializes a cold vector index, removes every docId, then saves with persisted state empty', async () => {
    const order: string[] = [];
    let vectorWarm = false;
    // Another pack's persisted vector entries: must survive this removal.
    const persisted = new Set<string>(['pack:repro:docs/a.pdf', 'pack:repro:docs/b.pdf', 'pack:other:docs/x.pdf']);

    const targets = {
      keyword: {
        initialize: async () => {
          order.push('keyword.init');
        },
        isReady: () => true,
        addDocuments: () => undefined,
        removeByDocId: (id: string) => {
          order.push(`kw.rm:${id}`);
        },
        save: async () => {
          order.push('keyword.save');
        },
      },
      vector: {
        initialize: async () => {
          order.push('vector.init');
          vectorWarm = true;
        },
        isReady: () => vectorWarm,
        addBatch: async () => undefined,
        removeByDocId: async (id: string) => {
          order.push(`vec.rm:${id}`);
          persisted.delete(id);
        },
        save: async () => {
          order.push('vector.save');
        },
      },
      embedder: { isReady: () => false, encodeBatch: async () => [] },
    };

    // vectorWarm === false at entry: the persisted index is COLD.
    expect(targets.vector.isReady(), 'AC1: the vector index must start cold for this scenario').toBe(false);

    await unindexPackDocs([{ packId: 'repro', docPaths: ['docs/a.pdf', 'docs/b.pdf'] }], targets);

    expect(order, 'AC1: keyword initialize must run first').toContain('keyword.init');
    expect(order[0], 'AC1: keyword initialize must precede every removal').toBe('keyword.init');

    const initAt = order.indexOf('vector.init');
    expect(initAt, 'AC1: unindexPackDocs must initialize the COLD vector index').toBeGreaterThanOrEqual(0);

    const removes = order.filter((e) => e.startsWith('vec.rm:'));
    expect(
      removes,
      'AC1: every docId must be removed from the vector index',
    ).toEqual(['vec.rm:pack:repro:docs/a.pdf', 'vec.rm:pack:repro:docs/b.pdf']);

    const firstRemoveAt = order.indexOf('vec.rm:pack:repro:docs/a.pdf');
    const lastRemoveAt = order.indexOf('vec.rm:pack:repro:docs/b.pdf');
    const vectorSaveAt = order.indexOf('vector.save');
    expect(initAt, 'AC1: vector.initialize must precede the first vector removal').toBeLessThan(firstRemoveAt);
    expect(vectorSaveAt, 'AC1: vector.save must run after every vector removal').toBeGreaterThan(lastRemoveAt);
    expect(order.indexOf('keyword.save'), 'AC1: keyword.save must run after the keyword removals').toBeGreaterThan(
      order.indexOf('kw.rm:pack:repro:docs/b.pdf'),
    );

    expect(
      [...persisted],
      'AC1: persisted vector state must be empty for the removed pack, and another pack must survive untouched',
    ).toEqual(['pack:other:docs/x.pdf']);
  });
});
