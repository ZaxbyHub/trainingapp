/** Commits renderer localStorage to disk soon after each write. */

export const STORAGE_FLUSH_INTERVAL_MS = 1000;

/**
 * Chromium delays localStorage commits by up to minutes, but IndexedDB rows
 * reach disk at once. The key for the encrypted conversations is in
 * localStorage. If the process dies between the two, the rows stay without
 * their key and chat fails closed for that profile. Without pending writes a
 * flush does nothing.
 */
export function startStorageFlush(
  target: { flushStorageData(): void },
  intervalMs: number = STORAGE_FLUSH_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => target.flushStorageData(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
