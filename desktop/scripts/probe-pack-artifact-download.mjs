#!/usr/bin/env node
// Native Electron regression probe for large pack artifact downloads.
// Starts a local HTTPS fixture in ordinary Node, then launches a separate
// Electron main process which invokes the production artifact adapter.
import { execFile, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:https';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, X509Certificate } from 'node:crypto';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const size = 292 * 1024 * 1024;
const blockSize = 256 * 1024;
const timeoutMs = 145_000;
const fixtureByte = 0x5a;
const encodedFixtureSize = 257;

function waitExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function childMain() {
  console.log('Electron probe app loaded');
  const electron = await import('electron');
  const { app, session } = electron;
  const { TRAININGAPP_ARTIFACT_PROBE_URL: url, TRAININGAPP_ARTIFACT_PROBE_ROOT: root,
    TRAININGAPP_ARTIFACT_PROBE_CERT: trustedFingerprint } = process.env;
  assert(url && root && trustedFingerprint, 'missing probe arguments');
  const output = path.join(root, 'artifact.zip');
  app.disableHardwareAcceleration();
  app.setPath('userData', path.join(root, 'electron'));
  await app.whenReady();
  console.log('Electron main process is ready');
  const probeSession = session.fromPartition(`probe-${process.pid}`, { cache: false });
  probeSession.setCertificateVerifyProc((request, callback) => {
    try {
      const cert = new X509Certificate(request.certificate.data);
      callback(request.hostname === '127.0.0.1' &&
        cert.fingerprint256 === trustedFingerprint ? 0 : -2);
    } catch { callback(-2); }
  });
  const { downloadArtifactFileWithElectron } = await import('../dist/main/electron-artifact-transport.js');
  const refused = path.join(root, 'refused.zip');
  await assert.rejects(
    downloadArtifactFileWithElectron(new URL('/insecure', url).href, size, refused, probeSession),
    /refused an invalid or excessive redirect/,
  );
  await assert.rejects(stat(refused), { code: 'ENOENT' });
  console.log('Electron rejected the HTTPS-to-HTTP redirect');
  // The embedded Node runtime may leave its ArrayBuffer counter untracked.
  const rssBefore = process.memoryUsage.rss();
  const highWaterBefore = process.resourceUsage().maxRSS * 1024;
  let rssPeak = rssBefore;
  const timer = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage.rss()); }, 5);
  try {
    await downloadArtifactFileWithElectron(url, size, output, probeSession);
    rssPeak = Math.max(rssPeak, process.memoryUsage.rss());
    const nativePeakRssDelta = Math.max(
      rssPeak - rssBefore, process.resourceUsage().maxRSS * 1024 - highWaterBefore,
    );
    const info = await stat(output);
    assert(info.size === size, `expected ${size} bytes, received ${info.size}`);
    console.log(JSON.stringify({ nativePeakRssDelta, bytes: info.size }));
    assert(nativePeakRssDelta < 50 * 1024 * 1024,
      `native process RSS growth ${nativePeakRssDelta} exceeds 50 MiB`);

    const artifactDigest = createHash('sha256');
    for await (const chunk of createReadStream(output)) artifactDigest.update(chunk);
    const fixtureDigest = createHash('sha256');
    const fixtureBlock = Buffer.alloc(blockSize, fixtureByte);
    for (let remaining = size; remaining > 0; remaining -= blockSize) {
      fixtureDigest.update(fixtureBlock.subarray(0, Math.min(remaining, blockSize)));
    }
    assert.equal(artifactDigest.digest('hex'), fixtureDigest.digest('hex'));

    // Calibrate after measuring the download so the control cannot mask its peak.
    const calibrationBefore = process.memoryUsage.rss();
    const calibration = Buffer.alloc(64 * 1024 * 1024);
    for (let i = 0; i < calibration.length; i += 4096) calibration[i] = 1;
    const calibrationRssDelta = process.memoryUsage.rss() - calibrationBefore;
    assert(calibrationRssDelta > 32 * 1024 * 1024 && calibration[0] === 1,
      'RSS calibration did not observe touched memory');
    console.log(JSON.stringify({ calibrationRssDelta, calibrationBytes: calibration.length }));

    const decodedOutput = path.join(root, 'decoded.zip');
    await downloadArtifactFileWithElectron(
      new URL('/encoded', url).href, encodedFixtureSize, decodedOutput, probeSession,
    );
    assert.deepEqual(await readFile(decodedOutput), Buffer.alloc(encodedFixtureSize, fixtureByte));
    console.log('Electron validated decoded artifact bytes independently of wire length');
  } finally {
    clearInterval(timer);
    probeSession.setCertificateVerifyProc(null);
    await probeSession.closeAllConnections();
  }
  app.exit(0);
}

async function runnerMain() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pack-artifact-probe-'));
  let server;
  let child;
  let watchdog;
  try {
    await mkdir(path.join(root, 'electron'));
    const appDir = path.join(root, 'app');
    await mkdir(appDir);
    await writeFile(path.join(appDir, 'package.json'), JSON.stringify({ name: 'pack-artifact-probe', main: 'main.cjs' }));
    await writeFile(path.join(appDir, 'main.cjs'), `import(${JSON.stringify(import.meta.url)}).catch(error => {
  console.error(error);
  require('electron').app.exit(1);
});`);
    const key = path.join(root, 'key.pem');
    const certPath = path.join(root, 'cert.pem');
    const openssl = process.env.OPENSSL || 'openssl';
    await promisify(execFile)(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
      '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
    { timeout: 12_000, maxBuffer: 32 * 1024, windowsHide: true });
    const pem = await readFile(certPath);
    const fingerprint = new X509Certificate(pem).fingerprint256;
    const body = Buffer.alloc(blockSize, fixtureByte);
    const encodedBody = gzipSync(Buffer.alloc(encodedFixtureSize, fixtureByte));
    server = createServer({ key: await readFile(key), cert: pem }, (req, res) => {
      if (req.url === '/insecure') {
        res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/artifact` }).end();
        return;
      }
      if (req.url === '/download') {
        res.writeHead(302, { location: '/artifact' }).end();
        return;
      }
      if (req.url === '/encoded') {
        res.writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': String(encodedBody.length),
          'content-type': 'application/octet-stream',
        }).end(encodedBody);
        return;
      }
      if (req.url !== '/artifact') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-length': String(size), 'content-type': 'application/octet-stream' });
      let sent = 0;
      const send = () => {
        while (sent < size && !res.destroyed) {
          const count = Math.min(blockSize, size - sent);
          sent += count;
          if (!res.write(count === blockSize ? body : body.subarray(0, count))) {
            res.once('drain', send); return;
          }
        }
        if (!res.destroyed) res.end();
      };
      send();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    const electronBin = (await import('electron')).default;
    const env = { ...process.env,
      TRAININGAPP_ARTIFACT_PROBE_URL: `https://127.0.0.1:${address.port}/download`,
      TRAININGAPP_ARTIFACT_PROBE_ROOT: root, TRAININGAPP_ARTIFACT_PROBE_CERT: fingerprint };
    delete env.ELECTRON_RUN_AS_NODE;
    console.log('Starting Electron with the isolated probe app');
    child = spawn(electronBin, [appDir],
      { cwd: desktop, stdio: 'inherit', windowsHide: true, env });
    watchdog = setTimeout(() => {
      server.closeAllConnections();
      child.kill();
    }, timeoutMs);
    const result = await waitExit(child);
    assert(result.code === 0, `Electron probe failed: exit=${result.code} signal=${result.signal}`);
  } finally {
    clearTimeout(watchdog);
    if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await waitExit(child); }
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  console.log('probe cleanup verified for the Electron process, fixture listener, and temporary files');
}

if (process.versions.electron) {
  try {
    await childMain();
  } catch (error) {
    console.error(error);
    const { app } = await import('electron');
    app.exit(1);
  }
} else {
  await runnerMain();
}
