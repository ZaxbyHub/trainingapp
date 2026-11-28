/**
 * ONNX Runtime artifact staging (issue #353 / PR #399).
 *
 * The offline build stages the ORT wasm binaries and their `.mjs` loaders from
 * the installed packages into `public/models/ort/` so the packaged app never
 * fetches them at runtime.
 *
 * Two rules, both load-bearing:
 *
 *  1. EVERY candidate directory is scanned. transformers.js ships only the
 *     `.jsep.mjs` loader, while the `.wasm` binaries (and the asyncify pair
 *     the WebGPU bundle actually requests) live in onnxruntime-web. Stopping
 *     at the first directory that happens to contain any `ort*` file left the
 *     runtime wasm unstaged and the offline build failed its validation.
 *  2. Within one run the FIRST candidate directory that offers a given file
 *     name wins, so transformers keeps its own loader. The decision is made
 *     per RUN, never by "the destination already exists":
 *     `public/models/ort/` is a gitignored staging directory, so a file left
 *     there by an earlier build (possibly staged from a different
 *     onnxruntime-web version) must be OVERWRITTEN by the current package's
 *     bytes. Otherwise the packaged runtime and the manifest checksums would
 *     describe a runtime the app no longer loads.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** ORT ships `.wasm` binaries and `ort-*.mjs` loaders next to them. */
export const ORT_ARTIFACT_PATTERN = /^ort.*\.(wasm|mjs)$/;

/**
 * Stage the ORT artifacts from the first candidate directory that offers each
 * file name. Existing destinations are overwritten (see rule 2 above).
 *
 * @param {{ candidateDirs: string[], destDir: string }} options
 * @returns {number} how many files were staged
 */
export function stageOnnxRuntimeWasm({ candidateDirs, destDir }) {
  mkdirSync(destDir, { recursive: true });

  let copied = 0;
  const stagedThisRun = new Set();
  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!ORT_ARTIFACT_PATTERN.test(entry)) continue;
      if (stagedThisRun.has(entry)) continue;
      stagedThisRun.add(entry);
      const dest = join(destDir, entry);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(dir, entry), dest);
      copied++;
    }
  }

  // A destination file that this run did NOT stage is a leftover from an
  // earlier build (possibly a different onnxruntime-web version). Nothing else
  // writes into public/models/ort/ - this staging directory is the only writer
  // - so such a file is stale: leaving it in place would let the packaging
  // checksum pass describe a runtime the installed packages no longer offer.
  // Removing it makes the build fail loudly instead (the manifest requires the
  // runtime artifacts by name).
  //
  // Only when this run staged something: when NOTHING could be staged (no
  // onnxruntime-web in node_modules) the directory may hold files the operator
  // copied in by hand - exactly what the warning in prepare-models.mjs tells
  // them to do - and those must survive.
  if (copied > 0) {
    for (const entry of readdirSync(destDir)) {
      if (!ORT_ARTIFACT_PATTERN.test(entry)) continue;
      if (stagedThisRun.has(entry)) continue;
      rmSync(join(destDir, entry), { force: true });
    }
  }

  return copied;
}
