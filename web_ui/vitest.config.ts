import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';
import { edgevecSnippetPlugin } from './vite.config';

export default defineConfig({
  // edgevecSnippetPlugin is the same virtual-module stub the production build
  // uses: the published edgevec 0.6.0 tarball omits the wasm-bindgen
  // `snippets/` directory its own edgevec.js imports, so every module graph
  // that reaches src/lib/search/vector-index.ts fails to resolve without it.
  // Registering it here (plus server.deps.inline below) makes those graphs
  // resolvable in the test pipeline instead of forcing a per-spec mock.
  plugins: [react(), edgevecSnippetPlugin()],
  test: {
    globals: true,
    environment: 'jsdom',
    // edgevec is externalized by default, which bypasses Vite plugins; inline
    // it so the snippet stub above can intercept its internal import.
    server: { deps: { inline: ['edgevec'] } },
    // Centralized test setup: registers jest-dom matchers and stubs jsdom gaps
    // (matchMedia, IntersectionObserver) once for every test file.
    setupFiles: ['./src/test/setup.ts'],
    css: true,
    // Run at most two fork workers concurrently. `isolate: true` gives each
    // test file its own module environment; it does not impose a memory limit.
    pool: 'forks',
    // vitest 5 exposes the worker cap at the top level.
    maxWorkers: 2,
    isolate: true,
    // vitest 5 flipped clearMocks to true and changed mockReset to restore the
    // original implementation. The suite was written under vitest 3 semantics
    // (class mocks constructed with `new`, call histories observed in later
    // tests), so pin the old semantics explicitly instead of rewriting 300+
    // specs to accommodate a default that is not part of the migration.
    clearMocks: false,
    mockReset: false,
    restoreMocks: false,
    // Generous timeout for tests that load mocked WASM/model pipelines.
    testTimeout: 30000,
    // No src/ spec is quarantined (issue #348 discharged the last seven: the
    // entries that used to live here named CLOSED owners #20-#25 and rotted
    // against a moved product). Any future quarantine must cite a live owner
    // and is rejected by src/test/vitest-quarantine.test.ts until it does.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      // C9 (issue #76): Playwright specs under e2e/ are driven by the
      // playwright.config.ts harness (vite preview + chromium), never by
      // vitest — the include glob's `.spec.` branch would otherwise collect
      // them and fail at import.
      'e2e/**',
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
