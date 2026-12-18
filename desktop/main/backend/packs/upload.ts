import Busboy from 'busboy';
import type { IncomingMessage } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { MAX_PACK_ARCHIVE_BYTES, MAX_PACK_MULTIPART_BYTES } from './pack-size-limits.js';

export { MAX_PACK_ARCHIVE_BYTES, MAX_PACK_MULTIPART_BYTES } from './pack-size-limits.js';

export class PackUploadError extends Error {
  readonly status: 400 | 413 | 422;

  constructor(message: string, status: 400 | 413 | 422 = 400) {
    super(message);
    this.name = 'PackUploadError';
    this.status = status;
  }
}

export interface StagedPackUpload {
  path: string;
  filename: string;
  cleanup(): Promise<void>;
}

/**
 * Parse one `file` part and spool it to a private temp file. The parser and
 * file streams preserve backpressure; request-level failures leave the
 * IncomingMessage available to the HTTP handler so it can send a status.
 */
export async function stagePackUpload(
  request: IncomingMessage,
  contentType: string,
): Promise<StagedPackUpload> {
  if (request.aborted) throw new PackUploadError('pack upload was interrupted');
  let requestInterrupted = false;
  let stopParsing: ((error: PackUploadError) => void) | null = null;
  const onRequestInterrupted = (): void => {
    requestInterrupted = true;
    stopParsing?.(new PackUploadError('pack upload was interrupted'));
  };
  request.once('aborted', onRequestInterrupted);
  request.once('error', onRequestInterrupted);

  let workspace: string;
  try {
    workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pack-upload-'));
  } catch {
    request.off('aborted', onRequestInterrupted);
    request.off('error', onRequestInterrupted);
    throw new PackUploadError('could not create pack upload staging', 400);
  }

  const archivePath = path.join(workspace, 'archive.zip');
  let cleaned = false;
  const pending = { file: null as Promise<void> | null };
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    try {
      await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      console.warn('[trainingapp-backend] could not remove pack upload staging files');
    }
  };

  try {
    const parser = Busboy({
      headers: { 'content-type': contentType },
      limits: {
        fileSize: MAX_PACK_ARCHIVE_BYTES + 1,
        files: 1,
        fields: 0,
        parts: 2,
        headerPairs: 32,
      },
    });
    let partCount = 0;
    let filename: string | null = null;
    let fileTruncated = false;
    let parserFailure: PackUploadError | null = null;

    const fail = (error: PackUploadError): void => {
      parserFailure ??= error;
    };

    parser.on('file', (fieldName, file, info) => {
      partCount += 1;
      const discard = (error: PackUploadError): void => {
        fail(error);
        // Busboy can fail an active part when the enclosing request stops.
        file.on('error', () => undefined);
        file.resume();
      };
      const suppliedName = info.filename;
      if (partCount !== 1 || fieldName !== 'file' || typeof suppliedName !== 'string' || suppliedName.length === 0) {
        discard(new PackUploadError('multipart pack upload must contain exactly one named `file` part'));
        return;
      }
      const safeName = path.basename(suppliedName.replaceAll('\\', '/'));
      if (!safeName.toLowerCase().endsWith('.zip')) {
        discard(new PackUploadError('pack install accepts .zip archives only', 400));
        return;
      }
      filename = safeName;
      file.once('limit', () => {
        fileTruncated = true;
        fail(new PackUploadError(`pack archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte upload cap`, 413));
      });
      pending.file = streamPipeline(file, fs.createWriteStream(archivePath, { flags: 'wx' })).catch(() => {
        const error = new PackUploadError('could not stage pack archive');
        fail(error);
        stopParsing?.(parserFailure ?? error);
      });
    });
    parser.on('field', () => {
      partCount += 1;
      fail(new PackUploadError('multipart pack upload does not accept metadata fields'));
    });
    parser.on('filesLimit', () => fail(new PackUploadError('multipart pack upload accepts one file only')));
    parser.on('fieldsLimit', () => fail(new PackUploadError('multipart pack upload does not accept metadata fields')));
    parser.on('partsLimit', () => fail(new PackUploadError('multipart pack upload accepts one part only')));

    let totalBytes = 0;
    const totalLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_PACK_MULTIPART_BYTES) {
          callback(new PackUploadError(`multipart pack request exceeds the ${MAX_PACK_MULTIPART_BYTES} byte request cap`, 413));
          return;
        }
        callback(null, chunk);
      },
    });

    const parseDone = new Promise<void>((resolve, reject) => {
      const stop = (error: PackUploadError): void => {
        if (stopParsing === null) return;
        stopParsing = null;
        request.unpipe(totalLimit);
        totalLimit.unpipe(parser);
        request.pause();
        parser.destroy();
        reject(error);
      };
      stopParsing = stop;
      parser.once('close', resolve);
      parser.on('error', () => stop(new PackUploadError('malformed multipart pack upload')));
      totalLimit.once('error', (error: unknown) => {
        stop(error instanceof PackUploadError ? error : new PackUploadError('multipart request exceeds its size cap', 413));
      });
      if (requestInterrupted || request.aborted) {
        stop(new PackUploadError('pack upload was interrupted'));
      } else {
        request.pipe(totalLimit).pipe(parser);
      }
    });
    await parseDone;
    if (pending.file !== null) await pending.file;
    if (parserFailure !== null) throw parserFailure;
    if (fileTruncated) throw new PackUploadError(`pack archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte upload cap`, 413);
    if (partCount !== 1 || filename === null || pending.file === null) {
      throw new PackUploadError('multipart pack upload must contain exactly one named `file` part');
    }
    const stat = await fs.promises.stat(archivePath);
    if (!stat.isFile() || stat.size > MAX_PACK_ARCHIVE_BYTES) {
      throw new PackUploadError(`pack archive exceeds the ${MAX_PACK_ARCHIVE_BYTES} byte upload cap`, 413);
    }
    return { path: archivePath, filename, cleanup };
  } catch (error) {
    await pending.file?.catch(() => undefined);
    await cleanup();
    if (error instanceof PackUploadError) throw error;
    throw new PackUploadError('pack upload failed');
  } finally {
    request.off('aborted', onRequestInterrupted);
    request.off('error', onRequestInterrupted);
  }
}
