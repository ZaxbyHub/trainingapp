import { describe, expect, it } from 'vitest';
import { appEnv, parseDriver } from '../../scripts/packaged-smoke.mjs';
import { checkIndex } from '../../scripts/real-assets-smoke.mjs';

describe('packaged embedding selection', () => {
  it('defaults real packaged runs to CDP while respecting explicit driver choices', () => {
    expect(parseDriver([])).toBe('playwright');
    expect(parseDriver(['--real-assets'])).toBe('cdp');
    expect(parseDriver(['--real-assets', '--driver', 'playwright'])).toBe('playwright');
  });
  const inherited = {
    TRAININGAPP_DESKTOP_EMBEDDER: 'hash',
    TRAININGAPP_PACKS_EMBEDDING_MODEL_ID: 'hash',
    TRAININGAPP_INFERENCE_MODEL_DIR: 'wrong',
    trainingapp_desktop_store_path: 'wrong',
    ELECTRON_START_URL: 'http://localhost:5173',
    PATH: 'keep',
  };
  it('uses packaged defaults even with conflicting parent settings', () => {
    expect(appEnv('fresh', 'packs', true, inherited)).toEqual({
      PATH: 'keep', TRAININGAPP_DESKTOP_STORE_PATH: 'fresh',
      TRAININGAPP_DESKTOP_PACKS_DIR: 'packs', ELECTRON_ENABLE_LOGGING: '1',
      TRAININGAPP_SMOKE_GPU_PROBE: '1',
    });
  });
  it('retains both hash settings for fixture CI', () => {
    expect(appEnv('fresh', 'packs', false, {})).toMatchObject({
      TRAININGAPP_DESKTOP_EMBEDDER: 'hash', TRAININGAPP_PACKS_EMBEDDING_MODEL_ID: 'hash',
    });
  });
  it('checks both activation and the store embedding stamp', () => {
    const bge = 'bge-small-en-v1.5';
    const ok = { active: 'bundled-min', index: bge, configured: bge, vectors: bge };
    checkIndex(ok);
    expect(() => checkIndex({ ...ok, index: 'hash' })).toThrow();
    expect(() => checkIndex({ ...ok, active: undefined })).toThrow();
    expect(() => checkIndex({ ...ok, configured: 'hash' })).toThrow();
    expect(() => checkIndex({ ...ok, vectors: 'hash' })).toThrow();
  });
});
