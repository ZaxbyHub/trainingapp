// @vitest-environment node
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runUpdateCheck, verifyFeedEntrySignature, type PackFeedDocument } from '../pack-update-browser';

const FEED_DOMAIN = Buffer.from('TrainingApp pack feed v1\n', 'ascii');

function signedFeedBytes(feed: unknown, privateKey: KeyObject, keyId: string) {
  const feedBytes = Buffer.from(JSON.stringify(feed), 'utf8');
  const signatureBytes = Buffer.from(JSON.stringify({
    algorithm: 'ed25519',
    key_id: keyId,
    value: sign(null, Buffer.concat([FEED_DOMAIN, feedBytes]), privateKey).toString('base64'),
  }), 'utf8');
  return { feedBytes, signatureBytes };
}

function signedFeedEntry() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const digest = '0'.repeat(64);
  const signature = {
    algorithm: 'ed25519',
    key_id: 'signature-bounds-key',
    value: sign(null, Buffer.from(digest, 'utf8'), privateKey).toString('base64'),
  };
  const entry = { sha256: digest, signature } as Parameters<typeof verifyFeedEntrySignature>[0];
  const trustedKeys = [
    {
      key_id: signature.key_id,
      public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    },
  ] as Parameters<typeof verifyFeedEntrySignature>[1];
  return { entry, signature, trustedKeys, privateKey };
}

describe('browser update feed signature key failures', () => {
  it('records an unparseable trusted key per entry and continues scanning the feed', async () => {
    const feed = {
      schema_version: 1,
      packs: ['first-pack', 'second-pack'].map((pack_id) => ({
        pack_id,
        versions: [{
          version: '2.0.0',
          published_at: '2026-12-14T12:00:00Z',
          sha256: '0'.repeat(64),
          size_bytes: 1,
          download_url: `https://example.invalid/${pack_id}.zip`,
          signature: { algorithm: 'ed25519', key_id: 'broken-key', value: 'AAAA' },
        }],
      })),
    };
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const trustedKeys = [
      { key_id: 'feed-signing-key', public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
      { key_id: 'broken-key', public_key: '!!!!' },
    ];
    const outcome = await runUpdateCheck(
      { optIn: true, feedUrl: 'https://example.invalid/feed.json' },
      [
        { packId: 'first-pack', version: '1.0.0' },
        { packId: 'second-pack', version: '1.0.0' },
      ],
      { fetchFeed: async () => signedFeedBytes(feed, privateKey, 'feed-signing-key') },
      trustedKeys,
    );

    expect(outcome.skipped).toBe(false);
    if (outcome.skipped) return;
    expect(outcome.error).toBeUndefined();
    expect(outcome.candidates).toEqual([]);
    expect(outcome.refused.map(({ packId, version }) => ({ packId, version }))).toEqual([
      { packId: 'first-pack', version: '2.0.0' },
      { packId: 'second-pack', version: '2.0.0' },
    ]);
    expect(outcome.refused.every(({ reason }) => /not parseable as DER SPKI/.test(reason))).toBe(true);
  });
});

describe('browser update feed signature value bounds', () => {
  it('offers the latest browser-sized signed update when the newest version is oversized', async () => {
    const { signature, trustedKeys, privateKey } = signedFeedEntry();
    const entry = {
      published_at: '2026-12-14T12:00:00Z',
      sha256: '0'.repeat(64),
      download_url: 'https://example.invalid/pack.zip',
      signature,
    };
    const feed: PackFeedDocument = {
      schema_version: 1,
      packs: [{ pack_id: 'example-pack', versions: [
        { ...entry, version: '3.0.0', size_bytes: 51 * 1024 * 1024 },
        { ...entry, version: '2.0.0', size_bytes: 50 * 1024 * 1024 },
      ] }],
    };
    const outcome = await runUpdateCheck(
      { optIn: true, feedUrl: 'https://example.invalid/feed.json' },
      [{ packId: 'example-pack', version: '1.0.0' }],
      { fetchFeed: async () => signedFeedBytes(feed, privateKey, signature.key_id) },
      trustedKeys,
    );

    expect(outcome).toMatchObject({
      skipped: false,
      candidates: [{ availableVersion: '2.0.0', packId: 'example-pack' }],
      refused: [],
    });
  });

  it('accepts a valid signature at the 88-character boundary', async () => {
    const { entry, signature, trustedKeys } = signedFeedEntry();
    expect(signature.value).toHaveLength(88);
    await expect(verifyFeedEntrySignature(entry, trustedKeys)).resolves.toEqual({ ok: true });
  });

  it('refuses a canonical Base64 signature larger than the Ed25519 maximum', async () => {
    const { entry, signature, trustedKeys } = signedFeedEntry();
    expect(Buffer.from('A'.repeat(92), 'base64')).toHaveLength(69);
    const oversizedEntry = {
      ...entry,
      signature: { ...signature, value: 'A'.repeat(92) },
    } as typeof entry;
    await expect(verifyFeedEntrySignature(oversizedEntry, trustedKeys)).resolves.toEqual({
      ok: false,
      detail: 'signature value is not valid base64',
    });
  });

  it('refuses an oversized signature value before decoding', async () => {
    const { entry, signature, trustedKeys } = signedFeedEntry();
    const oversizedEntry = {
      ...entry,
      signature: { ...signature, value: 'A'.repeat(8_000_000) },
    } as typeof entry;
    await expect(verifyFeedEntrySignature(oversizedEntry, trustedKeys)).resolves.toEqual({
      ok: false,
      detail: 'signature value is not valid base64',
    });
  });
});
