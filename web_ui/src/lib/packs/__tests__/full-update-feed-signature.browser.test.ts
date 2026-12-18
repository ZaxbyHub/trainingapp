// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { InstallPackResult, PackInfo } from '../../api/types';
import { BrowserUpdatesController, type BrowserUpdatesDeps } from '../pack-update-controller';
import { signatureUrlForFeed, type PackFeedDocument, type TrustedKey } from '../pack-update-browser';
import { PACK_UPDATES_STATE_KEY } from '../../storage/persisted-keys';

const FEED_DOMAIN = Buffer.from('TrainingApp pack feed v1\n', 'ascii');

function signedFeed() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyId = 'throwaway-c4-feed-key';
  const artifact = Buffer.from('ordinary test artifact');
  const sha256 = createHash('sha256').update(artifact).digest('hex');
  const feed: PackFeedDocument = {
    schema_version: 1,
    packs: [{
      pack_id: 'browser-signed-feed-pack',
      versions: [{
        version: '2.0.0',
        published_at: '2026-12-16T12:00:00Z',
        sha256,
        size_bytes: artifact.byteLength,
        download_url: 'https://updates.example.test/browser-signed-feed-pack.zip',
        signature: {
          algorithm: 'ed25519',
          key_id: keyId,
          value: sign(null, Buffer.from(sha256, 'utf8'), privateKey).toString('base64'),
        },
      }],
    }],
  };
  const feedBytes = Buffer.from(JSON.stringify(feed), 'utf8');
  const signatureBytes = Buffer.from(JSON.stringify({
    algorithm: 'ed25519',
    key_id: keyId,
    value: sign(null, Buffer.concat([FEED_DOMAIN, feedBytes]), privateKey).toString('base64'),
  }), 'utf8');
  const trustedKeys: ReadonlyArray<TrustedKey> = [{
    key_id: keyId,
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }];
  return { feedBytes, signatureBytes, trustedKeys, artifact };
}

function makeController(signed: ReturnType<typeof signedFeed>) {
  const store = new Map<string, string>([[PACK_UPDATES_STATE_KEY, JSON.stringify({
    optIn: true,
    feedUrl: 'https://updates.example.test/pack-feed.json',
  })]]);
  const downloadArtifact = vi.fn(async () => new Uint8Array(signed.artifact));
  const installedPack: PackInfo = {
    packId: 'browser-signed-feed-pack',
    version: '1.0.0',
    name: 'Browser signed feed pack',
    sourceClass: null,
    publishedAt: null,
    active: true,
    supersedes: [],
  };
  const installPack = vi.fn(async (): Promise<InstallPackResult> => ({
    packId: installedPack.packId,
    version: '2.0.0',
  }));
  const deps: BrowserUpdatesDeps = {
    manager: () => ({
      listPacks: async () => [installedPack],
      installPack,
    }),
    fetchFeed: async () => ({ feedBytes: signed.feedBytes, signatureBytes: signed.signatureBytes }),
    downloadArtifact,
    trustedKeys: () => signed.trustedKeys,
    storage: () => ({
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    }),
    airgap: false,
    now: () => new Date('2026-12-16T12:00:00Z'),
  };
  return { controller: new BrowserUpdatesController(deps), downloadArtifact, installPack };
}

describe('C4 complete browser update-feed signature', () => {
  it('publishes an ordinary update candidate only when the exact feed bytes have a trusted signature', async () => {
    const signed = signedFeed();
    const { controller } = makeController(signed);
    const result = await controller.checkForUpdates();

    expect(result.ok).toBe(true);
    expect(result.status?.candidates).toEqual([
      expect.objectContaining({ packId: 'browser-signed-feed-pack', availableVersion: '2.0.0' }),
    ]);
  });

  it('refuses a modified feed before announcing or applying an update', async () => {
    const signed = signedFeed();
    signed.feedBytes = Buffer.concat([signed.feedBytes, Buffer.from('\n')]);
    const { controller, downloadArtifact, installPack } = makeController(signed);
    const notices: Array<{ candidates: Array<{ packId: string }> }> = [];
    controller.onUpdateAvailable((status) => notices.push(status));

    const result = await controller.checkForUpdates();
    const applied = await controller.applyPackUpdate('browser-signed-feed-pack');

    expect(result.ok).toBe(false);
    expect(result.status?.error).toMatch(/feed signature verification failed/i);
    expect(result.status?.candidates).toEqual([]);
    expect(notices.every(({ candidates }) => candidates.length === 0)).toBe(true);
    expect(applied.ok).toBe(false);
    expect(downloadArtifact).not.toHaveBeenCalled();
    expect(installPack).not.toHaveBeenCalled();
  });

  it('derives the companion from the configured URL while preserving query and dropping fragment', () => {
    expect(signatureUrlForFeed('https://updates.example.test/releases/pack-feed.json?channel=stable#preview'))
      .toBe('https://updates.example.test/releases/pack-feed.json.sig?channel=stable');
  });
});
