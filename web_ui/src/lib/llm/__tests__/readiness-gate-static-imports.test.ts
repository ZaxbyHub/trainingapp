import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LLM_DIR = path.resolve(HERE, '..');
const READINESS_GATE = path.join(LLM_DIR, 'readiness-gate.ts');
const HEAVY_TARGETS = new Set([
  path.join(LLM_DIR, 'llm-factory.ts'),
  path.join(LLM_DIR, 'model-readiness.ts'),
  path.join(LLM_DIR, 'web-llm-service.ts'),
  path.join(LLM_DIR, '..', 'search', 'vector-index.ts'),
  path.join(LLM_DIR, '..', 'embeddings', 'embedding-service.ts'),
]);

function resolveRelative(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
  if (base.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function staticImportsOf(file: string): string[] {
  let source = fs.readFileSync(file, 'utf8');
  source = source.replace(/^\s*(?:import|export)\s+type\b[^;]*?from\s*['"][^'"]+['"];?/gm, '');
  const specs: string[] = [];
  const fromRe = /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(source)) !== null) specs.push(match[1] as string);
  const bareRe = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
  while ((match = bareRe.exec(source)) !== null) specs.push(match[1] as string);
  return specs;
}

describe('readiness-gate static runtime imports', () => {
  it('does not statically reach the heavy LLM or search graph', () => {
    const queue: string[][] = [[READINESS_GATE]];
    const seen = new Set<string>([READINESS_GATE]);
    const heavyPaths: string[] = [];

    while (queue.length > 0) {
      const currentPath = queue.shift() as string[];
      const current = currentPath[currentPath.length - 1] as string;
      for (const spec of staticImportsOf(current)) {
        const next = resolveRelative(current, spec);
        if (next === null) continue;
        if (HEAVY_TARGETS.has(next)) {
          heavyPaths.push([...currentPath, next].join(' -> '));
          continue;
        }
        if (seen.has(next)) continue;
        seen.add(next);
        if (seen.size > 1500) throw new Error('static import walk exceeded its visit bound');
        queue.push([...currentPath, next]);
      }
    }

    expect(heavyPaths).toEqual([]);
    expect(seen.size, 'the guard must traverse real static imports').toBeGreaterThan(1);
  });

  it('keeps heavy runtime modules behind dynamic imports', () => {
    const source = fs.readFileSync(READINESS_GATE, 'utf8');
    expect(source).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*['"][^'"]*(?:llm-factory|model-readiness|web-llm-service)['"]/m);
    expect(source).toContain("import('./llm-factory')");
    expect(source).toContain("import('./model-readiness')");
  });
});
