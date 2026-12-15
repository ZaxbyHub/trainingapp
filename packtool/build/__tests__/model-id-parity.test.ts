import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modelIdMatches as desktopModelIdMatches } from '../../../desktop/main/backend/packs/pack-model-id.js';
import { modelIdMatches as browserModelIdMatches } from '../../../web_ui/src/lib/packs/pack-manifest.js';
import { modelIdMatches as packtoolModelIdMatches } from '../pack-json.js';

const matchers = [
  ['Desktop', desktopModelIdMatches],
  ['Browser', browserModelIdMatches],
  ['packtool', packtoolModelIdMatches],
] as const;

const parity = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../contracts/pack-schema-parity-vectors.json', import.meta.url)), 'utf8'),
) as {
  modelIdCases: Array<{ id: string; declared: string; current: string; matches: boolean }>;
};

describe('model ID canonicalization parity (#411 PC-06)', () => {
  it.each(parity.modelIdCases)('$id resolves consistently in every TypeScript runtime', ({ declared, current, matches }) => {
    for (const [runtime, modelIdMatches] of matchers) {
      expect(modelIdMatches(declared, current), runtime).toBe(matches);
    }
  });
});
