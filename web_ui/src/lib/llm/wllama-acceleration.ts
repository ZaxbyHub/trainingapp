/**
 * wllama acceleration state (#265, AC4).
 *
 * SYNCHRONOUS by design: `LLMService.getInferenceMode()` is a sync member of
 * the shared contract (types/llm.ts), so the wllama backend it reports must be
 * derivable without an await. The probe therefore mirrors the checks the
 * INSTALLED wllama makes before it will use WebGPU — presence + one browser
 * carve-out — and deliberately does NOT call `navigator.gpu.requestAdapter()`
 * (an async adapter probe would need an async cached resolution redesigned
 * into `initialize()`; not taken, plan A2).
 *
 * wllama 4.0.0 checks navigator.gpu and WebAssembly.Suspending. Firefox
 * without JSPI runs the main build on CPU, or the compat build on older
 * versions without relaxed SIMD. A navigator.gpu interface alone therefore
 * does not establish WebGPU eligibility on Firefox without JSPI.
 *
 * So wllama is WebGPU-eligible exactly when navigator.gpu is present AND the
 * browser is not Firefox-without-JSPI. Everything else — no WebGPU API at all
 * (jsdom included), or Firefox without JSPI — runs on the CPU/WASM backend.
 */

/** Derived, user-presentable acceleration state (never a raw backend name). */
export type WllamaAccelerationState = 'cpu' | 'webgpu-eligible';

const FIREFOX_UA = /Firefox\/([0-9.]+)(?:\s|$)/;

/** Match @wllama/wllama 4.0.0's Firefox user-agent detection. */
export function isFirefoxUserAgent(userAgent: string): boolean {
  return FIREFOX_UA.test(userAgent);
}

/** Match @wllama/wllama 4.0.0's JSPI detection. */
function supportsJSPI(): boolean {
  return typeof WebAssembly !== 'undefined' && !!(WebAssembly as { Suspending?: unknown }).Suspending;
}

/** Match @wllama/wllama 4.0.0's WebGPU interface detection. */
function hasWebGPUInterface(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as { gpu?: unknown }).gpu;
}

/**
 * Whether the installed wllama can run its WebGPU backend here: navigator.gpu
 * present, and not Firefox without JSPI (wllama disables WebGPU there).
 */
export function isWllamaWebGPUAccelerated(): boolean {
  if (!hasWebGPUInterface()) return false;
  if (typeof navigator === 'undefined') return false;
  if (isFirefoxUserAgent(navigator.userAgent) && !supportsJSPI()) return false;
  return true;
}

/** The derived acceleration state for the wllama engine on this browser. */
export function getWllamaAccelerationState(): WllamaAccelerationState {
  return isWllamaWebGPUAccelerated() ? 'webgpu-eligible' : 'cpu';
}
