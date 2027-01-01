import { createPrivateKey, sign } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const FEED_LIMIT = 5 * 1024 * 1024;
const KEY_LIMIT = 64 * 1024;
const SIGNATURE_LIMIT = 4096;
const MESSAGE_PREFIX = Buffer.from('TrainingApp pack feed v1\n', 'ascii');
const USAGE = `Usage:
  node scripts/sign-pack-feed.mjs --feed <pack-feed.json> --private-key <ed25519-private.pem> --key-id <trusted-key-id> [--out <pack-feed.json.sig>]
  node scripts/sign-pack-feed.mjs --draft <draft.json> --packs <directory> --private-key <ed25519-private.pem> --key-id <trusted-key-id> --out <pack-feed.json>

Use Node 24 and keep the private key offline. --feed signs an existing feed's
exact bytes and requires only this script.

For --draft, provision the locked desktop dependencies and use the same ZIPs
as assemble-pack-feed.mjs. Review IDs, versions, publication dates, supersedes,
HTTPS destinations, sizes and digests before signing. Each root pack.json and
each feed must fit in 5 MiB. No command publishes files. Use fresh paths in
private staging. A crash can leave a partial pair, so inspect both the final
feed and its .sig before publishing them together.`;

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

function signature(message, key, keyId) {
  return {
    algorithm: 'ed25519',
    key_id: keyId,
    value: sign(null, message, key).toString('base64'),
  };
}

async function main() {
  const { values, tokens } = parseArgs({
    options: {
      feed: { type: 'string' },
      draft: { type: 'string' },
      packs: { type: 'string' },
      'private-key': { type: 'string' },
      'key-id': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
    tokens: true,
  });
  const optionNames = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (new Set(optionNames).size !== optionNames.length) throw new Error('Specify each option once.');
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const { feed, draft, packs, out } = values;
  const keyPath = values['private-key'];
  const keyId = values['key-id'];
  if (!keyPath || !keyId || [...keyId].length > 200 || out === '') {
    throw new Error('Supply the private key and a trusted key ID of 1 to 200 characters.');
  }

  let publisher;
  let document;
  let feedBytes;
  if (draft !== undefined) {
    if (feed !== undefined || !draft || !packs || !out) {
      throw new Error('Use --draft with --packs and --out only, without --feed.');
    }
    // Standalone --feed does not need the checkout or Desktop dependencies.
    publisher = await import('./pack-feed.mjs');
    document = await publisher.reviewDraft(readBoundedFile(draft, FEED_LIMIT, 'Draft'), packs);
  } else {
    if (!feed || packs !== undefined) throw new Error('Supply --feed without --packs, or use --draft.');
    feedBytes = readBoundedFile(feed, FEED_LIMIT, 'Feed');
  }

  // Review the complete input before opening the offline key.
  const key = createPrivateKey(readBoundedFile(keyPath, KEY_LIMIT, 'Private key'));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Private key must be Ed25519.');
  if (document) {
    for (const pack of document.packs) {
      for (const item of pack.versions) {
        item.signature = signature(Buffer.from(item.sha256, 'utf8'), key, keyId);
      }
    }
    feedBytes = publisher.formatFeed(document, true);
  }

  const detached = signature(Buffer.concat([MESSAGE_PREFIX, feedBytes]), key, keyId);
  const companion = Buffer.from(JSON.stringify(detached) + '\n');
  if (companion.length > SIGNATURE_LIMIT) {
    throw new Error(`Signature companion exceeds ${SIGNATURE_LIMIT} bytes.`);
  }
  if (document) {
    publisher.writeNewFiles([[out, feedBytes], [`${out}.sig`, companion]]);
    console.log(out);
    console.log(`${out}.sig`);
  } else {
    const output = out ?? `${feed}.sig`;
    writeFileSync(output, companion, { flag: 'wx' });
    console.log(output);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exitCode = 1;
}
