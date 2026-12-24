import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_FLUSH_INTERVAL_MS, startStorageFlush } from '../../main/storage-flush.js';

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
});
