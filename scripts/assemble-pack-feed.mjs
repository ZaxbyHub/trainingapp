import { parseArgs } from 'node:util';
import { assemble, formatFeed, writeNewFiles } from './pack-feed.mjs';

const USAGE = `Usage: node scripts/assemble-pack-feed.mjs --packs <directory> --base-url <https-directory> --generated-at <date-time> [--published-at <date-time>] --out <draft.json>

Use Node 24 with the locked desktop dependencies installed. Provide RFC 3339 dates.
Each top-level .zip file (case-insensitive) must be a completed pack up to 512 MiB
with a root pack.json up to 5 MiB. The base URL must omit credentials, query and
fragment. By default each entry uses its manifest date. --published-at sets one
publication date for all entries.

Review the draft's pack IDs, versions, dates, supersedes, destinations, sizes
and SHA-256 digests. Keep the ZIPs unchanged. Use sign-pack-feed.mjs --draft
offline to create the feed and its .sig in private staging. Publish neither
file until both are complete. This command never uploads or signs anything.`;

async function main() {
  const { values, tokens } = parseArgs({
    options: {
      packs: { type: 'string' },
      'base-url': { type: 'string' },
      'generated-at': { type: 'string' },
      'published-at': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
    tokens: true,
  });
  const names = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (new Set(names).size !== names.length) throw new Error('Specify each option once.');
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.packs || !values['base-url'] || !values['generated-at'] || !values.out) {
    throw new Error('Supply the pack directory, base URL, generation date and output path.');
  }

  const draft = await assemble({
    packs: values.packs,
    baseUrl: values['base-url'],
    generatedAt: values['generated-at'],
    publishedAt: values['published-at'],
  });
  writeNewFiles([[values.out, formatFeed(draft, false)]]);
  console.log(values.out);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exitCode = 1;
}
