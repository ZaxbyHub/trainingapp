// AC1 and AC3: exercise the real NodeBackendHost HTTP boundary with synthetic
// multipart parts. The matrix is shared with FastAPI tests to pin wire parity.
import { afterEach, describe, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeBackendHost } from '../../main/backend/index.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'audit-intake-test-token';
const itReal = nativeDepsIt('audit-intake-batch-conservation');

type MatrixPart = { filename: string; content: string };
type MatrixCase = {
  name: string;
  route: 'batch' | 'file';
  partIds: string[];
  status: number;
  successes?: boolean[];
  desktopSuccesses?: boolean[];
  desktopRetainedPart?: string;
};
type Matrix = {
  responseContract: {
    batchRequiredFields: string[];
    resultRequiredFields: string[];
    maxFiles: number;
  };
  parts: Record<string, MatrixPart>;
  cases: MatrixCase[];
};

function findRepoRoot(dir: string): string {
  let current = dir;
  for (let depth = 0; depth < 32; depth += 1) {
    if (fs.existsSync(path.join(current, 'contracts', 'api.openapi.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('could not locate repo root from the contracts marker');
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const matrix = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'tests', 'intake-response-matrix.json'), 'utf8'),
) as Matrix;

// Desktop treats a same-path upload as replacement across separate requests.
// Within a single receipt, keep the first successful distinct file.
for (const scenario of matrix.cases) {
  if (scenario.name === 'mixed-forward' || scenario.name === 'mixed-reverse') {
    scenario.desktopSuccesses = [true, false, false, false];
    scenario.desktopRetainedPart = scenario.partIds[0];
  }
}
matrix.parts.corruptPdf = { filename: 'corrupt.pdf', content: '%PDF-1.7 deliberately unreadable' };
const eight = Array.from({ length: 8 }, (_, index) => {
  const name = 'batch-' + (index + 1);
  matrix.parts[name] = { filename: name + '.txt', content: 'Unique training fixture ' + name + ' for batch receipt accounting.' };
  return name;
});
matrix.cases.push(
  { name: 'blank-and-valid', route: 'batch', partIds: ['empty', 'validA'], status: 200, successes: [false, true] },
  { name: 'valid-and-blank', route: 'batch', partIds: ['validA', 'empty'], status: 200, successes: [true, false] },
  { name: 'three-file-mixed-unreadable', route: 'batch', partIds: ['validA', 'corruptPdf', 'empty'], status: 200, successes: [true, false, false] },
  { name: 'eight-valid-files', route: 'batch', partIds: eight, status: 200, successes: eight.map(() => true) },
);
const requireDependency = createRequire(import.meta.url);
const { load } = requireDependency('js-yaml') as { load: (text: string) => OpenApiBatchExcerpt };
const Ajv2020 = requireDependency('ajv/dist/2020') as new (opts: object) => {
  compile(schema: object): { (data: unknown): boolean; errors: unknown };
};
interface OpenApiBatchExcerpt {
  paths: {
    '/ingest/batch': {
      post: {
        responses: { '200': { content: { 'application/json': { schema: object } } } };
        requestBody: { content: { 'multipart/form-data': { schema: { properties: { files: { maxItems: number } } } } } };
      };
    };
  };
  components: { schemas: Record<string, object> };
}
const openApi = load(fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'api.openapi.yaml'), 'utf8'));
const batchOperation = openApi.paths['/ingest/batch'].post;
const batchSchema = batchOperation.responses['200'].content['application/json'].schema;
const validateBatch = new Ajv2020({ allErrors: true, strict: false }).compile({
  ...batchSchema,
  components: openApi.components,
});
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainingapp-audit-intake-'));
  tempDirs.push(dir);
  return dir;
}

function multipart(
  fieldName: 'files' | 'file',
  parts: MatrixPart[],
): { body: Buffer; contentType: string } {
  const boundary = 'trainingapp-audit-intake-boundary';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${part.filename}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
        'utf8',
      ),
    );
    chunks.push(Buffer.from(part.content, 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function postMultipart(
  port: number,
  route: 'batch' | 'file',
  body: Buffer,
  contentType: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const requestPath = route === 'batch' ? '/ingest/batch' : '/ingest/file';
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'POST',
        headers: {
          'x-desktop-token': TOKEN,
          'content-type': contentType,
          'content-length': String(body.length),
        },
        timeout: 10_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: response.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
          } catch (error) {
            reject(new Error(`response was not JSON: ${String(error)}`));
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('multipart request timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

async function withHost<T>(storePath: string, run: (port: number) => Promise<T>): Promise<T> {
  const host = new NodeBackendHost({
    token: TOKEN,
    storePath,
    storeEmbeddingDims: 8,
    env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
  });
  const handle = await host.start();
  try {
    return await run(handle.port);
  } finally {
    await host.stop();
  }
}

function assertBatchShape(
  payload: Record<string, unknown>,
  scenario: MatrixCase,
): void {
  expect(validateBatch(payload), JSON.stringify(validateBatch.errors)).toBe(true);
  const results = payload.results as Array<Record<string, unknown>>;
  expect(Array.isArray(results)).toBe(true);
  expect(results).toHaveLength(scenario.partIds.length);
  for (const result of results) {
    for (const field of matrix.responseContract.resultRequiredFields) {
      expect(result).toHaveProperty(field);
    }
    expect(typeof result.filename).toBe('string');
    expect(typeof result.success).toBe('boolean');
    if (result.chunks_added !== undefined) expect(typeof result.chunks_added).toBe('number');
    if (result.error !== undefined && result.error !== null) expect(typeof result.error).toBe('string');
  }
  expect(results.map((result) => result.filename)).toEqual(
    scenario.partIds.map((id) => matrix.parts[id]?.filename),
  );
  const successes = scenario.desktopSuccesses ?? scenario.successes;
  expect(results.map((result) => result.success)).toEqual(successes);
  expect(payload.total_files).toBe(scenario.partIds.length);
  expect(payload.successful).toBe(successes?.filter(Boolean).length);
  expect(payload.failed).toBe(successes?.filter((success) => !success).length);
}

describe('audit intake multipart conservation (AC1, AC3)', () => {
  for (const scenario of matrix.cases) {
    itReal(
      `${scenario.name} matches the shared FastAPI response matrix`,
      { timeout: 20_000 },
      async () => {
        const root = makeTempDir();
        const parts = scenario.partIds.map((id) => matrix.parts[id]).filter((part): part is MatrixPart => part !== undefined);
        const form = multipart(scenario.route === 'batch' ? 'files' : 'file', parts);

        await withHost(path.join(root, 'store', 'store.sqlite'), async (port) => {
          const response = await postMultipart(port, scenario.route, form.body, form.contentType);
          expect(response.status).toBe(scenario.status);
          if (scenario.successes !== undefined) assertBatchShape(response.json, scenario);
          else expect(response.json.detail).toEqual(expect.any(String));

          if (scenario.desktopRetainedPart !== undefined) {
            const retained = matrix.parts[scenario.desktopRetainedPart];
            const other = parts.find((part) => part.filename === retained.filename && part.content !== retained.content);
            expect(other).toBeDefined();
            const result = await fetch('http://127.0.0.1:' + port + '/search', {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-desktop-token': TOKEN },
              body: JSON.stringify({ query: retained.content, n_results: 5 }),
              signal: AbortSignal.timeout(8_000),
            });
            expect(result.status).toBe(200);
            const body = await result.text();
            expect(body).toContain(retained.content);
            expect(body).not.toContain(other!.content);
          }
        });
      },
    );
  }

  itReal('explains why a single file without an extension cannot be ingested', async () => {
    const root = makeTempDir();
    const form = multipart('file', [{ filename: 'README', content: 'Training material' }]);
    await withHost(path.join(root, 'store', 'store.sqlite'), async (port) => {
      const response = await postMultipart(port, 'file', form.body, form.contentType);
      expect(response.status).toBe(400);
      expect(response.json.detail).toBe('Unsupported file type: choose a file with a supported extension');
    });
  });

  itReal('the shared multipart limit remains the OpenAPI batch limit', () => {
    const overLimit = matrix.cases.find((scenario) => scenario.name === 'too-many-including-leading-empty');
    expect(overLimit).toBeDefined();
    const maxItems = batchOperation.requestBody.content['multipart/form-data'].schema.properties.files.maxItems;
    expect(matrix.responseContract.maxFiles).toBe(maxItems);
    expect(overLimit?.partIds.length).toBe(maxItems + 1);
  });
});
