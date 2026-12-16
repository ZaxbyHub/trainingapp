#!/usr/bin/env node
// scripts/quality-harness.mjs — issue #368 WI8.
//
// One command that runs the repo's health gates in dependency order and
// emits a JSON report with per-gate verdict + duration. This is the LOCAL
// twin of what CI already enforces — it adds no new gates.
//
// Usage:
//   npm run quality                          # all gates, human summary
//   npm run quality -- --report report.json  # + JSON report file
//   npm run quality -- --only packtool-build # a gate subset (tests/CI smoke)
//   npm run quality -- --fail-at contract-battery  # testability: simulate a
//                                            # failure at the named gate
//   npm run quality -- --list                # print the roster and exit
//   node scripts/quality-harness.mjs --preflight --profile windows --report report.json
//
// Exit codes: 0 all gates green; 1 a gate failed or is blocked; 2 usage.

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Ordered roster — fast gates first, long suites last. Commands run from the
// repo root through the platform shell so npm/npx resolve per package.
const ROSTER = [
  { name: 'packtool-build', cmd: 'npm --prefix packtool run build' },
  { name: 'typecheck-web', cmd: 'npm --prefix web_ui run typecheck' },
  { name: 'typecheck-web-test', cmd: 'npm --prefix web_ui run typecheck:test' },
  { name: 'contract-battery', cmd: 'python -m pytest tests/test_extractor_twins.py tests/test_runtime_pins.py tests/test_319_guards.py tests/test_vendored_xlsx.py tests/test_dependabot_config.py tests/test_dependency_audit_gate.py tests/test_doc_accuracy.py -q' },
  { name: 'interop-battery', cmd: 'python contracts/tests/store-interop/run_interop.py --direction "node->python" && python contracts/tests/store-interop/run_interop.py --direction "python->node"' },
  // Host-global fixtures require serial files for a reproducible Windows quality gate.
  { name: 'desktop-suite', cmd: 'npm --prefix desktop test -- --maxWorkers 1 --no-file-parallelism' },
  { name: 'web-suite', cmd: 'npm --prefix web_ui test' },
]

const argv = process.argv.slice(2)
const flag = (name) => {
  const i = argv.indexOf(name)
  if (i === -1) return undefined
  const value = argv[i + 1]
  if (!value || value.startsWith('--')) {
    console.error(`${name}: requires a value`)
    process.exit(2)
  }
  return value
}
const reportPath = flag('--report')
const only = flag('--only')
const failAt = flag('--fail-at')
const preflightOnly = argv.includes('--preflight')
const profile = flag('--profile')
const capabilitiesArg = flag('--capabilities') ?? process.env.QUALITY_HARNESS_CAPABILITIES
const attemptContextArg = flag('--attempt-context')
if (argv.includes('--list')) {
  for (const g of ROSTER) console.log(`${g.name}\t${g.cmd}`)
  process.exit(0)
}
if (profile && profile !== 'windows') {
  console.error(`--profile: unsupported profile ${profile}; expected windows`)
  process.exit(2)
}
if (failAt && !ROSTER.some(g => g.name === failAt)) {
  console.error(`--fail-at: no rostered gate named ${failAt}`)
  console.error(`roster: ${ROSTER.map(g => g.name).join(', ')}`)
  process.exit(2)
}
let capabilities = null
if (capabilitiesArg) {
  try { capabilities = JSON.parse(capabilitiesArg) } catch (error) {
    console.error(`--capabilities: invalid JSON (${error instanceof Error ? error.message : error})`)
    process.exit(2)
  }
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    console.error('--capabilities: expected a JSON object')
    process.exit(2)
  }
}
let attemptOverrides = {}
if (attemptContextArg) {
  try { attemptOverrides = JSON.parse(fs.readFileSync(path.resolve(root, attemptContextArg), 'utf8')) } catch (error) {
    console.error(`--attempt-context: cannot read JSON (${error instanceof Error ? error.message : error})`)
    process.exit(2)
  }
  if (!attemptOverrides || typeof attemptOverrides !== 'object' || Array.isArray(attemptOverrides)) {
    console.error('--attempt-context: expected a JSON object')
    process.exit(2)
  }
  const allowed = new Set(['id', 'guestImage', 'device', 'selectedCases', 'cleanup', 'classification'])
  const unknown = Object.keys(attemptOverrides).filter(key => !allowed.has(key))
  if (unknown.length) { console.error(`--attempt-context: unsupported override(s) ${unknown.join(', ')}`); process.exit(2) }
}

const selected = only
  ? ROSTER.filter(g => only.split(',').map(s => s.trim()).includes(g.name))
  : ROSTER
if (only) {
  const known = new Set(selected.map(g => g.name))
  const asked = only.split(',').map(s => s.trim())
  const unknown = asked.filter(n => !known.has(n))
  if (unknown.length) {
    console.error(`--only: unknown gate(s) ${unknown.join(', ')}; roster: ${ROSTER.map(g => g.name).join(', ')}`)
    process.exit(2)
  }
}

const hashFile = (file) => {
  const hash = createHash('sha256')
  if (!fs.existsSync(file)) return null
  hash.update(fs.readFileSync(file))
  return hash.digest('hex')
}
const command = (exe, args, cwd = root) => spawnSync(exe, args, { cwd, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
const version = (exe, args) => {
  const result = command(exe, args)
  return result.status === 0 ? (result.stdout || result.stderr).trim().split(/\r?\n/)[0] : null
}
const probeNativeOnnx = () => {
  const result = command(process.execPath, ['-e', "require('onnxruntime-node')"], path.join(root, 'desktop'))
  return result.status === 0
}
const probeVulkan = () => {
  if (process.platform !== 'win32') return false
  const dirs = [process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32'), path.join(process.env.ProgramFiles || 'C:/Program Files', 'VulkanRT', 'Bin')].filter(Boolean)
  const hasDll = dirs.some(dir => fs.existsSync(dir) && fs.readdirSync(dir).some(name => /^vulkan-1\.dll$/i.test(name)))
  const registry = command('reg.exe', ['query', 'HKLM\\SOFTWARE\\Khronos\\Vulkan\\Drivers'])
  return hasDll || registry.status === 0
}
const probePythonImport = () => {
  const result = command('python', ['-c', 'import normalize_search'])
  return result.status === 0
}
// R7: the probe must exercise the WASM capability, not just file presence —
// a real WebAssembly.instantiate smoke in a child process; a failure to
// instantiate reports the prerequisite as missing before gates run.
// IA-2 (disclosed scope): this exercises the HOST runtime's WASM support —
// it verifies presence of the shipped artifact and host capability, NOT the
// integrity or guest-renderer compatibility of the ort-wasm bytes themselves
// (that is covered by the bundle gate's --verify-hashes pinning at build
// time and the distribution-time guest run).
const probeWasm = () => {
  const present = [
    'web_ui/public/ort/ort-wasm-simd-threaded.wasm',
    'web_ui/public/ort/ort-wasm-simd-threaded.jsep.wasm',
  ].some(rel => fs.existsSync(path.join(root, rel))) || fs.existsSync(path.join(root, 'web_ui/node_modules/onnxruntime-web'))
  if (!present) return false
  const probe = spawnSync(process.execPath, ['--input-type=module', '--eval',
    'const mod = new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0])); const ins = new WebAssembly.Instance(mod); process.exit(ins ? 0 : 1)'],
    { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true })
  return probe.status === 0
}
const probeStagedModel = () => {
  const candidates = ['desktop/installer-resources/models', 'models'].map(rel => path.join(root, rel))
  const pending = candidates.filter(dir => fs.existsSync(dir))
  while (pending.length) {
    const dir = pending.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) pending.push(file)
      else if (/\.(?:gguf|onnx)$/i.test(entry.name) && fs.statSync(file).size >= 1024 * 1024) return true
    }
  }
  return false
}
const preflightEnabled = preflightOnly || profile === 'windows' || Boolean(capabilitiesArg)
const probes = preflightEnabled ? {
  npm: Boolean(version(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'])),
  wasm: probeWasm(),
  vulkan: probeVulkan(),
  git: command('git', ['rev-parse', 'HEAD']).status === 0,
  'python-import': probePythonImport(),
  'native-onnx': probeNativeOnnx(),
  'staged-model': probeStagedModel(),
} : {
  npm: true, wasm: true, vulkan: true, git: true, 'python-import': true, 'native-onnx': true, 'staged-model': true,
}
const suiteMap = {
  npm: ROSTER.filter(g => g.cmd.startsWith('npm')).map(g => g.name),
  wasm: ['desktop-suite', 'web-suite'],
  vulkan: ['desktop-suite'],
  git: ROSTER.map(g => g.name),
  'python-import': ROSTER.filter(g => /python/.test(g.cmd)).map(g => g.name),
  'native-onnx': ['desktop-suite'],
  'staged-model': ['desktop-suite'],
}
const prerequisiteNames = ['npm', 'wasm', 'vulkan', 'git', 'python-import', 'native-onnx', 'staged-model']
const prerequisites = prerequisiteNames.map(name => {
  const available = capabilities ? (Object.hasOwn(capabilities, name) && capabilities[name] === true) : probes[name]
  return { name, available, status: available ? 'available' : 'missing', suites: suiteMap[name] }
})
const missingPrerequisites = prerequisites.filter(item => !item.available)
const preflight = {
  prerequisites: missingPrerequisites,
  missingPrerequisites,
  blocked: missingPrerequisites.length > 0,
}
const lockHash = (rel) => hashFile(path.join(root, rel))
const headResult = command('git', ['rev-parse', 'HEAD'])
const environment = {
  commit: headResult.status === 0 ? headResult.stdout.trim() : null,
  platform: process.platform,
  nodeVersion: process.version,
  pythonVersion: version('python', ['--version']),
  toolchain: {
    desktopLockHash: lockHash('desktop/package-lock.json'),
    webLockHash: lockHash('web_ui/package-lock.json'),
    requirementsHash: lockHash('requirements.txt'),
  },
}
const attempt = {
  id: `${Date.now()}-${process.pid}`,
  guestImage: `${osIdentity()}-${process.arch}`,
  device: process.platform === 'win32' ? (process.env.COMPUTERNAME || 'windows-host') : process.platform,
  selectedCases: selected.map(g => g.name),
  cleanup: 'not-applicable',
  classification: 'ci-only',
  ...attemptOverrides,
}
function osIdentity() {
  return process.env.TRAININGAPP_GUEST_IMAGE || process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown-host'
}

const results = []
let failed = null
const requestedMissing = preflightEnabled ? prerequisites.filter(item => !item.available) : []
preflight.missingPrerequisites = requestedMissing
preflight.prerequisites = requestedMissing
preflight.blocked = requestedMissing.length > 0

if (!preflightOnly && !preflight.blocked) {
  for (const gate of selected) {
    const entry = { name: gate.name, cmd: gate.cmd }
    const t0 = Date.now()
    if (failAt && gate.name === failAt) {
      entry.status = 'failed'
      entry.durationMs = 0
      entry.note = 'simulated failure (--fail-at)'
      failed = entry
      results.push(entry)
      console.log(`FAIL  ${gate.name} (simulated)`)
      break
    }
    console.log(`run   ${gate.name}: ${gate.cmd}`)
    const r = spawnSync(gate.cmd, {
      cwd: root,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    })
    entry.durationMs = Date.now() - t0
    entry.exitCode = r.status
    if (r.status === 0) {
      entry.status = 'pass'
      console.log(`pass  ${gate.name} (${(entry.durationMs / 1000).toFixed(1)}s)`)
    } else {
      entry.status = 'failed'
      const tail = (r.stdout?.toString() || '').split('\n').slice(-15).join('\n')
      entry.tail = tail
      console.log(`FAIL  ${gate.name} (exit ${r.status}, ${(entry.durationMs / 1000).toFixed(1)}s) — last output:`)
      console.log(tail)
      failed = entry
      results.push(entry)
      break
    }
    results.push(entry)
  }
}

const effectiveBlocked = preflight.blocked
const report = {
  schemaVersion: 2,
  ranAt: new Date().toISOString(),
  environment,
  attempt,
  preflight: { ...preflight, missingPrerequisites: effectiveBlocked ? preflight.missingPrerequisites : [], blocked: effectiveBlocked },
  gates: results,
  stoppedAt: failed?.name ?? null,
  verdict: effectiveBlocked ? 'blocked' : failed ? 'failed' : 'pass',
  allGreen: !effectiveBlocked && !failed && results.length === selected.length && results.every(r => r.status === 'pass'),
}

if (reportPath) {
  fs.writeFileSync(path.resolve(root, reportPath), JSON.stringify(report, null, 2) + '\n', 'utf-8')
  console.log(`report: ${reportPath}`)
}
if (preflightOnly) {
  console.log(effectiveBlocked ? 'quality: BLOCKED by preflight' : 'quality: preflight clear')
  if (effectiveBlocked) process.exit(1)
  process.exit(0)
}
if (effectiveBlocked) {
  console.log('quality: BLOCKED by preflight')
  process.exit(1)
}
if (failed) {
  console.log(`quality: FAILED at ${failed.name}`)
  process.exit(1)
}
console.log('quality: all rostered gates green')
