/** Commits renderer localStorage to disk soon after each write. */

export const STORAGE_FLUSH_INTERVAL_MS = 1000;

/**
 * Chromium can delay localStorage commits by a minute or more, but IndexedDB
 * rows are committed much sooner. localStorage holds the key for the encrypted
 * conversations: if the process dies in between, the rows stay without their
 * key and chat fails closed for that profile. This narrows the gap to about
 * one interval. Without pending writes a flush writes nothing.
 */
export function startStorageFlush(
  target: { flushStorageData(): void },
  intervalMs: number = STORAGE_FLUSH_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => target.flushStorageData(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
