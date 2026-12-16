import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readPackFeedFiles, runUpdateCheck, signatureUrlForFeed, verifyPackFeedSignature } from '../../main/update-checker.js';
import type { PackFeedDocument, TrustedKey } from '../../main/update-checker.js';

const FEED_DOMAIN = Buffer.from('TrainingApp pack feed v1\n', 'ascii');

function signedFeed() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyId = 'throwaway-c2-feed-key';
  const sha256 = '1'.repeat(64);
  const feed: PackFeedDocument = {
    schema_version: 1,
    packs: [{
      pack_id: 'signed-feed-pack',
      versions: [{
        version: '2.0.0',
        published_at: '2026-12-16T12:00:00Z',
        sha256,
        size_bytes: 1,
        download_url: 'https://updates.example.test/signed-feed-pack.zip',
        signature: {
          algorithm: 'ed25519',
          key_id: keyId,
          value: sign(null, Buffer.from(sha256, 'utf8'), privateKey).toString('base64'),
        },
      }],
    }],
  };
  const feedBytes = Buffer.from(JSON.stringify(feed), 'utf8');
  const signature = sign(null, Buffer.concat([FEED_DOMAIN, feedBytes]), privateKey);
  const signatureBytes = Buffer.from(JSON.stringify({
    algorithm: 'ed25519',
    key_id: keyId,
    value: signature.toString('base64'),
  }), 'utf8');
  const trustedKeys: ReadonlyArray<TrustedKey> = [{
    key_id: keyId,
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }];
  return { feedBytes, signatureBytes, trustedKeys };
}

describe('C2 complete update-feed signature', () => {
  it('selects an ordinary update only after verifying the detached signature over exact feed bytes', async () => {
    const signed = signedFeed();
    const outcome = await runUpdateCheck(
      { optIn: true, feedUrl: 'https://updates.example.test/pack-feed.json?channel=stable' },
      [{ packId: 'signed-feed-pack', version: '1.0.0' }],
      { fetchFeed: async () => signed },
      signed.trustedKeys,
    );

    expect(outcome).toMatchObject({ skipped: false, candidates: [{ packId: 'signed-feed-pack', availableVersion: '2.0.0' }], refused: [] });
  });

  it('refuses changed feed bytes before schema validation or candidate selection', async () => {
    const signed = signedFeed();
    const changed = { ...signed, feedBytes: Buffer.concat([signed.feedBytes, Buffer.from('\n')]) };
    const outcome = await runUpdateCheck(
      { optIn: true },
      [{ packId: 'signed-feed-pack', version: '1.0.0' }],
      { fetchFeed: async () => changed },
      signed.trustedKeys,
    );

    expect(outcome.skipped).toBe(false);
    if (outcome.skipped) return;
    expect(outcome.error).toMatch(/feed signature verification failed/i);
    expect(outcome.candidates).toEqual([]);
    expect(outcome).not.toHaveProperty('feed');
  });

  it('derives the companion from the configured URL while keeping query and dropping fragment', () => {
    expect(signatureUrlForFeed('https://updates.example.test/releases/pack-feed.json?channel=stable#preview'))
      .toBe('https://updates.example.test/releases/pack-feed.json.sig?channel=stable');
  });

  it('signs exact file bytes with the offline publisher CLI and verifies them with the Desktop verifier', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keyId = 'throwaway-c2-cli-key';
    const feedBytes = Buffer.from('{"schema_version":1,"packs":[]}\n', 'utf8');
    const directory = mkdtempSync(join(tmpdir(), 'trainingapp-feed-signer-'));
    const feedPath = join(directory, 'pack-feed.json');
    const privateKeyPath = join(directory, 'throwaway-private.pem');
    const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const signerPath = join(repositoryRoot, 'scripts', 'sign-pack-feed.mjs');

    try {
      writeFileSync(feedPath, feedBytes);
      writeFileSync(privateKeyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
      const result = spawnSync(process.execPath, [
        signerPath,
        '--feed', feedPath,
        '--private-key', privateKeyPath,
        '--key-id', keyId,
      ], { cwd: repositoryRoot, timeout: 10_000, maxBuffer: 4096, windowsHide: true, encoding: 'utf8' });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const pair = readPackFeedFiles(feedPath);
      expect(pair.feedBytes).toEqual(feedBytes);
      expect(verifyPackFeedSignature(
        pair.feedBytes,
        pair.signatureBytes,
        [{ key_id: keyId, public_key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }],
      )).toMatchObject({ ok: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
