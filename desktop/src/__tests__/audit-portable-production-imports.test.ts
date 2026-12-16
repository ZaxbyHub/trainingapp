// AC-436.1 (issue #436) — the portable distribution gate must resolve the
// packaged production dependency chain, not just the presence of named files.
//
// RED at base, GREEN after the fix.
//
// The gate under test is scripts/check-portable-bundle.mjs. At base it never
// opens resources/app.asar: it requires the file to EXIST and nothing else, so
// a bundle whose asar is missing a packaged production dependency (the
// witnessed audit failure: fast-deep-equal under AJV) passes the gate. This
// spec builds a synthetic bundle tree that satisfies every check the gate
// makes today, then removes one packaged production dependency from the asar
// and requires the gate to REJECT the tree with the missing module NAMED.
//
// The bundle fixture mirrors the shape of the Python sibling
// (tests/test_release_bundle_contract.py::_synthetic_bundle) and adds a real
// asar archive written in the Chrome pickle + JSON directory format that
// electron's asar reader uses.
//
// Contract this spec freezes for the fix (the implementer conforms to it):
//   * the gate reads resources/app.asar and resolves the packaged production
//     dependency chain it carries (direct production dependencies of
//     desktop/package.json AND the transitive chain below them);
//   * an archive that is missing a required production module is REJECTED
//     (non-zero exit) and the missing module is NAMED in the output;
//   * an archive that carries the whole chain is ACCEPTED (exit 0).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'vitest';

const TAG = 'AC-436.1-runtime-resolution';
const HERE = path.dirname(fileURLToPath(import.meta.url));
// desktop/src/__tests__ -> desktop/src -> desktop -> <repo root>
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const CHECKER = path.join(REPO_ROOT, 'scripts', 'check-portable-bundle.mjs');
const DESKTOP_PACKAGE = path.join(REPO_ROOT, 'desktop', 'package.json');
const DESKTOP_LOCK = path.join(REPO_ROOT, 'desktop', 'package-lock.json');

// A real weight file is far above this; the fixture must clear the gate's
// stub floor (1 MiB) so the "complete bundle" fixture is actually complete.
const WEIGHT_BYTES = 1024 * 1024;
const RENDERER_ASSET = 'ort/ort-wasm-simd-threaded.wasm';
const RENDERER_ASSET_CUSTOM = 'runtime/custom-wasm-runtime.wasm';
// The module the audit actually saw missing: a transitive production
// dependency of ajv, pulled in by the packaged app.
const TRANSITIVE_MODULE = 'fast-deep-equal';
// A direct production dependency of desktop/package.json.
const DIRECT_MODULE = 'ajv';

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

// ── asar writer ─────────────────────────────────────────────────────────────
// Chrome pickle + JSON directory, exactly what electron's asar reader parses:
//   [0..3]  uint32  payload size of the size pickle (always 4)
//   [4..7]  uint32  byte length of the header pickle
//   [8..11] uint32  payload size of the header pickle (4 + json length)
//   [12..15] uint32 json length
//   [16..]  json directory, space padded so the payload starts 4-byte aligned
function buildAsar(files: Map<string, Buffer>): Buffer {
  const tree: { files: Record<string, unknown> } = { files: {} };
  const sorted = [...files.keys()].sort();
  const payloads: Buffer[] = [];
  let offset = 0;
  for (const rel of sorted) {
    const content = files.get(rel) as Buffer;
    const parts = rel.split('/');
    let node = tree as { files: Record<string, any> };
    for (const part of parts.slice(0, -1)) {
      node.files[part] = node.files[part] ?? { files: {} };
      node = node.files[part];
    }
    node.files[parts[parts.length - 1]] = { size: content.length, offset: String(offset) };
    payloads.push(content);
    offset += content.length;
  }
  let json = JSON.stringify(tree);
  json += ' '.repeat((4 - ((16 + json.length) % 4)) % 4);
  const jsonBuf = Buffer.from(json, 'utf8');
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + jsonBuf.length, 4);
  prefix.writeUInt32LE(4 + jsonBuf.length, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([prefix, jsonBuf, ...payloads]);
}

// ── production dependency closure ───────────────────────────────────────────
type PackagedModule = { name: string; version: string; dependencies: Record<string, string> };

function productionClosure(): Map<string, PackagedModule> {
  const pkg = JSON.parse(fs.readFileSync(DESKTOP_PACKAGE, 'utf8'));
  const lock = JSON.parse(fs.readFileSync(DESKTOP_LOCK, 'utf8'));
  const packages: Record<string, any> = lock.packages ?? {};
  const resolved = new Map<string, PackagedModule>();
  const queue: string[] = [...Object.keys(pkg.dependencies ?? {})];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (resolved.has(name)) continue;
    const entry = packages[`node_modules/${name}`] ?? {};
    const dependencies: Record<string, string> = {};
    for (const dep of Object.keys(entry.dependencies ?? {})) dependencies[dep] = entry.dependencies[dep];
    for (const dep of Object.keys(entry.optionalDependencies ?? {})) dependencies[dep] = entry.optionalDependencies[dep];
    resolved.set(name, { name, version: entry.version ?? '0.0.0', dependencies });
    for (const dep of Object.keys(dependencies)) if (!resolved.has(dep)) queue.push(dep);
  }
  return resolved;
}

function directProductionDependencies(): Record<string, string> {
  const pkg = JSON.parse(fs.readFileSync(DESKTOP_PACKAGE, 'utf8'));
  return pkg.dependencies ?? {};
}

// ── synthetic bundle ─────────────────────────────────────────────────────────
function writeFile(root: string, rel: string, data: Buffer | string): void {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}

type BundleOptions = { omitModules?: string[]; omitTopLevel?: string[] };

function buildBundle(options: BundleOptions = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-portable-imports-'));
  tempDirs.push(root);
  const omit = new Set(options.omitModules ?? []);
  const omitTopLevel = new Set(options.omitTopLevel ?? []);

  if (!omitTopLevel.has('TrainingApp.exe')) writeFile(root, 'TrainingApp.exe', 'exe');
  if (!omitTopLevel.has('README-portable.txt')) writeFile(root, 'README-portable.txt', 'portable build\n');
  writeFile(root, 'resources/web_ui/index.html', '<html></html>');

  // The packaged asar: the app manifest, the compiled entry points and the
  // packaged production dependency tree.
  const modules = productionClosure();
  const direct = directProductionDependencies();
  const asarFiles = new Map<string, Buffer>();
  asarFiles.set(
    'package.json',
    Buffer.from(
      JSON.stringify({
        name: 'trainingapp-desktop',
        version: '0.1.0',
        main: 'dist/main/index.js',
        dependencies: direct,
      }),
      'utf8',
    ),
  );
  // The packaged entry point imports the production chain, so an import
  // resolver and a dependency-chain resolver both have something to walk.
  const imported = Object.keys(direct).filter((name) => !omit.has(name));
  const entryLines = [
    "import { createRequire } from 'node:module';",
    'const require = createRequire(import.meta.url);',
    ...imported.map((name) => `require(${JSON.stringify(name)});`),
    ...(omit.has(TRANSITIVE_MODULE) ? [] : [`require(${JSON.stringify(TRANSITIVE_MODULE)});`]),
    'export const started = true;',
  ];
  asarFiles.set('dist/main/index.js', Buffer.from(`${entryLines.join('\n')}\n`, 'utf8'));
  asarFiles.set('dist/preload/index.cjs', Buffer.from('module.exports = {};\n', 'utf8'));
  for (const mod of modules.values()) {
    if (omit.has(mod.name)) continue;
    asarFiles.set(
      `node_modules/${mod.name}/package.json`,
      Buffer.from(
        JSON.stringify({
          name: mod.name,
          version: mod.version,
          main: 'index.js',
          dependencies: mod.dependencies,
        }),
        'utf8',
      ),
    );
    asarFiles.set(`node_modules/${mod.name}/index.js`, Buffer.from('module.exports = {};\n', 'utf8'));
  }
  writeFile(root, 'resources/app.asar', buildAsar(asarFiles));

  // The release manifest: real sizes and digests for every payload file.
  const groups = ['embedding', 'reranker', 'llm-quality', 'llm-fast'];
  const modelFiles = groups.map((group, i) => ({ path: `models/${group}/m${i}/model.onnx` }));
  const packFiles = [
    { path: 'packs/bundled-docs/opmed-initial-1.0.0/pack.json' },
    { path: 'packs/training/opmed-cdp-mlc-1.0.1/pack.json' },
  ];
  const docsFiles = [{ path: 'docs/licenses.md' }];
  for (const entry of modelFiles) writeFile(root, `resources/${entry.path}`, Buffer.alloc(WEIGHT_BYTES, 0x78));
  for (const entry of [...packFiles, ...docsFiles]) writeFile(root, `resources/${entry.path}`, Buffer.alloc(16, 0x78));
  const sized = (entry: { path: string }) => {
    const blob = fs.readFileSync(path.join(root, 'resources', entry.path));
    return {
      path: entry.path,
      required: true,
      sizeBytes: blob.length,
      sha256: createHash('sha256').update(blob).digest('hex'),
    };
  };
  const manifest = {
    version: '1',
    airgap: false,
    models: [
      ...groups.map((group, i) => ({
        id: `m${i}`,
        kind: group,
        group,
        files: [sized(modelFiles[i])],
      })),
      { id: 'installer-docs', kind: 'docs', group: 'docs', files: [sized(docsFiles[0])] },
    ],
    packs: [
      {
        id: 'docs',
        dir: 'bundled-docs/opmed-initial-1.0.0',
        files: [sized(packFiles[0])],
      },
      {
        id: 'course',
        dir: 'training/opmed-cdp-mlc-1.0.1',
        files: [sized(packFiles[1])],
      },
    ],
  };
  writeFile(root, 'resources/manifest.json', JSON.stringify(manifest));

  // The renderer model manifest the gate follows for the browser offline
  // runtime assets.
  writeFile(
    root,
    'resources/web_ui/models/manifest.json',
    JSON.stringify({
      version: '1',
      models: [
        {
          id: 'onnxruntime-web',
          group: 'core',
          files: [
            { path: RENDERER_ASSET, required: true },
            { path: RENDERER_ASSET_CUSTOM, required: true },
          ],
        },
        { id: 'wllama-runtime', group: 'llm', files: [{ path: 'wllama/wasm/llama.wasm', required: true }] },
        {
          id: 'snowflake-arctic-embed-m-v1.5',
          group: 'embedding',
          files: [
            {
              path: 'embeddings/snowflake-arctic-embed-m-v1.5/onnx/model_quantized.onnx',
              required: true,
            },
          ],
        },
      ],
    }),
  );
  writeFile(root, `resources/web_ui/models/${RENDERER_ASSET}`, 'wasm');
  writeFile(root, `resources/web_ui/models/${RENDERER_ASSET_CUSTOM}`, 'wasm');
  writeFile(root, 'resources/web_ui/models/wllama/wasm/llama.wasm', 'wasm');
  writeFile(
    root,
    'resources/web_ui/models/embeddings/snowflake-arctic-embed-m-v1.5/onnx/model_quantized.onnx',
    Buffer.alloc(WEIGHT_BYTES, 0x77),
  );
  return root;
}

// ── gate driver ─────────────────────────────────────────────────────────────
function runChecker(root: string): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [CHECKER, root], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  requireTrue(
    !result.error,
    `the checker could not be executed: ${result.error?.message ?? 'unknown spawn error'}`,
  );
  return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
}

describe('portable bundle gate: packaged production dependency resolution', () => {
  it('accepts a bundle whose asar carries the intact production dependency chain', () => {
    const root = buildBundle();
    const { status, output } = runChecker(root);
    requireTrue(
      status === 0,
      `an intact production dependency chain must be accepted, got exit ${String(status)}:\n${output}`,
    );
  });

  it('rejects a bundle whose asar is missing a transitive production module and names it', () => {
    const root = buildBundle({ omitModules: [TRANSITIVE_MODULE] });
    const { status, output } = runChecker(root);
    requireTrue(
      status !== 0,
      `a bundle missing the packaged module ${TRANSITIVE_MODULE} must be rejected, got exit 0:\n${output}`,
    );
    requireTrue(
      output.includes(TRANSITIVE_MODULE),
      `the rejection must name the missing module ${TRANSITIVE_MODULE}, got:\n${output}`,
    );
  });

  it('rejects a bundle whose asar is missing a direct production dependency and names it', () => {
    const root = buildBundle({ omitModules: [DIRECT_MODULE] });
    const { status, output } = runChecker(root);
    requireTrue(
      status !== 0,
      `a bundle missing the packaged module ${DIRECT_MODULE} must be rejected, got exit 0:\n${output}`,
    );
    requireTrue(
      output.includes(DIRECT_MODULE),
      `the rejection must name the missing module ${DIRECT_MODULE}, got:\n${output}`,
    );
  });

  it('still rejects a bundle that is missing a named top-level file (broken control)', () => {
    const root = buildBundle({ omitTopLevel: ['README-portable.txt'] });
    const { status, output } = runChecker(root);
    requireTrue(
      status !== 0,
      `a bundle without README-portable.txt must stay rejected, got exit 0:\n${output}`,
    );
  });
});
