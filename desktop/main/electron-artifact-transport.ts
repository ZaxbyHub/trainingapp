import { net, session as electronSession } from 'electron';
import type { Readable } from 'node:stream';
import { createArtifactFileWatchdog, MAX_PACK_ARTIFACT_FILE_BYTES, stageArtifactStreamToFile } from './update-checker.js';

const MAX_REDIRECTS = 3;
type ArtifactResponse = Electron.IncomingMessage & Readable;

function isArtifactUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** Use Chromium's network service for signed artifact bytes in the desktop app. */
export async function downloadArtifactFileWithElectron(
  url: string,
  expectedBytes: number,
  destination: string,
  artifactSession?: Electron.Session,
): Promise<void> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_PACK_ARTIFACT_FILE_BYTES) {
    throw new Error(`feed-declared artifact size exceeds the ${MAX_PACK_ARTIFACT_FILE_BYTES} byte cap`);
  }
  if (!isArtifactUrl(url)) throw new Error('refusing to download a non-HTTPS artifact URL');

  const request = net.request({
    method: 'GET',
    url,
    session: artifactSession ?? electronSession.fromPartition('pack-artifact-download', { cache: false }),
    credentials: 'omit',
    redirect: 'manual',
    cache: 'no-store',
    bypassCustomProtocolHandlers: true,
  });
  const watchdog = createArtifactFileWatchdog(expectedBytes);
  let activeResponse: ArtifactResponse | undefined;
  let completed = false;
  const cancel = (): void => {
    activeResponse?.destroy();
    request.abort();
  };
  watchdog.signal.addEventListener('abort', cancel, { once: true });
  try {
    const response = await new Promise<ArtifactResponse>((resolve, reject) => {
      let redirects = 0;
      request.once('error', () => reject(new Error('artifact download request failed')));
      request.once('abort', () => reject(new Error('artifact download request aborted')));
      // The writable request closes after its empty GET body is sent.
      // The network response and redirects can still arrive afterward.
      request.on('redirect', (_status, method, target) => {
        redirects += 1;
        if (method !== 'GET' || !isArtifactUrl(target) || redirects > MAX_REDIRECTS) {
          reject(new Error('artifact download refused an invalid or excessive redirect'));
          request.abort();
          return;
        }
        request.followRedirect();
      });
      request.once('response', (incoming) => {
        const body = incoming as ArtifactResponse;
        activeResponse = body;
        // A failure before staging attaches its pipeline still leaves a destroyed stream.
        body.once('error', () => {});
        resolve(body);
      });
      request.end();
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`artifact download answered HTTP ${response.statusCode}`);
    }
    // Chromium delivers decoded data, while Content-Length may still describe the wire bytes.
    const header = response.headers['content-encoding'];
    const encodings = Array.isArray(header) ? header.join(',') : header;
    const encoded = encodings?.split(',').some((value) => value.trim().toLowerCase() !== 'identity');
    await stageArtifactStreamToFile(
      response,
      expectedBytes,
      destination,
      watchdog.signal,
      encoded ? undefined : response.headers['content-length'],
      watchdog.progress,
    );
    completed = true;
  } catch (error) {
    if (watchdog.signal.aborted) throw new Error('artifact download timed out');
    throw error;
  } finally {
    watchdog.signal.removeEventListener('abort', cancel);
    if (!completed) cancel();
    watchdog.dispose();
    activeResponse = undefined;
  }
}
