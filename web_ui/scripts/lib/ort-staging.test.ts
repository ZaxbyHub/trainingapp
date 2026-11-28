/**
 * ONNX Runtime staging rules (issue #353 / PR #399).
 *
 * The offline build stages the ORT wasm binaries and loaders into
 * `public/models/ort/`. Two rules must hold at the same time:
 *
 *  1. EVERY candidate directory is scanned (transformers ships only the
 *     `.jsep.mjs` loader; the `.wasm` binaries live in onnxruntime-web).
 *  2. Within one run the first candidate directory that offers a given FILE
 *     NAME wins, but a destination left behind by an EARLIER build is
 *     overwritten with the current package's bytes.
 *
 * Rule 2's second half is the one a "destination already exists" skip breaks:
 * `public/models/ort/` is a gitignored staging directory, so after an
 * onnxruntime-web upgrade the stale artifacts would survive, be packaged, and
 * be checksummed as if they were the current runtime.
 *
 * @vitest-environment node
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { stageOnnxRuntimeWasm } from './ort-staging.mjs';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ort-staging-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (dir: string, name: string, body: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
};

describe('stageOnnxRuntimeWasm', () => {
  test('scans EVERY candidate dir: a file only the second dir offers is staged', () => {
    const transformers = join(root, 'transformers');
    const ort = join(root, 'onnxruntime-web');
    const dest = join(root, 'public', 'models', 'ort');
    write(transformers, 'ort-wasm-simd-threaded.jsep.mjs', 'transformers loader');
    write(ort, 'ort-wasm-simd-threaded.asyncify.wasm', 'asyncify wasm');
    write(ort, 'ort-wasm-simd-threaded.asyncify.mjs', 'asyncify loader');

    const copied = stageOnnxRuntimeWasm({ candidateDirs: [transformers, ort], destDir: dest });

    expect(copied).toBe(3);
    expect(readFileSync(join(dest, 'ort-wasm-simd-threaded.asyncify.wasm'), 'utf8')).toBe('asyncify wasm');
    expect(readFileSync(join(dest, 'ort-wasm-simd-threaded.jsep.mjs'), 'utf8')).toBe('transformers loader');
  });

  test('the first candidate dir wins per file name within a run', () => {
    const first = join(root, 'transformers');
    const second = join(root, 'onnxruntime-web');
    const dest = join(root, 'dest');
    write(first, 'ort-wasm-simd-threaded.asyncify.mjs', 'first loader');
    write(second, 'ort-wasm-simd-threaded.asyncify.mjs', 'second loader');

    const copied = stageOnnxRuntimeWasm({ candidateDirs: [first, second], destDir: dest });

    expect(copied).toBe(1);
    expect(readFileSync(join(dest, 'ort-wasm-simd-threaded.asyncify.mjs'), 'utf8')).toBe('first loader');
  });

  test('a destination staged by an EARLIER build is overwritten with the current bytes', () => {
    const current = join(root, 'onnxruntime-web');
    const dest = join(root, 'dest');
    write(current, 'ort-wasm-simd-threaded.asyncify.wasm', 'current wasm');
    // What an earlier build (with a different onnxruntime-web) left behind.
    write(dest, 'ort-wasm-simd-threaded.asyncify.wasm', 'stale wasm');
    write(dest, 'ort-wasm-simd-threaded.jsep.mjs', 'stale loader');

    const copied = stageOnnxRuntimeWasm({ candidateDirs: [current], destDir: dest });

    expect(copied).toBe(1);
    expect(readFileSync(join(dest, 'ort-wasm-simd-threaded.asyncify.wasm'), 'utf8')).toBe('current wasm');
    // A file the current packages do not offer is left alone (it belongs to a
    // different tool), but nothing in the CURRENT set may survive stale.
    expect(readFileSync(join(dest, 'ort-wasm-simd-threaded.jsep.mjs'), 'utf8')).toBe('stale loader');
  });

  test('files that are not ORT artifacts are never staged', () => {
    const dir = join(root, 'onnxruntime-web');
    const dest = join(root, 'dest');
    write(dir, 'ort-wasm-simd-threaded.asyncify.wasm', 'wasm');
    write(dir, 'README.md', 'not an artifact');
    write(dir, 'transformers.js', 'not an artifact');

    const copied = stageOnnxRuntimeWasm({ candidateDirs: [dir], destDir: dest });

    expect(copied).toBe(1);
    expect(() => readFileSync(join(dest, 'README.md'), 'utf8')).toThrow();
    expect(() => readFileSync(join(dest, 'transformers.js'), 'utf8')).toThrow();
  });
});
