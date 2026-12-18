import { createPrivateKey, sign } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const FEED_LIMIT = 5 * 1024 * 1024;
const KEY_LIMIT = 64 * 1024;
const SIGNATURE_LIMIT = 4096;
const MESSAGE_PREFIX = Buffer.from('TrainingApp pack feed v1\n', 'ascii');
const USAGE = 'Usage: node scripts/sign-pack-feed.mjs --feed <pack-feed.json> --private-key <ed25519-private.pem> --key-id <trusted-key-id> [--out <pack-feed.json.sig>]';

function readBoundedFile(path, limit, label) {
  if (!statSync(path).isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size < 1 || info.size > limit) {
      throw new Error(`${label} must be a regular file containing 1 to ${limit} bytes`);
    }
    // Read one extra byte to detect growth without reading past the cap.
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size) throw new Error(`${label} changed while it was being read`);
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function main() {
  const { values, tokens } = parseArgs({
    options: {
      feed: { type: 'string' },
      'private-key': { type: 'string' },
      'key-id': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
    tokens: true,
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const optionNames = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (new Set(optionNames).size !== optionNames.length) throw new Error('Specify each option once.');
  const feed = values.feed;
  const keyPath = values['private-key'];
  const keyId = values['key-id'];
  if (!feed || !keyPath || !keyId || [...keyId].length > 200 || values.out === '') {
    throw new Error('Supply the feed, private key, and a trusted key ID of 1 to 200 characters.');
  }

  const feedBytes = readBoundedFile(feed, FEED_LIMIT, 'Feed');
  const key = createPrivateKey(readBoundedFile(keyPath, KEY_LIMIT, 'Private key'));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Private key must be Ed25519.');

  const signature = sign(null, Buffer.concat([MESSAGE_PREFIX, feedBytes]), key);
  const output = values.out ?? `${feed}.sig`;
  const companion = JSON.stringify({
    algorithm: 'ed25519',
    key_id: keyId,
    value: signature.toString('base64'),
  }) + '\n';
  if (Buffer.byteLength(companion) > SIGNATURE_LIMIT) {
    throw new Error(`Signature companion exceeds ${SIGNATURE_LIMIT} bytes.`);
  }
  writeFileSync(output, companion, { encoding: 'utf8', flag: 'wx' });
  console.log(output);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exitCode = 1;
}
