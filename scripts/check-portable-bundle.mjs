#!/usr/bin/env node
/**
 * Fail-closed completeness gate for a testers release bundle.
 *
 * Usage: node scripts/check-portable-bundle.mjs <win-unpacked-dir> [--verify-hashes]
 *
 * Verifies that a packaged desktop tree really carries everything needed to
 * run the application fully offline: executable, asar, renderer entrypoint,
 * README-portable.txt, the manifest's entire model/pack resource set with
 * exact byte sizes, at least four real model groups, both knowledge packs,
 * the docs/licenses entry, and the browser offline runtime assets the
 * renderer's own model manifest declares as required (issue: testers
 * releases MUST contain the full offline application, not a CI ZIP).
 *
 * Every manifest entry is schema-validated FIRST: a missing path, a
 * non-numeric sizeBytes or a malformed sha256 is a FAILURE, never a silently
 * skipped check. Without that, an absent field quietly disabled the size
 * and hash comparisons this gate exists to enforce.
 *
 * --verify-hashes additionally re-hashes every manifest file. The hash is
 * STREAMED (8 MiB chunks): fs.readFileSync cannot read a file >= 2 GiB
 * (ERR_FS_FILE_TOO_LARGE) and the real payload's model binaries are close to
 * that ceiling. The header's "~3 GB" note was stale - the real payload is
 * ~15 GB across ~1970 files.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith('--'));
const verifyHashes = args.includes('--verify-hashes');

if (!root || !fs.existsSync(root)) {
  console.error(`check-portable-bundle: missing or invalid bundle directory: ${root ?? '(none)'}`);
  console.error('usage: node scripts/check-portable-bundle.mjs <win-unpacked-dir> [--verify-hashes]');
  process.exit(2);
}

/** The model groups the release must carry (mirrors the producer's
 * MODEL_GROUPS allowlist in desktop/scripts/build-installer-manifest.mjs). */
const REQUIRED_GROUPS = ['embedding', 'reranker', 'llm-quality', 'llm-fast'];
/** The knowledge packs the release must carry, by class and by pack id
 * prefix. The class is the stable identity and the id prefix tolerates a
 * version bump (the contract names bundled-docs/opmed-initial-1.0.0 and
 * training/opmed-cdp-mlc-1.0.1; the pack id itself does not move). */
const REQUIRED_PACK_CLASSES = [
  { cls: 'bundled-docs', id: 'opmed-initial' },
  { cls: 'training', id: 'opmed-cdp-mlc' },
];
/** The browser offline runtime components the contract names. These are the
 * renderer's model IDs (not file names - the file paths still come from the
 * renderer's own manifest), so a manifest that was edited to drop a required
 * runtime entry cannot pass. */
const REQUIRED_RENDERER_MODELS = [
  'onnxruntime-web',
  'wllama-runtime',
  'snowflake-arctic-embed-m-v1.5',
];
/** A weight file below this size is a fixture/stub, not a model. Mirrors the
 * builder's pre-flight floor (scripts/build-portable-release.mjs). */
const MIN_WEIGHT_BYTES = 1024 * 1024;
const WEIGHT_EXT = /\.(gguf|onnx)$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const failures = [];
const check = (rel, predicate, detail) => {
  if (!predicate()) failures.push(`${rel}: ${detail}`);
};

const topLevel = [
  'TrainingApp.exe',
  'resources/app.asar',
  'resources/web_ui/index.html',
  'resources/manifest.json',
  'README-portable.txt',
];
for (const rel of topLevel) {
  check(rel, () => fs.existsSync(path.join(root, rel)), 'required file missing');
}

const manifestPath = path.join(root, 'resources', 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('check-portable-bundle: FAIL — resources/manifest.json missing; cannot verify offline payload');
  process.exit(1);
}
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error(
    `check-portable-bundle: FAIL — resources/manifest.json is not readable JSON: ${
      err instanceof Error ? err.message : err
    }`,
  );
  process.exit(1);
}

const models = Array.isArray(manifest.models) ? manifest.models : [];
const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
check('models groups', () => models.length >= 4, `expected >= 4 real model groups, found ${models.length}`);
check('packs', () => packs.length >= 2, `expected both knowledge packs, found ${packs.length}`);
for (const { cls, id } of REQUIRED_PACK_CLASSES) {
  check(
    `packs/${cls}`,
    () =>
      packs.some((p) => {
        const dir = String(p.dir ?? '');
        return dir.startsWith(`${cls}/`) && dir.split('/').pop().startsWith(id);
      }),
    'required knowledge pack absent from the manifest',
  );
}

const groups = new Set(models.map((m) => m.group ?? m.kind));
for (const group of REQUIRED_GROUPS) {
  check(`models/${group}`, () => groups.has(group), 'required model group absent from manifest');
}

// The docs/licenses payload is staged under the `docs` model group.
const docsEntry = models.find((m) => (m.group ?? m.kind) === 'docs');
check(
  'models/docs',
  () => Boolean(docsEntry) && (docsEntry.files ?? []).some((f) => f.path === 'docs/licenses.md'),
  'required docs/licenses.md entry absent from the manifest',
);

// The packaged resources root: every manifest path resolves inside it.
const resourcesRoot = path.resolve(root, 'resources');

// Flatten the manifest into per-file entries, keeping the owning group so a
// required group can be proven to carry a real weight file.
const entries = [];
for (const group of models) {
  const files = group.files ?? [];
  if (!Array.isArray(group.files) || files.length === 0) {
    failures.push(`manifest model ${group.id ?? '(unnamed)'}: declares no files`);
    continue;
  }
  for (const file of files) entries.push({ ...file, group: group.group ?? group.kind, kind: 'model' });
}
for (const group of packs) {
  const files = group.files ?? [];
  if (!Array.isArray(group.files) || files.length === 0) {
    failures.push(`manifest pack ${group.id ?? '(unnamed)'}: declares no files`);
    continue;
  }
  // A pack's FILES must live under the pack's own directory. Without this
  // binding, two entries can declare the two contracted classes while both
  // listing the files of one actual pack, and the gate reports completeness
  // with a required pack absent. The comparison is on the RESOLVED paths: a
  // lexical prefix alone would accept
  // 'packs/<dir>/../../<sibling>/...' and still resolve into the other pack.
  const dir = String(group.dir ?? '');
  const packRoot = dir ? path.resolve(resourcesRoot, 'packs', dir) : null;
  for (const file of files) {
    if (packRoot) {
      const resolved = path.resolve(resourcesRoot, String(file.path ?? ''));
      const relative = path.relative(packRoot, resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        failures.push(
          `manifest pack ${group.id ?? dir}: ${file.path} resolves outside packs/${dir}/`,
        );
        continue;
      }
    }
    entries.push({ ...file, group: group.id ?? group.dir, kind: 'pack' });
  }
}

const resolveInside = (rel) => {
  const abs = path.resolve(resourcesRoot, rel);
  const inside = path.relative(resourcesRoot, abs);
  if (path.isAbsolute(rel) || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  return abs;
};

const hashFile = async (file) => {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file, { highWaterMark: 8 * 1024 * 1024 });
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
};

let hashed = 0;
for (const entry of entries) {
  if (typeof entry.path !== 'string' || entry.path.length === 0) {
    failures.push('manifest entry: path must be a non-empty string');
    continue;
  }
  // Schema validation FIRST: an absent or malformed field is a failure, not
  // a skipped check.
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
    failures.push(`${entry.path}: sizeBytes must be a non-negative integer (got ${JSON.stringify(entry.sizeBytes)})`);
    continue;
  }
  if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
    failures.push(`${entry.path}: sha256 must be a 64-character hex digest`);
    continue;
  }
  const file = resolveInside(entry.path);
  if (!file) {
    failures.push(`${entry.path}: manifest path escapes the bundle resources root`);
    continue;
  }
  if (!fs.existsSync(file)) {
    failures.push(`${entry.path}: payload file missing`);
    continue;
  }
  const actual = fs.statSync(file).size;
  check(entry.path, () => actual === entry.sizeBytes, `size ${actual} != manifest ${entry.sizeBytes}`);
  if (WEIGHT_EXT.test(entry.path)) {
    check(
      entry.path,
      () => actual >= MIN_WEIGHT_BYTES,
      `suspicious ${actual}-byte weight file (stub/fixture? minimum ${MIN_WEIGHT_BYTES})`,
    );
  }
  if (verifyHashes) {
    const digest = await hashFile(file);
    check(entry.path, () => digest === entry.sha256, 'sha256 mismatch');
    hashed += 1;
  }
}

// Every required model group must carry at least one real weight file, so a
// renamed or dropped model fails the gate instead of silently skipping the
// stub check that used to be keyed on two hardcoded paths.
for (const group of REQUIRED_GROUPS) {
  const hasWeight = entries.some((e) => e.group === group && WEIGHT_EXT.test(String(e.path ?? '')));
  check(`models/${group}`, () => hasWeight, 'required model group carries no weight file');
}

// The browser offline runtime assets (ONNX Runtime WASM, wllama WASM, the
// browser embedder) are declared by the renderer's own model manifest, which
// the stager already reconciles against the excluded native ids. Requiring
// the renderer's manifest (rather than hard-coded asset names) keeps this
// check true across a model-lineup change.
const rendererManifestPath = path.join(root, 'resources', 'web_ui', 'models', 'manifest.json');
check(
  'resources/web_ui/models/manifest.json',
  () => fs.existsSync(rendererManifestPath),
  'renderer model manifest missing; the browser offline runtime assets cannot be verified',
);
if (fs.existsSync(rendererManifestPath)) {
  let rendererManifest = null;
  try {
    rendererManifest = JSON.parse(fs.readFileSync(rendererManifestPath, 'utf8'));
  } catch (err) {
    failures.push(
      `resources/web_ui/models/manifest.json: not readable JSON (${
        err instanceof Error ? err.message : err
      })`,
    );
  }
  if (rendererManifest) {
    const rendererModels = Array.isArray(rendererManifest.models) ? rendererManifest.models : [];
    check(
      'resources/web_ui/models/manifest.json',
      () => rendererModels.length > 0,
      'renderer model manifest declares no models',
    );
    // The contract names the browser offline runtime components; the
    // renderer's own manifest must still declare them. The file paths come
    // from that manifest, but the COMPONENT identities are required here, so
    // a manifest edited to drop one cannot pass.
    const rendererIds = new Set(rendererModels.map((m) => m.id));
    for (const id of REQUIRED_RENDERER_MODELS) {
      check(
        `resources/web_ui/models/manifest.json:${id}`,
        () => rendererIds.has(id),
        'required browser offline runtime component absent from the renderer manifest',
      );
      // The component must also carry at least one REQUIRED asset: an entry
      // that keeps the id but marks every file optional would otherwise
      // satisfy the identity check with none of its runtime assets present.
      const component = rendererModels.find((m) => m.id === id);
      check(
        `resources/web_ui/models/manifest.json:${id}`,
        () =>
          Boolean(component) &&
          (component.files ?? []).some((f) => f.required !== false),
        'required browser offline runtime component declares no required asset',
      );
    }
    for (const entry of rendererModels) {
      const entryFiles = entry.files ?? [];
      if (!Array.isArray(entry.files) || entryFiles.length === 0) {
        failures.push(
          `resources/web_ui/models/manifest.json: ${entry.id ?? '(unnamed)'} declares no files`,
        );
        continue;
      }
      for (const file of entryFiles) {
        if (file.required === false) continue;
        // A REQUIRED entry with no usable path is a failure, not an optional
        // entry that happens to be skipped: skipping it would let a bundle
        // that is missing a browser offline runtime asset pass the gate.
        if (typeof file.path !== 'string' || file.path.length === 0) {
          failures.push(
            `resources/web_ui/models/manifest.json: ${entry.id ?? '(unnamed)'} declares a required file with no usable path`,
          );
          continue;
        }
        const abs = path.resolve(rendererManifestPath, '..', file.path);
        check(
          `resources/web_ui/models/${file.path}`,
          () => fs.existsSync(abs),
          'required browser offline runtime asset missing from the renderer copy',
        );
        if (WEIGHT_EXT.test(file.path) && fs.existsSync(abs)) {
          const size = fs.statSync(abs).size;
          check(
            `resources/web_ui/models/${file.path}`,
            () => size >= MIN_WEIGHT_BYTES,
            `suspicious ${size}-byte weight file (stub/fixture? minimum ${MIN_WEIGHT_BYTES})`,
          );
        }
      }
    }
  }
}

if (failures.length) {
  console.error(`check-portable-bundle: FAIL (${failures.length} problems)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
const hashNote = verifyHashes ? ` (${hashed}/${entries.length} hashes verified)` : '';
console.log(
  `check-portable-bundle: OK — ${entries.length} manifest files, ${models.length} model groups, ${packs.length} packs${hashNote}`,
);
