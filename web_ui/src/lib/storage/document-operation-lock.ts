import { getStorageDbNames } from './profile';
import { withStoreLock } from './cross-tab';

/** Serialize document-index transactions. Web Locks also coordinate tabs. */
export function withDocumentOperation<T>(
  docId: string,
  work: () => Promise<T>,
  requireCrossTab = false,
): Promise<T> {
  if (requireCrossTab) {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
      return Promise.reject(new Error('Automatic search repair requires cross-tab browser locks. Reopen this app in a browser that supports Web Locks, then retry.'));
    }
    return withStoreLock(`${getStorageDbNames().documents}-document-operation-${encodeURIComponent(docId)}`, work, { lockManager: locks });
  }
  return withStoreLock(`${getStorageDbNames().documents}-document-operation-${encodeURIComponent(docId)}`, work);
}
