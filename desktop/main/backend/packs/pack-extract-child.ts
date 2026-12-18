// pack-extract-child.ts — the pack-archive EXTRACTION CHILD (issue #320 AC3).
//
// This module is the ONLY place in desktop/main where an untrusted pack zip
// is decompressed. It runs as a separate OS process (an Electron
// utilityProcess in the packaged app, a node child_process fork outside it),
// so a poisoned pack archive can crash or wedge only this child — never the
// privileged main process that holds the store, the launch token and the
// filesystem. The runner is pack-worker.ts; the public entry is still
// pack-extract.ts's extractPackZip, which now only bridges to the runner.
//
// The extraction pipeline is MOVED here from the former in-process
// extractPackZip, step for step and message for message (the c8-pack-security
// and browser-pack-extract-parity suites pin the refusal texts byte-for-byte):
//   1. .zip filename gate,
//   2. ZIP32 central-directory pre-filter (parseCentralDirectory: ZIP64 and
//      duplicate-name refusal) + declared entry/byte/ratio caps,
//   3. raw entry-name validation + symlink refusal on the AUTHORITATIVE raw
//      names (JSZip normalizes hostile names away on load),
//   4. decompressor-view checks, per-entry name/symlink re-validation and
//      root pack.json presence,
//   5. per-entry resolved-path containment and writes into the PARENT-GIVEN
//      out dir under the written-bytes backstop.
//
// Argv (frozen; positional, all four ALWAYS present):
//   [absZipPath, absOutDir, filename, limitsJson]
// The parent owns the per-call workspace (<work>/input.zip, <work>/out) and
// its cleanup; this child never chooses a temp directory of its own.
//
// Report protocol (exactly one report over IPC, then exit):
//   { ok: true, dir: <absOutDir exactly as received> }
//   { ok: false, code: <diagnostic string>, error: <final message> }
// `error` is the FINAL refusal text, UNPREFIXED (the parent rethrows it as
// PackManagerError verbatim); `code` is diagnostic-only and never surfaced.
// Only argv misuse and a crash of the child itself carry the `pack worker: `
// prefix.
//
// Import graph (frozen by the C3 spec): node built-ins and the pure
// shared rules ONLY. In particular this module never imports pack-manager.ts
// (whose import graph drags in sqlite-store.ts and the better-sqlite3 /
// sqlite-vec native addons), so it has no PackManagerError: refusals are a
// local Error subclass carrying the same message text. The shared rules are
// imported with an explicit '.ts' specifier so the SAME spelling loads under
// a `node pack-extract-child.ts` source-tree spawn (Node type stripping) and
// in the compiled dist (tsc rewrites it to '.js' via
// rewriteRelativeImportExtensions).
//
// This module must stay electron-free: under vitest it is imported directly;
// its self-run entry fires only when the module IS the process entry, exactly
// like xlsx-worker-child.ts.
import fs from 'node:fs';
import path from 'node:path';
import { createInflateRaw } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  centralDirectorySizeAt,
  EOCD_SIZE,
  checkEntryName,
  enforceDeclaredLimits,
  expandsBeyondCapMessage,
  findEocdOffset,
  isSymlinkMode,
  isZipFilename,
  MAX_ZIP_COMMENT,
  missingManifestMessage,
  notZipMessage,
  parseCentralDirectory,
  readUint16LE,
  readUint32LE,
  symlinkEntryMessage,
  type CentralDirectoryEntry,
  type FailFactory,
  type PackSecurityLimits,
} from './pack-archive-rules.ts';
import { MAX_PACK_ARCHIVE_BYTES } from './pack-size-limits.ts';

/** Prefix carried by child-origin protocol failures (argv misuse, crash). */
export const PACK_WORKER_ERROR_PREFIX = 'pack worker: ';

/** A refusal raised by the extraction pipeline: the message is the final
 *  user-facing text; the code is a diagnostic label only. */
class PackRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PackRefusal';
    this.code = code;
  }
}

/** A FailFactory for the shared rules that tags the refusal with `code`. */
function failWith(code: string): FailFactory {
  return (message: string): Error => new PackRefusal(code, message);
}

/** The S2 raw-name guard (pack-extract.ts's safeEntryName, child-side). */
function safeEntryName(name: string): string {
  return checkEntryName(name, failWith('entry-name'));
}

/** The S4 symlink test on the decompressor's parsed view. */
function isSymlinkEntry(unixPermissions: number | string | undefined): boolean {
  return isSymlinkMode(unixPermissions);
}

/** True when `target` resolves strictly INSIDE `root` (not the root itself);
 *  the same rule as pack-extract.ts's exported ensureContained. */
function ensureContained(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Parse + validate the limits argument (the parent's resolved limits). */
function parseLimits(limitsJson: string): PackSecurityLimits | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(limitsJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const positive = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  const { maxUncompressedBytes, maxEntries, maxCompressionRatio } = record;
  if (!positive(maxUncompressedBytes) || !positive(maxEntries) || !positive(maxCompressionRatio)) return null;
  return { maxUncompressedBytes, maxEntries, maxCompressionRatio };
}

const EOCD_TAIL_BYTES = EOCD_SIZE + MAX_ZIP_COMMENT;
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;
const STREAM_CHUNK_BYTES = 256 * 1024;

interface StreamEntry extends CentralDirectoryEntry {
  localHeaderOffset: number;
  dataStart: number;
  dataEnd: number;
  target: string;
}

function readAt(fd: number, position: number, length: number, filename: string, entryName?: string): Buffer {
  const result = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, result, offset, length - offset, position + offset);
    if (read === 0) {
      const detail = entryName === undefined ? 'truncated archive data' : `local header of ${entryName} is truncated`;
      throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive: ${detail}`);
    }
    offset += read;
  }
  return result;
}

function isDirectoryEntry(entry: CentralDirectoryEntry): boolean {
  return (entry.externalAttributes & 0x10) !== 0 || entry.name.endsWith('/');
}

function localHeaderDataRange(
  fd: number,
  entry: CentralDirectoryEntry,
  prefixBytes: number,
  archiveSize: number,
  centralStart: number,
  filename: string,
): { dataStart: number; dataEnd: number } {
  const start = entry.localHeaderOffset + prefixBytes;
  if (!Number.isSafeInteger(start) || start < 0 || start + LOCAL_HEADER_SIZE > centralStart || start + LOCAL_HEADER_SIZE > archiveSize) {
    throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive: local header of ${entry.name} is outside the archive`);
  }
  const header = readAt(fd, start, LOCAL_HEADER_SIZE, filename, entry.name);
  if (readUint32LE(header, 0) !== LOCAL_HEADER_SIGNATURE) {
    throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive: bad local header signature for ${entry.name}`);
  }
  const localFlags = readUint16LE(header, 6);
  const localMethod = readUint16LE(header, 8);
  if ((localFlags & 0x0001) !== 0) {
    throw new PackRefusal('encrypted', `${filename}: not a readable zip archive: Encrypted zip are not supported`);
  }
  if (localMethod !== entry.compressionMethod) {
    throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive: compression method mismatch for ${entry.name}`);
  }
  const dataStart = start + LOCAL_HEADER_SIZE + readUint16LE(header, 26) + readUint16LE(header, 28);
  const dataEnd = dataStart + entry.compressedSize;
  if (!Number.isSafeInteger(dataStart) || !Number.isSafeInteger(dataEnd) || dataStart > centralStart || dataEnd > centralStart || dataEnd > archiveSize) {
    throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive: data of ${entry.name} overruns the archive`);
  }
  return { dataStart, dataEnd };
}

async function streamEntry(
  archiveFd: number,
  entry: StreamEntry,
  filename: string,
  limits: PackSecurityLimits,
  writtenSoFar: () => number,
  addWritten: (bytes: number) => void,
): Promise<void> {
  let entryBytes = 0;
  const countAndLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      entryBytes += chunk.length;
      if (entryBytes > entry.uncompressedSize) {
        callback(new PackRefusal(
          'size-mismatch',
          `${filename}: extraction failed: uncompressed data size mismatch for ${entry.name} (declared ${entry.uncompressedSize} bytes)`,
        ));
        return;
      }
      const total = writtenSoFar() + chunk.length;
      if (total > limits.maxUncompressedBytes) {
        callback(new PackRefusal('written-bytes-cap', expandsBeyondCapMessage(filename, limits.maxUncompressedBytes)));
        return;
      }
      addWritten(chunk.length);
      callback(null, chunk);
    },
    flush(callback) {
      if (entryBytes !== entry.uncompressedSize) {
        callback(new PackRefusal(
          'size-mismatch',
          `${filename}: extraction failed: uncompressed data size mismatch for ${entry.name} (declared ${entry.uncompressedSize}, actual ${entryBytes})`,
        ));
        return;
      }
      callback();
    },
  });
  const source = entry.compressedSize === 0
    ? Readable.from([])
    : fs.createReadStream('', {
        fd: archiveFd,
        autoClose: false,
        // Node 24's ReadStream destroy path can still close a supplied fd
        // when a pipeline errors. Keep ownership with extractInto's finally
        // so this archive descriptor is closed exactly once.
        fs: {
          read: fs.read,
          close: (_fd, callback) => callback(null),
        },
        start: entry.dataStart,
        end: entry.dataEnd - 1,
        highWaterMark: STREAM_CHUNK_BYTES,
      });
  const writer = fs.createWriteStream(entry.target, { flags: 'wx', highWaterMark: STREAM_CHUNK_BYTES });
  try {
    if (entry.compressionMethod === 8) {
      await streamPipeline(source, createInflateRaw(), countAndLimit, writer);
    } else {
      await streamPipeline(source, countAndLimit, writer);
    }
  } catch (error) {
    if (error instanceof PackRefusal) throw error;
    throw new PackRefusal(
      'extraction-failed',
      `${filename}: extraction failed: ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The moved extraction pipeline: extract the archive at `zipPath` into the
 * existing (parent-created) `outDir`. Throws PackRefusal with the frozen
 * message on every refusal; on a failure after writing began, the partial
 * output is removed (belt and braces — the parent workspace cleanup is the
 * owner).
 */
async function extractInto(
  zipPath: string,
  outDir: string,
  filename: string,
  limits: PackSecurityLimits,
): Promise<void> {
  if (!isZipFilename(filename)) {
    throw new PackRefusal('not-zip', notZipMessage(filename));
  }

  // S3 first: read only the ZIP tail and bounded central directory. All
  // declared-size, raw-name and offset checks finish before entry streaming.
  let fd: number;
  try {
    fd = fs.openSync(zipPath, 'r');
  } catch {
    throw new PackRefusal('unreadable-zip', `${filename}: not a readable zip archive`);
  }
  try {
    const archiveInfo = fs.fstatSync(fd);
    if (!archiveInfo.isFile()) {
      throw new PackRefusal('unreadable-zip', `${filename}: staged archive path is not a regular file`);
    }
    if (archiveInfo.size > MAX_PACK_ARCHIVE_BYTES) {
      throw new PackRefusal('archive-size', `${filename}: archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte compressed upload cap`);
    }
    const archiveSize = archiveInfo.size;
    const tailLength = Math.min(archiveSize, EOCD_TAIL_BYTES);
    const tailStart = archiveSize - tailLength;
    const tail = readAt(fd, tailStart, tailLength, filename);
    const eocdInTail = findEocdOffset(tail);
    if (eocdInTail < 0) {
      throw new PackRefusal('central-directory', `${filename}: not a readable zip archive (no end-of-central-directory record)`);
    }
    const centralSize = centralDirectorySizeAt(tail, eocdInTail);
    if (centralSize > MAX_CENTRAL_DIRECTORY_BYTES) {
      throw new PackRefusal(
        'central-directory',
        `${filename}: malformed zip central directory (declared ${centralSize} bytes, over the ${MAX_CENTRAL_DIRECTORY_BYTES} byte browser read bound)`,
      );
    }
    const eocdAbsolute = tailStart + eocdInTail;
    const windowStart = Math.max(0, eocdAbsolute - centralSize - 20);
    const windowLength = archiveSize - windowStart;
    const window = windowStart >= tailStart
      ? tail.subarray(windowStart - tailStart)
      : readAt(fd, windowStart, windowLength, filename);
    const directory = parseCentralDirectory(window, filename, failWith('central-directory'), windowStart);
    const declared = directory.entries;
    const prefixBytes = directory.prefixBytes;
    const centralStart = eocdAbsolute - centralSize;
    enforceDeclaredLimits(declared, limits, filename, failWith('declared-limits'));
    for (const entry of declared) {
      safeEntryName(entry.name);
      if (entry.isSymlink || isSymlinkEntry(entry.externalAttributes >>> 16)) {
        throw new PackRefusal('symlink', symlinkEntryMessage(filename, entry.name));
      }
    }
    const pendingEntries: Array<CentralDirectoryEntry & { target: string }> = [];
    let manifestFound = false;
    for (const entry of declared) {
      if ((entry.flags & 0x0001) !== 0) {
        throw new PackRefusal('encrypted', `${filename}: not a readable zip archive: Encrypted zip are not supported`);
      }
      const directoryEntry = isDirectoryEntry(entry);
      if (!directoryEntry && entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new PackRefusal(
          'compression-method',
          `${filename}: not a readable zip archive: Corrupted zip : compression ${entry.compressionMethod} unknown (inner file : ${entry.name})`,
        );
      }
      if (!directoryEntry && (entry.name === 'pack.json' || entry.name === './pack.json')) manifestFound = true;
      if (!directoryEntry) pendingEntries.push({ ...entry, target: path.join(outDir, ...entry.name.split('/')) });
    }
    if (!manifestFound) {
      throw new PackRefusal('missing-manifest', missingManifestMessage(filename));
    }

    const files: StreamEntry[] = [];
    for (const entry of pendingEntries) {
      if (!ensureContained(outDir, entry.target)) {
        throw new PackRefusal(
          'containment',
          `${filename}: unsafe archive entry path ${JSON.stringify(entry.name)} escapes the extraction root`,
        );
      }
      const range = localHeaderDataRange(fd, entry, prefixBytes, archiveSize, centralStart, filename);
      files.push({ ...entry, ...range });
    }

    let totalUncompressed = 0;
    fs.mkdirSync(outDir, { recursive: true });
    try {
      for (const entry of files) {
        fs.mkdirSync(path.dirname(entry.target), { recursive: true });
        await streamEntry(
          fd,
          entry,
          filename,
          limits,
          () => totalUncompressed,
          (bytes) => { totalUncompressed += bytes; },
        );
      }
    } catch (error) {
      removePartialOutput(outDir);
      if (error instanceof PackRefusal) throw error;
      throw new PackRefusal(
        'extraction-failed',
        `${filename}: extraction failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Empty the out dir after a failed extraction (best effort; the parent
 *  removes the whole workspace regardless). */
function removePartialOutput(outDir: string): void {
  try {
    for (const name of fs.readdirSync(outDir)) {
      fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
    }
  } catch {
    // the parent's workspace cleanup owns the rest
  }
}

/** The utility-process parent port (Electron), when this is a utility process. */
function parentPort(): { postMessage(message: unknown): void } | null {
  const port = (process as unknown as { parentPort?: { postMessage(message: unknown): void } | null }).parentPort;
  return port !== undefined && port !== null && typeof port.postMessage === 'function' ? port : null;
}

/**
 * Deliver the ONE report over the IPC channel and resolve once it is handed
 * off (parentPort.postMessage is synchronous; Node's process.send is
 * asynchronous, so its callback gates the caller's exit). With no IPC
 * channel at all (a manual run) the report goes to stdout.
 */
function emit(report: Record<string, unknown>, channel?: { postMessage(message: unknown): void }): Promise<void> {
  if (channel !== undefined) {
    channel.postMessage(report);
    return Promise.resolve();
  }
  const port = parentPort();
  if (port !== null) {
    port.postMessage(report);
    return Promise.resolve();
  }
  if (typeof process.send === 'function') {
    return new Promise((resolve) => {
      process.send?.(report, undefined, undefined, () => resolve());
    });
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return Promise.resolve();
}

/**
 * The child entry. argv is exactly [absZipPath, absOutDir, filename,
 * limitsJson]; any other shape is a prefixed protocol failure (exit 1).
 * Returns the process exit code (0 success, 1 failure) after the report has
 * been handed off.
 */
export async function runPackChildMain(
  argv: string[],
  channel?: { postMessage(message: unknown): void },
): Promise<number> {
  if (argv.length !== 4 || argv.some((arg) => typeof arg !== 'string' || arg.length === 0)) {
    await emit(
      {
        ok: false,
        code: 'bad-argv',
        error: `${PACK_WORKER_ERROR_PREFIX}expected argv [absZipPath, absOutDir, filename, limitsJson], got ${argv.length} argument(s)`,
      },
      channel,
    );
    return 1;
  }
  const [zipPath, outDir, filename, limitsJson] = argv as [string, string, string, string];
  if (!path.isAbsolute(zipPath) || !path.isAbsolute(outDir)) {
    await emit(
      { ok: false, code: 'bad-argv', error: `${PACK_WORKER_ERROR_PREFIX}the archive and output paths must be absolute` },
      channel,
    );
    return 1;
  }
  const limits = parseLimits(limitsJson);
  if (limits === null) {
    await emit(
      { ok: false, code: 'bad-argv', error: `${PACK_WORKER_ERROR_PREFIX}the limits argument is not a valid limits object` },
      channel,
    );
    return 1;
  }
  try {
    await extractInto(zipPath, outDir, filename, limits);
    // The success report names EXACTLY the out dir the parent passed.
    await emit({ ok: true, dir: outDir }, channel);
    return 0;
  } catch (error) {
    if (error instanceof PackRefusal) {
      await emit({ ok: false, code: error.code, error: error.message }, channel);
      return 1;
    }
    await emit(
      {
        ok: false,
        code: 'internal',
        error: `${PACK_WORKER_ERROR_PREFIX}pack extraction failed: ${error instanceof Error ? error.message : String(error)}`,
      },
      channel,
    );
    return 1;
  }
}

/**
 * Self-run ONLY as the process entry (importing this module from a spec must
 * be side-effect-free). Two entry shapes: an Electron utility process
 * (process.parentPort is present only there) or a forked/spawned node child
 * (argv[1] is this script) — the xlsx-worker-child rule.
 */
function isProcessEntry(): boolean {
  if (parentPort() !== null) return true;
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry);
  } catch {
    return false;
  }
}

/**
 * The argv handed to this child by the parent, minus this script's own entry:
 * a forked node child sees [execPath, thisScript, ...args]; an Electron
 * utility process may or may not carry the module path in argv. Mirrors
 * xlsx-worker-child's childArgs.
 */
function childArgs(): string[] {
  let self: string;
  try {
    self = path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return process.argv.slice(1);
  }
  const idx = process.argv.findIndex((arg, i) => {
    if (i === 0) return false;
    try {
      return path.resolve(arg).toLowerCase() === self;
    } catch {
      return false;
    }
  });
  return idx >= 0 ? process.argv.slice(idx + 1) : process.argv.slice(1);
}

if (isProcessEntry()) {
  // Exit explicitly once the report is handed off: an Electron utility
  // process's parentPort keeps the event loop alive, and the parent settles
  // ON EXIT.
  void runPackChildMain(childArgs())
    .then((code) => process.exit(code))
    .catch(async (err: unknown) => {
      await emit({
        ok: false,
        code: 'crash',
        error: `${PACK_WORKER_ERROR_PREFIX}child crashed: ${err instanceof Error ? err.message : String(err)}`,
      });
      process.exit(1);
    });
}
