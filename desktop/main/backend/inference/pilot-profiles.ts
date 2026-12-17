// Desktop pilot #462. Also consumed directly by the offline stager.
// Keep this module free of runtime dependencies on the native binding.
export const PILOT_PROFILES = {
  quality: {
    id: 'medgemma-2-e4b-it', label: 'MedGemma 2 E4B IT', revision: 'medgemma2-e4b-v2',
    architecture: 'gemma4', name: 'medgemma-2-E4B-it',
    bytes: 5648984352, sha256: 'dd1faa93f7ad4c163101340870d38a33d16d1006701290d96fc515fe5341da6f',
    generation: { maxTokens: 1024, temperature: 1 },
    sampler: { topP: 0.95, topK: 64, minP: 0, repeatPenalty: false },
  },
  fast: {
    id: 'voltron-1.4-mini', label: 'Voltron 1.4 Mini', revision: 'voltron14-mini-v1',
    architecture: 'lfm3', name: 'Voltron 1.4 Mini',
    bytes: 1247083840, sha256: '9ef7408c4b362cf51e25c8bec592a5246ad7d7d04f31e08dcd50b25e007b1f37',
    generation: { maxTokens: 384, temperature: 0 },
    sampler: { repeatPenalty: false },
  },
} as const;

export type PilotTier = keyof typeof PILOT_PROFILES;

export function pilotAt(file: string): PilotTier | undefined {
  const suffix = file.replaceAll('\\', '/').toLowerCase().split('/').slice(-2).join('/');
  return (['quality', 'fast'] as const).find(tier => suffix === PILOT_PROFILES[tier].id + '/model.gguf');
}

export function identifyPilot(metadata: { architecture?: unknown; name?: unknown; file_type?: unknown }) {
  return (['quality', 'fast'] as const).find(tier => {
    const model = PILOT_PROFILES[tier];
    return metadata.architecture === model.architecture && metadata.name === model.name && metadata.file_type === 15;
  });
}

export const SHORT_SUFFIX = ' Find the exact matching entry. Read each table row separately and match values to their column labels. An em dash in a table represents an empty cell. For comparisons check both rows. Return just the requested value or short answer, then cite the supporting passage numbers, e.g. Blue [2] or 3 [1][2]. If the excerpts do not establish the answer, reply only NOT FOUND.';

// Accept only explicit, standalone four-option quizzes. Context-dependent
// questions still need the usual document and conversation handling.
export function letterQuiz(question: string): boolean {
  return /\b(?:one|single) letter\b/i.test(question) &&
    /\b(?:only|exactly|nothing else)\b/i.test(question) &&
    !/\b(?:manual|passage|document|guide|handout|slide|excerpt|table|above|attached|according to|explain|justify|cite|my patient)\b/i.test(question) &&
    [...question.matchAll(/^[ \t]*([A-Z])[.)][ \t]+\S/gm)].map(m => m[1]).join('') === 'ABCD';
}

// Scope the benchmark format to direct lookups. Procedural, instructional,
// conversational and long-form prompts retain the normal answer budget.
export function isShortLookup(question: string): boolean {
  const q = question.trim();
  if (/^(?:what(?:'s| is) your (?:name|purpose)|who are you)\b/i.test(q)) return false;
  if (q.length > 320 || /\?.*\?/s.test(q)) return false;
  if (/\b(?:explain|describe|compare|why|steps?|procedures?(?!\s+label)|instructions?(?!\?)|lessons?|tutorial|summary|summarize|examples?|detail(?:ed)?|walkthrough|training plan|differences?|help|understand|quiz(?:zes)?|exercises?|learn|teach|write|draft|discuss|overview|recommend|ideas?|suggest|outline)\b/i.test(q)) return false;
  if (/^for\b[^?]{1,170},\s*(?:is|are|does|what|which)\b/i.test(q)) return true;
  return /^(?:what|which|when|where|who|whose|how (?:many|much|long|often)|is|are|does|do|was|were)\b/i.test(q)
    && !/^(?:what|which) (?:can|could|should|would) (?:i|we|you)\b/i.test(q);
}

export function pilotSampler(tier: PilotTier, overrides: { maxTokens?: number; temperature?: number }) {
  const { generation, sampler } = PILOT_PROFILES[tier];
  return { ...sampler, maxTokens: overrides.maxTokens ?? generation.maxTokens,
    temperature: overrides.temperature ?? generation.temperature };
}

// The model may split markers across callbacks. Never release an incomplete
// thought block or a partial opening marker to a streamed answer.
export function visibleAnswer(raw: string): string {
  const text = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)|<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi, '');
  const cleaned = text.replace(/<\/think>|<channel\|>/gi, '');
  const tail = cleaned.slice(cleaned.lastIndexOf('<'));
  const partial = tail.startsWith('<') && ['<think>', '<|channel>thought', '</think>', '<channel|>']
    .some(marker => marker.startsWith(tail.toLowerCase()));
  return (partial ? cleaned.slice(0, -tail.length) : cleaned).trim();
}

export function checkedLookup(text: string, count: number): number[] | null {
  // Accept a final punctuation mark, but no claim after the references.
  if (!/\[\d+(?:\s*,\s*\d+)*\]\s*[.!?]?\s*$/.test(text)) return null;
  const refs = new Set<number>();
  const body = text.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (_, list: string) => {
    for (const n of list.split(',')) refs.add(Number(n));
    return '';
  });
  if (!/[\p{L}\p{N}]/u.test(body) || /[[\]]/.test(body) ||
      /\b(?:not found|(?:do not|don['’]t|cannot|can['’]t) (?:know|answer|tell|determine|verify|confirm)|not sure|unable to (?:answer|determine)|not (?:specified|stated|provided|mentioned|available)|does not (?:contain|provide|state|mention|include)|insufficient (?:context|information)|cannot be determined)\b/i.test(body) ||
      refs.size === 0 || [...refs].some(n => n < 1 || n > count)) return null;
  return [...refs].sort((a, b) => a - b);
}
