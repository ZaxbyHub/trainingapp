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

const ASAR_FILE = path.join(root, 'resources', 'app.asar');
const UNPACKED_ROOT = `${ASAR_FILE}.unpacked`;
const ASAR_ENTRIES = new Map();
const readAsar = () => {
  const archive = fs.readFileSync(ASAR_FILE);
  if (archive.length < 16 || archive.readUInt32LE(0) !== 4) throw new Error('invalid Chrome pickle size header');
  const headerSize = archive.readUInt32LE(4);
  const payloadSize = archive.readUInt32LE(8);
  const jsonSize = archive.readUInt32LE(12);
  const jsonPadded = Math.ceil(jsonSize / 4) * 4;
  const payloadStart = 16 + jsonPadded;
  if (!jsonSize || headerSize !== 8 + jsonPadded || payloadSize !== 4 + jsonPadded || payloadStart > archive.length) {
    throw new Error('malformed Chrome pickle header lengths');
  }
  const headerText = archive.subarray(16, 16 + jsonSize).toString('utf8');
  let directory;
  try { directory = JSON.parse(headerText); } catch (error) {
    throw new Error(`malformed asar JSON directory: ${error instanceof Error ? error.message : error}`);
  }
  if (!directory || typeof directory !== 'object' || !directory.files || typeof directory.files !== 'object') {
    throw new Error('malformed asar JSON directory root');
  }
  const visit = (node, prefix = '') => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`malformed asar entry ${prefix || '(root)'}`);
    if (node.files !== undefined) {
      if (!node.files || typeof node.files !== 'object' || Array.isArray(node.files)) throw new Error(`malformed asar directory ${prefix}`);
      for (const [name, child] of Object.entries(node.files)) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new Error(`malformed asar path segment ${JSON.stringify(name)}`);
        visit(child, prefix ? `${prefix}/${name}` : name);
      }
      return;
    }
    if (node.link !== undefined) return;
    if (!Number.isSafeInteger(node.size) || node.size < 0) throw new Error(`malformed asar file size ${prefix}`);
    if (node.unpacked === true) {
      ASAR_ENTRIES.set(prefix, { unpacked: true, size: node.size });
      return;
    }
    if (typeof node.offset !== 'string' || !/^\d+$/.test(node.offset)) throw new Error(`malformed asar file offset ${prefix}`);
    const start = payloadStart + Number(node.offset);
    const end = start + node.size;
    if (!Number.isSafeInteger(start) || end > archive.length) throw new Error(`asar file range is invalid ${prefix}`);
    ASAR_ENTRIES.set(prefix, { bytes: archive.subarray(start, end), size: node.size });
  };
  visit(directory);
  for (const [entry, meta] of [...ASAR_ENTRIES]) {
    const file = path.join(UNPACKED_ROOT, ...entry.split('/'));
    if (meta.unpacked) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) ASAR_ENTRIES.set(entry, { unpackedPath: file, size: fs.statSync(file).size });
      continue;
    }
    // IA-5/CS-2: only entries Electron itself marks unpacked resolve to the
    // mirror; a stale file under app.asar.unpacked for a PACKED entry must
    // not shadow the archive bytes the runtime would actually serve.
    void file;
  }
};
const asarBytes = (entry) => entry?.bytes ?? (entry?.unpackedPath ? fs.readFileSync(entry.unpackedPath) : null);
const asarText = (name) => {
  const entry = ASAR_ENTRIES.get(name);
  const bytes = asarBytes(entry);
  return bytes ? bytes.toString('utf8') : null;
};
const asarHasFile = (name) => {
  const entry = ASAR_ENTRIES.get(name);
  return Boolean(entry && (entry.unpackedPath ? fs.existsSync(entry.unpackedPath) : entry.bytes));
};
const asarPackageName = (name) => `node_modules/${name}/package.json`;
const moduleFailures = [];
const optionalNotShipped = [];
const entrylessTypeOnly = [];
const packageJson = (moduleName, packageDir) => {
  const raw = asarText(`${packageDir}/package.json`);
  if (raw === null) return null;
  try {
    const pkg = JSON.parse(raw);
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('package manifest is not an object');
    return pkg;
  } catch (error) {
    moduleFailures.push(`package ${moduleName}: malformed package.json (${error instanceof Error ? error.message : error})`);
    return null;
  }
};
const resolveFile = (target) => {
  const normalized = path.posix.normalize(target.replace(/^\.\//, ''));
  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return null;
  const candidates = [normalized, `${normalized}.js`, `${normalized}.json`, `${normalized}.node`];
  for (const candidate of candidates) if (asarHasFile(candidate)) return candidate;
  for (const manifestPath of [`${normalized}/package.json`]) {
    const raw = asarText(manifestPath);
    if (raw !== null) {
      try {
        const pkg = JSON.parse(raw);
        if (typeof pkg.main === 'string' && pkg.main.trim()) {
          const main = resolveFile(`${normalized}/${pkg.main}`);
          if (main) return main;
        }
      } catch { /* malformed nested manifests do not resolve */ }
    }
  }
  for (const index of ['index.js', 'index.json', 'index.node']) {
    const candidate = `${normalized}/${index}`;
    if (asarHasFile(candidate)) return candidate;
  }
  return null;
};
const exportTarget = (value) => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) { const target = exportTarget(item); if (target) return target; }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const condition of ['node', 'require', 'default', 'import']) {
    if (Object.hasOwn(value, condition)) { const target = exportTarget(value[condition]); if (target) return target; }
  }
  return null;
};
const resolveAppEntry = (entry) => {
  if (typeof entry === 'string' && entry.trim()) {
    const target = path.posix.normalize(entry.trim().replace(/^\.\//, ''));
    for (const candidate of [target, `${target}.js`, `${target}.json`, `${target}.node`]) if (asarHasFile(candidate)) return candidate;
    const nestedPackage = asarText(`${target}/package.json`);
    if (nestedPackage !== null) {
      try {
        const nested = JSON.parse(nestedPackage);
        if (typeof nested.main === 'string' && nested.main.trim()) {
          const resolved = resolveAppEntry(`${target}/${nested.main}`);
          if (resolved) return resolved;
        }
      } catch { /* malformed folders are not entry points */ }
    }
    for (const index of ['index.js', 'index.json', 'index.node']) if (asarHasFile(`${target}/${index}`)) return `${target}/${index}`;
    return null;
  }
  for (const index of ['index.js', 'index.json', 'index.node']) if (asarHasFile(index)) return index;
  return null;
};
const packageEntry = (moduleName, pkg, packageDir) => {
  let exportsValue = pkg.exports;
  if (exportsValue && typeof exportsValue === 'object' && !Array.isArray(exportsValue)) {
    if (Object.keys(exportsValue).some((key) => key.startsWith('.'))) exportsValue = exportsValue['.'];
  }
  const exported = exportTarget(exportsValue);
  if (exported) {
    // A DECLARED runtime export target must resolve — no main/index
    // fallback (a package that names an unresolvable export is broken).
    if (resolveFile(`${packageDir}/${exported}`)) return { entry: exported };
    return { failure: `package ${moduleName}: unresolved exports entry ${exported}` };
  }
  if (typeof pkg.main === 'string' && pkg.main.trim()) {
    const main = pkg.main.trim();
    if (resolveFile(`${packageDir}/${main}`)) return { entry: main };
    return { failure: `package ${moduleName}: unresolved main entry ${main}` };
  }
  for (const fallback of ['index.js', 'index.json', 'index.node']) {
    if (asarHasFile(`${packageDir}/${fallback}`)) return { entry: fallback };
  }
  if (pkg.main === undefined || pkg.main === null || pkg.main === '') {
    if (pkg.types || pkg.typings) {
      entrylessTypeOnly.push(moduleName);
      return { typeOnly: true };
    }
  }
  return { failure: `package ${moduleName}: no runtime entry` };
};
const verifyRuntimeDependencies = () => {
  if (!fs.existsSync(ASAR_FILE)) return;
  try { readAsar(); } catch (error) {
    moduleFailures.push(`resources/app.asar: invalid asar archive (${error instanceof Error ? error.message : error})`);
    failures.push(...moduleFailures);
    return;
  }
  const appManifestText = asarText('package.json');
  if (appManifestText === null) {
    moduleFailures.push('package application: missing package.json');
  } else {
    let appManifest;
    try { appManifest = JSON.parse(appManifestText); } catch (error) {
      moduleFailures.push(`package application: malformed package.json (${error instanceof Error ? error.message : error})`);
    }
    if (appManifest && typeof appManifest === 'object') {
      const appEntry = resolveAppEntry(appManifest.main);
      if (!appEntry) moduleFailures.push(`package application: unresolved main entry ${String(appManifest.main ?? '(entryless)')}`);
      const rootOptional = new Set(Object.keys(appManifest.optionalDependencies ?? {}));
      const queue = Object.entries(appManifest.dependencies ?? {}).map(([name]) => ({ name, optional: rootOptional.has(name) }));
      for (const [name] of Object.entries(appManifest.optionalDependencies ?? {})) if (!queue.some(item => item.name === name)) queue.push({ name, optional: true });
      const visited = new Map();
      // Node resolution walks the node_modules chain UP from the requiring
      // package's directory: a dependency may resolve nested
      // (node_modules/a/node_modules/b) rather than hoisted (node_modules/b),
      // and distinct instances are distinct identities.
      // Node's LOAD_NODE_MODULES: walk the ancestor chain of the requiring
      // package dir and take <ancestor>/node_modules/<dep> for every ancestor
      // EXCEPT those named node_modules and those whose parent is node_modules
      // (scoped-package dirs) — this is exactly the chain require() searches,
      // so no invalid candidate (e.g. node_modules/node_modules/<dep>) can be
      // accepted.
      const isSkipDir = (dir) => dir === 'node_modules' || dir.endsWith('/node_modules');
      // A scoped dir (@scope) directly under node_modules is never a lookup
      // ancestor: Node does not search node_modules/@scope/node_modules.
      const isScopedUnderNodeModules = (dir) => {
        const cut = dir.lastIndexOf('/');
        const parent = dir.slice(0, cut);
        return (parent === 'node_modules' || parent.endsWith('/node_modules')) && dir.slice(cut + 1).startsWith('@');
      };
      const resolvePackageDir = (depName, fromDir) => {
        let base = fromDir;
        for (;;) {
          if (!isSkipDir(base) && !isScopedUnderNodeModules(base)) {
            const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
            if (asarHasFile(`${candidate}/package.json`)) return candidate;
          }
          const next = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '';
          if (next === base) return null;
          base = next;
        }
      };
      while (queue.length) {
        const { name, optional, fromDir } = queue.shift();
        const packageDir = resolvePackageDir(name, fromDir ?? '');
        if (!packageDir) {
          if (optional) { optionalNotShipped.push(name); continue; }
          moduleFailures.push(`module ${name}: required production dependency is absent`);
          continue;
        }
        const visitKey = packageDir;
        const previous = visited.get(visitKey);
        if (previous === false || previous === true && optional) continue;
        visited.set(visitKey, optional);
        const pkg = packageJson(name, packageDir);
        if (!pkg) continue;
        const entry = packageEntry(name, pkg, packageDir);
        if (entry.failure) moduleFailures.push(entry.failure);
        const optionalDeps = new Set(Object.keys(pkg.optionalDependencies ?? {}));
        const dependencies = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
        for (const dep of Object.keys(dependencies)) queue.push({ name: dep, optional: optionalDeps.has(dep), fromDir: packageDir });
      }
    }
  }
  for (const name of optionalNotShipped) console.log(`check-portable-bundle: optional-not-shipped ${name}`);
  for (const name of entrylessTypeOnly) console.log(`check-portable-bundle: entryless-type-only ${name}`);
  failures.push(...moduleFailures);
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
        // CS-1: the renderer path must stay inside the renderer models root
        // (same fail-closed containment the main manifest's entry path
        // gets) — an escaping path would let the gate satisfy the offline
        // asset check against a file OUTSIDE the bundle copy.
        const rendererBase = path.dirname(rendererManifestPath);
        const rendererAbs = path.resolve(rendererBase, file.path);
        const rendererRel = path.relative(rendererBase, rendererAbs);
        if (path.isAbsolute(file.path) || rendererRel.startsWith('..') || path.isAbsolute(rendererRel)) {
          failures.push(
            `resources/web_ui/models/manifest.json: ${entry.id ?? '(unnamed)'}: ${file.path} resolves outside the renderer models root`,
          );
          continue;
        }
        check(
          `resources/web_ui/models/${file.path}`,
          () => fs.existsSync(rendererAbs),
          'required browser offline runtime asset missing from the renderer copy',
        );
        if (WEIGHT_EXT.test(file.path) && fs.existsSync(rendererAbs)) {
          const size = fs.statSync(rendererAbs).size;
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

verifyRuntimeDependencies();

if (failures.length) {
  console.error(`check-portable-bundle: FAIL (${failures.length} problems)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
const hashNote = verifyHashes ? ` (${hashed}/${entries.length} hashes verified)` : '';
console.log(
  `check-portable-bundle: OK — ${entries.length} manifest files, ${models.length} model groups, ${packs.length} packs${hashNote}`,
);
