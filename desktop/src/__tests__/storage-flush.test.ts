import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_FLUSH_INTERVAL_MS, startStorageFlush } from '../../main/storage-flush.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('startStorageFlush', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes on each interval until it is stopped', () => {
    const flushStorageData = vi.fn();
    const stop = startStorageFlush({ flushStorageData });
    expect(flushStorageData).not.toHaveBeenCalled();
    vi.advanceTimersByTime(STORAGE_FLUSH_INTERVAL_MS * 3);
    expect(flushStorageData).toHaveBeenCalledTimes(3);
    stop();
    vi.advanceTimersByTime(STORAGE_FLUSH_INTERVAL_MS * 3);
    expect(flushStorageData).toHaveBeenCalledTimes(3);
  });

  it('runs on the default session before the window opens', () => {
    const source = readFileSync(path.resolve(here, '../../main/index.ts'), 'utf8');
    const start = source.indexOf('startStorageFlush(session.defaultSession);');
    expect(start).toBeGreaterThan(-1);
    expect(source.indexOf('    createMainWindow();\n  }).catch'.replace('\n', source.includes('\r\n') ? '\r\n' : '\n'))).toBeGreaterThan(start);
  });
});
