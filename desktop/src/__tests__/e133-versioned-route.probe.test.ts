// #133: registry-backed PLAYER routing for managed installs, with Sidecar's
// legacy literal layout and the flat packtool player contract preserved.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppFileHandler } from '../../main/protocol';

let root = '';
let packsDir = '';

beforeAll(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'e133-versioned-'));
  root = path.join(base, 'renderer-root');
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'index.html'), '<html></html>');
  packsDir = path.join(base, 'packs');
  // PackManager managed layout: <packs>/<id>/<version>/assets/player/…
  const v = path.join(packsDir, 'opmed-course', '1.0.0', 'assets', 'player');
  mkdirSync(v, { recursive: true });
  writeFileSync(path.join(v, 'story.html'), '<html>e133-versioned-story</html>');
  writeFileSync(path.join(packsDir, 'secret.txt'), 'TOP-SECRET-OUTSIDE-PACK');
});

afterAll(() => rmSync(path.dirname(root), { recursive: true, force: true }));

const handler = () => createAppFileHandler({ root, packsDir });

const handlerWithRegistry = (
  lookupInstalledPackPath: (packId: string, version: string) => string | null,
) => createAppFileHandler({ root, packsDir, lookupInstalledPackPath });

describe('versioned managed layout for the player route (#133)', () => {
  it('keeps the legacy literal version route when no main store lookup is available', async () => {
    const res = await handler()(new Request('app://training/opmed-course/1.0.0/story.html'));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('e133-versioned-story');
  });

  it('resolves a committed generated install path by the exact requested id and version', async () => {
    const generation = path.join(packsDir, 'opmed-course', '1.0.0.generation-a1b2');
    const player = path.join(generation, 'assets', 'player');
    mkdirSync(player, { recursive: true });
    writeFileSync(path.join(player, 'story.html'), '<html>registry-generation</html>');
    const lookupInstalledPackPath = vi.fn((packId: string, version: string) => {
      expect(packId).toBe('opmed-course');
      expect(version).toBe('1.0.0');
      return generation;
    });

    const res = await handlerWithRegistry(lookupInstalledPackPath)(
      new Request('app://training/opmed-course/1.0.0/story.html'),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('registry-generation');
    expect(lookupInstalledPackPath).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to a stale literal path when the registry has no exact row', async () => {
    const res = await handlerWithRegistry(() => null)(
      new Request('app://training/opmed-course/1.0.0/story.html'),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('e133-versioned-story');
  });

  it('keeps the flat layout authoritative when it exists (frozen d5 contract)', async () => {
    const flat = path.join(packsDir, 'flat-pack', 'assets', 'player');
    mkdirSync(flat, { recursive: true });
    writeFileSync(path.join(flat, 'story.html'), '<html>FLAT-WINS</html>');
    const versioned = path.join(packsDir, 'flat-pack', '2.0.0', 'assets', 'player');
    mkdirSync(versioned, { recursive: true });
    writeFileSync(path.join(versioned, 'story.html'), '<html>VERSIONED-LOSES</html>');
    const generated = path.join(packsDir, 'flat-pack', '2.0.0.generation-c3d4');
    const generatedPlayer = path.join(generated, 'assets', 'player');
    mkdirSync(generatedPlayer, { recursive: true });
    writeFileSync(path.join(generatedPlayer, 'story.html'), '<html>REGISTRY-LOSES</html>');
    const flatVersionTail = path.join(flat, '2.0.0');
    mkdirSync(flatVersionTail, { recursive: true });
    writeFileSync(path.join(flatVersionTail, 'story.html'), '<html>FLAT-VERSION-TAIL-WINS</html>');
    // Flat candidate for <id>/<rest…> is assets/player/2.0.0/story.html
    // (absent) — but the d5 flat form <id>/story.html must still win:
    const d5 = await handler()(new Request('app://training/flat-pack/story.html'));
    expect(d5.status).toBe(200);
    expect(await d5.text()).toContain('FLAT-WINS');

    const lookupInstalledPackPath = vi.fn(() => generated);
    const versionedUrl = await handlerWithRegistry(lookupInstalledPackPath)(
      new Request('app://training/flat-pack/2.0.0/story.html'),
    );
    expect(versionedUrl.status).toBe(200);
    expect(await versionedUrl.text()).toContain('FLAT-VERSION-TAIL-WINS');
    expect(lookupInstalledPackPath).not.toHaveBeenCalled();
  });

  it('rejects a registry install path outside the packs root', async () => {
    const base = path.dirname(root);
    const outside = path.join(base, 'outside-install');
    const player = path.join(outside, 'assets', 'player');
    mkdirSync(player, { recursive: true });
    writeFileSync(path.join(player, 'story.html'), '<html>OUTSIDE-PACK-SECRET</html>');

    const res = await handlerWithRegistry(() => outside)(
      new Request('app://training/opmed-course/9.9.9/story.html'),
    );
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('OUTSIDE-PACK-SECRET');
  });

  it('refuses traversal through the version segment (no content leak)', async () => {
    const escape = await handler()(
      new Request('app://training/opmed-course/1.0.0/%2e%2e/%2e%2e/secret.txt'),
    );
    expect([403, 404]).toContain(escape.status);
    expect(await escape.text()).not.toContain('TOP-SECRET');
  });
});
