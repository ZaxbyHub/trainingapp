// @vitest-environment node
/**
 * build-airgap-win-shell.test.ts — issue #414 AC2 (frozen acceptance check;
 * RED at base, GREEN after the fix).
 *
 * The Windows airgap wrapper must spawn its child steps with the same
 * shell/quoting contract as the working offline wrapper (build-offline.mjs):
 *   - win32: every spawnSync call carries shell:true (npm.cmd cannot be
 *     exec'd without a shell — the EINVAL the issue reports), and a
 *     process.execPath containing spaces is quoted as the command word;
 *   - non-Windows: shell:false and the raw unquoted command;
 *   - argv, cwd, stdio, env (VITE_AIRGAP=1), step order and the
 *     stop-on-first-failure chain are preserved exactly.
 *
 * Platform is patched only around each main() call and restored in finally,
 * so the host platform never leaks between cases.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { main, runStep } from '../build-airgap.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** web_ui root, resolved from THIS file (never a hardcoded absolute path). */
const WEB_UI = path.resolve(HERE, '..', '..');

interface SpawnCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

function makeRecorder(statusFor?: (callIndex: number) => number): {
  calls: SpawnCall[];
  spawnSyncImpl: typeof import('node:child_process').spawnSync;
} {
  const calls: SpawnCall[] = [];
  const spawnSyncImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args: options === undefined ? [] : [...args], options });
    return { status: statusFor ? statusFor(calls.length - 1) : 0 };
  }) as unknown as typeof import('node:child_process').spawnSync;
  return { calls, spawnSyncImpl };
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (originalPlatform !== undefined) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  }
}

afterEach(() => {
  if (originalPlatform !== undefined) {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

const EXPECTED_ARGV: string[][] = [
  ['run', 'prepare-models'],
  ['run', 'prepare-packs'],
  ['run', 'build'],
  ['scripts/validate-build.mjs', '--airgap'],
];

describe('AC2: build-airgap Windows shell/quoting contract', () => {
  it('runStep passes shell:true on win32 for an npm.cmd step', () => {
    const { calls, spawnSyncImpl } = makeRecorder();
    const code = withPlatform('win32', () =>
      runStep(
        { label: 'repro', args: ['npm.cmd', 'run', 'build'] },
        { env: { VITE_AIRGAP: '1' }, spawnSyncImpl, logError: () => undefined },
      ),
    );
    expect(code, 'AC2: a successful step must return 0').toBe(0);
    expect(calls, 'AC2: runStep must spawn exactly one child').toHaveLength(1);
    expect(calls[0]?.options.shell, 'AC2: win32 spawnSync must pass shell:true (npm.cmd EINVAL otherwise)').toBe(true);
    expect(calls[0]?.command, 'AC2: npm.cmd must not be double-quoted (it carries no spaces)').toBe('npm.cmd');
    expect(calls[0]?.args).toEqual(['run', 'build']);
  });

  it('runStep surfaces a spawn error as exit 1 with the step label (the EINVAL signature)', () => {
    const errors: string[] = [];
    const spawnSyncImpl = (() => ({
      status: null,
      error: new Error("spawnSync EINVAL: not a valid Win32 application"),
    })) as unknown as typeof import('node:child_process').spawnSync;
    const code = withPlatform('win32', () =>
      runStep(
        { label: 'build', args: ['npm.cmd', 'run', 'build'] },
        {
          env: {},
          spawnSyncImpl,
          logError: (message: string) => {
            errors.push(message);
          },
        },
      ),
    );
    expect(code, 'AC2: a failed spawn must return a nonzero exit code').toBe(1);
    expect(errors.join('\n'), 'AC2: the failure log must name the step that failed to spawn').toContain(
      '[build:airgap] build failed to spawn',
    );
  });

  it('main on win32 spawns all four steps with shell:true, argv/cwd/stdio/env intact, and quotes a spaced execPath', () => {
    const { calls, spawnSyncImpl } = makeRecorder();
    const spacedNode = 'C:\\Program Files\\nodejs\\node.exe';
    const originalExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: spacedNode, configurable: true });
    let code: number;
    try {
      code = withPlatform('win32', () =>
        main({ spawnSyncImpl, log: () => undefined, logError: () => undefined }),
      );
    } finally {
      Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true });
    }

    expect(code, 'AC2: a fully successful chain must return 0').toBe(0);
    expect(calls, 'AC2: the four airgap steps must all run').toHaveLength(4);

    for (const [index, call] of calls.entries()) {
      expect(call.options.shell, `AC2: call ${index} must pass shell:true on win32`).toBe(true);
      expect(call.options.stdio, `AC2: call ${index} must inherit stdio`).toBe('inherit');
      expect(call.options.cwd, `AC2: call ${index} must run in the web_ui root`).toBe(WEB_UI);
      const env = call.options.env as Record<string, string | undefined>;
      expect(env?.VITE_AIRGAP, `AC2: call ${index} must carry VITE_AIRGAP=1`).toBe('1');
      expect(call.args, `AC2: call ${index} argv must be preserved verbatim`).toEqual(EXPECTED_ARGV[index]);
    }

    expect(calls[0]?.command, 'AC2: npm steps must spawn npm.cmd on win32').toBe('npm.cmd');
    expect(calls[1]?.command).toBe('npm.cmd');
    expect(calls[2]?.command).toBe('npm.cmd');
    expect(
      calls[3]?.command,
      'AC2: a process.execPath containing spaces must be quoted as the shell command word',
    ).toBe(`"${spacedNode}"`);
  });

  it('main on win32 leaves an execPath WITHOUT spaces unquoted (quoting is conditional, not blanket)', () => {
    const { calls, spawnSyncImpl } = makeRecorder();
    const plainNode = 'C:\\nodejs\\node.exe';
    const originalExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: plainNode, configurable: true });
    let code: number;
    try {
      code = withPlatform('win32', () =>
        main({ spawnSyncImpl, log: () => undefined, logError: () => undefined }),
      );
    } finally {
      Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true });
    }
    expect(code).toBe(0);
    expect(calls[3]?.command, 'AC2: a space-free execPath must stay unquoted').toBe(plainNode);
  });

  it('main on non-Windows spawns with shell:false and the raw unquoted commands', () => {
    const { calls, spawnSyncImpl } = makeRecorder();
    const code = withPlatform('linux', () =>
      main({ spawnSyncImpl, log: () => undefined, logError: () => undefined }),
    );
    expect(code).toBe(0);
    expect(calls, 'AC2: the four airgap steps must all run off-Windows too').toHaveLength(4);
    for (const [index, call] of calls.entries()) {
      // shell:false semantics: no shell may be requested off-Windows
      // (explicit false both satisfies and discriminates a shell:true mutant).
      expect(Boolean(call.options.shell), `AC2: call ${index} must NOT request a shell off-Windows`).toBe(false);
      expect(call.args, `AC2: call ${index} argv must be preserved verbatim`).toEqual(EXPECTED_ARGV[index]);
      expect((call.options.env as Record<string, string | undefined>).VITE_AIRGAP).toBe('1');
      expect(call.options.cwd).toBe(WEB_UI);
      expect(call.options.stdio).toBe('inherit');
    }
    expect(calls[0]?.command, 'AC2: npm steps must spawn plain npm off-Windows').toBe('npm');
    expect(calls[3]?.command, 'AC2: the validate step must spawn the raw execPath off-Windows').toBe(
      process.execPath,
    );
  });

  it('main stops the chain at the first failing step (no later step runs)', () => {
    const { calls, spawnSyncImpl } = makeRecorder((index) => (index === 0 ? 7 : 0));
    const code = withPlatform('win32', () =>
      main({ spawnSyncImpl, log: () => undefined, logError: () => undefined }),
    );
    expect(code, 'AC2: the failing step status must propagate').toBe(7);
    expect(calls, 'AC2: a failing step must stop the chain — later steps must not run').toHaveLength(1);
  });
});
