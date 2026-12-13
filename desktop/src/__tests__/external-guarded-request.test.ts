// universal-provider-settings-overhaul (AC7/AC14): adversarial tests for the
// desktop outbound client and the safeStorage secret store.
//   - redirects are refused and the redirect target receives nothing (the key
//     is never replayed);
//   - connect-time validation: metadata / link-local / unspecified / mapped
//     answers and name-class-inconsistent answers are refused with ZERO
//     requests; the validated address is what the socket connects to, while
//     the Host header keeps the original name;
//   - first-byte and idle timeouts classify as 'timeout';
//   - cancellation aborts the request;
//   - upstream error bodies are scrubbed of the key;
//   - the secret store persists only ciphertext.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  guardedRequest,
  pinnedLookupFor,
  RequestCancelledError,
  resolveTarget,
  trustedCertificateAuthorities,
  type DnsLookup,
} from '../../main/backend/net/guarded-request';
import { ExternalProviderError, scrubSecrets } from '../../main/backend/net/provider-error';
import { createMemorySecretStore, createSafeStorageSecretStore } from '../../main/security/secret-store';

interface Hit {
  url: string;
  headers: http.IncomingHttpHeaders;
}

const servers: http.Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop() as http.Server;
    (s as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (dirs.length > 0) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

async function server(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ port: number; hits: Hit[] }> {
  const hits: Hit[] = [];
  const s = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push({ url: req.url ?? '', headers: req.headers });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  servers.push(s);
  return { port: (s.address() as AddressInfo).port, hits };
}

const KEY = 'sk-guarded-SENTINEL-7777';
const ctx = (origin: string) => ({ origin, model: 'm', apiKey: KEY });

async function failureOf(p: Promise<unknown>): Promise<ExternalProviderError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ExternalProviderError);
    return err as ExternalProviderError;
  }
  throw new Error('expected a failure');
}

describe('guarded outbound client', () => {
  it('connects to the validated address while keeping the original Host header', async () => {
    const target = await server((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const asked: string[] = [];
    const lookup: DnsLookup = async (host) => {
      asked.push(host);
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const res = await guardedRequest({
      url: `http://gpu-box.lan:${target.port}/v1/models`,
      method: 'GET',
      headers: { authorization: `Bearer ${KEY}` },
      ctx: ctx(`http://gpu-box.lan:${target.port}`),
      airgap: false,
      lookup,
    });
    expect(await res.text()).toBe('ok');
    expect(asked).toEqual(['gpu-box.lan']);
    expect(target.hits[0]?.headers.host).toBe(`gpu-box.lan:${target.port}`);
  });

  it('uses one HTTP request with all validated loopback answers available to family selection', async () => {
    const target = await server((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const requestSpy = vi.spyOn(http, 'request');
    const response = await guardedRequest({
      url: `http://localhost:${target.port}/v1/models`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      ctx: ctx(`http://localhost:${target.port}`),
      airgap: false,
      lookup: async () => [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    expect(await response.text()).toBe('ok');
    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy.mock.calls[0]?.[0]).toMatchObject({ autoSelectFamily: true });
    expect(target.hits).toHaveLength(1);
  });

  it('refuses a 3xx and never contacts the redirect target', async () => {
    const stolen = await server((_req, res) => {
      res.writeHead(200);
      res.end('stolen');
    });
    const first = await server((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${stolen.port}/steal` });
      res.end();
    });
    const err = await failureOf(
      guardedRequest({
        url: `http://127.0.0.1:${first.port}/v1/chat/completions`,
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}` },
        body: '{}',
        ctx: ctx(`http://127.0.0.1:${first.port}`),
        airgap: false,
      }),
    );
    expect(err.kind).toBe('network');
    expect(err.message).toMatch(/redirect/);
    expect(first.hits).toHaveLength(1);
    expect(stolen.hits).toHaveLength(0);
    expect(err.message).not.toContain(KEY);
  });

  const BAD: Array<[string, Array<{ address: string; family: 4 | 6 }>]> = [
    ['metadata', [{ address: '169.254.169.254', family: 4 }]],
    ['loopback + metadata', [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }]],
    ['link-local v6', [{ address: 'fe80::1', family: 6 }]],
    ['AWS v6 metadata', [{ address: 'fd00:ec2::254', family: 6 }]],
    ['mapped metadata (dotted)', [{ address: '::ffff:169.254.169.254', family: 6 }]],
    ['mapped metadata (hex)', [{ address: '::ffff:a9fe:a9fe', family: 6 }]],
    ['NAT64 metadata', [{ address: '64:ff9b::a9fe:a9fe', family: 6 }]],
    ['6to4 metadata', [{ address: '2002:a9fe:a9fe::1', family: 6 }]],
    ['unspecified v4', [{ address: '0.0.0.0', family: 4 }]],
    ['unspecified v6', [{ address: '::', family: 6 }]],
    ['private name resolving to a public address', [{ address: '8.8.8.8', family: 4 }]],
  ];
  for (const [label, answer] of BAD) {
    it(`refuses before connecting: ${label}`, async () => {
      const target = await server((_req, res) => {
        res.writeHead(200);
        res.end('reached');
      });
      const err = await failureOf(
        guardedRequest({
          url: `http://gpu-box.lan:${target.port}/v1/models`,
          method: 'GET',
          headers: {},
          ctx: ctx('http://gpu-box.lan'),
          airgap: false,
          lookup: async () => answer,
        }),
      );
      expect(err.kind).toBe('network');
      expect(target.hits).toHaveLength(0);
    });
  }

  // Review round 1 (F1): every BAD row above uses a PRIVATE-class name, so the
  // name-class consistency rule refuses it before the per-answer address rule
  // is ever the deciding guard. For a PUBLIC name the class rule accepts any
  // allowed answer, so the per-answer refusal is the ONLY guard against a
  // cloud endpoint name resolving to metadata / link-local / unspecified /
  // multicast. These rows isolate that guard: each must be refused BY the
  // address rule (message names the answer and its rule), not by a later
  // connect failure.
  const PUBLIC_BAD: Array<[string, Array<{ address: string; family: 4 | 6 }>, RegExp]> = [
    ['metadata', [{ address: '169.254.169.254', family: 4 }], /\(metadata\)/],
    ['link-local v4', [{ address: '169.254.10.20', family: 4 }], /\(link-local\)/],
    ['link-local v6', [{ address: 'fe80::1', family: 6 }], /\(link-local\)/],
    ['AWS v6 metadata', [{ address: 'fd00:ec2::254', family: 6 }], /\(metadata\)/],
    ['IPv4-mapped metadata (dotted)', [{ address: '::ffff:169.254.169.254', family: 6 }], /\(metadata\)/],
    ['IPv4-mapped metadata (hex)', [{ address: '::ffff:a9fe:a9fe', family: 6 }], /\(metadata\)/],
    ['NAT64 metadata', [{ address: '64:ff9b::a9fe:a9fe', family: 6 }], /\(metadata\)/],
    ['6to4 metadata', [{ address: '2002:a9fe:a9fe::1', family: 6 }], /\(metadata\)/],
    ['unspecified v4', [{ address: '0.0.0.0', family: 4 }], /\(invalid-url\)/],
    ['unspecified v6', [{ address: '::', family: 6 }], /\(invalid-url\)/],
    ['multicast v4', [{ address: '224.0.0.1', family: 4 }], /\(invalid-url\)/],
    ['multicast v6', [{ address: 'ff02::1', family: 6 }], /\(invalid-url\)/],
    [
      'public answer followed by metadata (every answer is checked, not just the first)',
      [
        { address: '8.8.8.8', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
      /\(metadata\)/,
    ],
  ];
  for (const [label, answer, rule] of PUBLIC_BAD) {
    it(`public name: resolveTarget refuses ${label}`, async () => {
      let calls = 0;
      const lookup: DnsLookup = async () => {
        calls += 1;
        return answer;
      };
      const err = await failureOf(resolveTarget('api.example.com', lookup, ctx('https://api.example.com'), false));
      expect(err.kind).toBe('network');
      expect(err.message).toMatch(/^Refused to contact https:\/\/api\.example\.com: api\.example\.com resolves to /);
      expect(err.message).toMatch(rule);
      expect(calls).toBe(1);
    });

    it(`public name: guardedRequest refuses ${label} before connecting`, async () => {
      const target = await server((_req, res) => {
        res.writeHead(200);
        res.end('reached');
      });
      const err = await failureOf(
        guardedRequest({
          url: `https://api.example.com:${target.port}/v1/models`,
          method: 'GET',
          headers: { authorization: `Bearer ${KEY}` },
          ctx: ctx('https://api.example.com'),
          airgap: false,
          lookup: async () => answer,
          // A mutated (unguarded) client would try to connect; fail fast then.
          firstByteTimeoutMs: 1_000,
        }),
      );
      expect(err.kind).toBe('network');
      expect(err.message).toMatch(/Refused to contact .* resolves to /);
      expect(err.message).toMatch(rule);
      expect(err.message).not.toContain(KEY);
      expect(target.hits).toHaveLength(0);
    });
  }

  it('a public name may resolve to a public answer (the per-answer rule is not over-broad)', async () => {
    await expect(
      resolveTarget('api.example.com', async () => [{ address: '8.8.8.8', family: 4 }], ctx('https://api.example.com'), false),
    ).resolves.toEqual({ addresses: [{ address: '8.8.8.8', family: 4 }] });
  });

  it('retains every validated DNS answer and derives each family from its address', async () => {
    const addresses = await resolveTarget(
      'api.example.com',
      async () => [
        { address: '8.8.8.8', family: 6 },
        { address: '1.1.1.1', family: 6 },
      ],
      ctx('https://api.example.com'),
      false,
    );
    expect(addresses).toEqual({
      addresses: [
        { address: '8.8.8.8', family: 4 },
        { address: '1.1.1.1', family: 4 },
      ],
    });
    let callbackArgs: unknown[] = [];
    (pinnedLookupFor(addresses) as unknown as (...args: unknown[]) => void)(
      'api.example.com',
      { all: true },
      (...args: unknown[]) => { callbackArgs = args; },
    );
    expect(callbackArgs).toEqual([null, addresses.addresses]);
  });

  // Review round 2 (R2-F2): local-use NAT64 outside the /96 layout and Teredo
  // are never private, so a private-class name cannot reach them, and a
  // metadata address embedded in the RFC 6052 /48 layout is refused outright.
  describe('local-use NAT64 / Teredo answers (never private)', () => {
    const lan = (address: string, airgap: boolean) =>
      failureOf(resolveTarget('gpu-box.lan', async () => [{ address, family: 6 }], ctx('http://gpu-box.lan'), airgap));
    it('gpu-box.lan -> 64:ff9b:1:a9fe:a9:fe00:: (metadata in the /48 layout) is refused, airgap or not', async () => {
      for (const airgap of [true, false]) {
        const err = await lan('64:ff9b:1:a9fe:a9:fe00::', airgap);
        expect(err.message).toMatch(/\(metadata\)/);
      }
    });
    it('gpu-box.lan -> a public Teredo answer is refused (name-class consistency)', async () => {
      for (const address of ['2001:0:7f00:1::f5ff:fffe', '2001:0:c0a8:101::f5ff:fffe']) {
        expect((await lan(address, false)).message).toMatch(/private name but resolves to the public address/);
      }
    });
    it('any local-use NAT64 answer outside the /96 layout is refused outright', async () => {
      for (const airgap of [true, false]) {
        expect((await lan('64:ff9b:1:808:8:808:800:0', airgap)).message).toMatch(/\(invalid-url\)/);
      }
    });
  });

  // The pinned lookup returns the whole validated set for autoSelectFamily and
  // the first validated address matching the requested family for single-address lookups.
  describe('pinned lookup (every callback shape)', () => {
    const target4 = { address: '10.1.2.3', family: 4 as const };
    const target6 = { address: 'fd12::7', family: 6 as const };
    const targetSet = { addresses: [target6, target4] };
    const call = (fn: ReturnType<typeof pinnedLookupFor>, ...args: unknown[]): unknown[] => {
      let got: unknown[] = [];
      (fn as unknown as (...a: unknown[]) => void)(...args, (...cbArgs: unknown[]) => {
        got = cbArgs;
      });
      return got;
    };
    it('(host, {all:true}, cb) yields exactly the validated address list', () => {
      expect(call(pinnedLookupFor({ addresses: [target4] }), 'gpu-box.lan', { all: true })).toEqual([null, [{ address: '10.1.2.3', family: 4 }]]);
      expect(call(pinnedLookupFor(targetSet), 'gpu-box.lan', { all: true })).toEqual([null, targetSet.addresses]);
    });
    it('(host, {family}, cb) yields the validated address and family (single-address shape)', () => {
      expect(call(pinnedLookupFor({ addresses: [target4] }), 'gpu-box.lan', { family: 0 })).toEqual([null, '10.1.2.3', 4]);
      expect(call(pinnedLookupFor({ addresses: [target6] }), 'gpu-box.lan', { all: false })).toEqual([null, 'fd12::7', 6]);
      expect(call(pinnedLookupFor(targetSet), 'gpu-box.lan', { family: 0 })).toEqual([null, 'fd12::7', 6]);
    });
    it('selects the first validated address in the requested family', () => {
      const lookup4 = pinnedLookupFor(targetSet);
      const lookup6 = pinnedLookupFor({ addresses: [target4, target6] });
      for (const options of [4, { family: 4 }, { family: 'IPv4' }]) {
        expect(call(lookup4, 'gpu-box.lan', options)).toEqual([null, target4.address, 4]);
      }
      for (const options of [6, { family: 6 }, { family: 'IPv6' }]) {
        expect(call(lookup6, 'gpu-box.lan', options)).toEqual([null, target6.address, 6]);
      }
    });
    it('filters the validated list by family and retains its order when all is true', () => {
      const another4 = { address: '10.1.2.4', family: 4 as const };
      const lookup = pinnedLookupFor({ addresses: [target4, target6, another4] });
      expect(call(lookup, 'gpu-box.lan', { family: 4, all: true })).toEqual([null, [target4, another4]]);
      expect(call(lookup, 'gpu-box.lan', { family: 6, all: true })).toEqual([null, [target6]]);
    });
    it('reports ENOTFOUND if the validated list has no matching address', () => {
      const lookup = pinnedLookupFor({ addresses: [target4] });
      for (const options of [6, { family: 6, all: true }]) {
        expect(call(lookup, 'gpu-box.lan', options)).toEqual([
          expect.objectContaining({ code: 'ENOTFOUND' }),
        ]);
      }
    });
    it('(host, cb) yields the validated address and family (no options)', () => {
      let got: unknown[] = [];
      (pinnedLookupFor({ addresses: [target6] }) as unknown as (h: string, cb: (...a: unknown[]) => void) => void)('gpu-box.lan', (...a) => {
        got = a;
      });
      expect(got).toEqual([null, 'fd12::7', 6]);
    });
  });

  it('a loopback name must resolve to loopback only', async () => {
    await expect(resolveTarget('localhost', async () => [{ address: '192.168.1.5', family: 4 }], ctx('x'), false)).rejects.toThrow(
      /loopback name/,
    );
    await expect(resolveTarget('localhost', async () => [{ address: '::1', family: 6 }], ctx('x'), false)).resolves.toEqual({
      addresses: [{ address: '::1', family: 6 }],
    });
  });

  it('numeric host literals are classified without DNS (no lookup call)', async () => {
    let called = 0;
    const lookup: DnsLookup = async () => {
      called += 1;
      return [];
    };
    await expect(resolveTarget('127.0.0.1', lookup, ctx('x'), false)).resolves.toEqual({ addresses: [{ address: '127.0.0.1', family: 4 }] });
    await expect(resolveTarget('169.254.169.254', lookup, ctx('x'), false)).rejects.toThrow(/metadata/);
    expect(called).toBe(0);
  });

  it('the URL policy (and airgap) runs before any DNS query', async () => {
    let called = 0;
    const lookup: DnsLookup = async () => {
      called += 1;
      return [{ address: '1.2.3.4', family: 4 }];
    };
    const err = await failureOf(
      guardedRequest({ url: 'https://api.openai.com/v1/models', method: 'GET', headers: {}, ctx: ctx('https://api.openai.com'), airgap: true, lookup }),
    );
    expect(err.message).toMatch(/airgap-public/);
    expect(called).toBe(0);
  });

  it('a server that never answers fails with a first-byte timeout', async () => {
    const hang = await server(() => {
      /* never respond */
    });
    const started = Date.now();
    const err = await failureOf(
      guardedRequest({
        url: `http://127.0.0.1:${hang.port}/v1/models`,
        method: 'GET',
        headers: {},
        ctx: ctx('http://127.0.0.1'),
        airgap: false,
        firstByteTimeoutMs: 200,
      }),
    );
    expect(err.kind).toBe('timeout');
    expect(err.message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a stream that goes silent mid-body fails with an idle timeout', async () => {
    const stall = await server((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      // then silence
    });
    const res = await guardedRequest({
      url: `http://127.0.0.1:${stall.port}/v1/chat/completions`,
      method: 'POST',
      headers: {},
      body: '{}',
      ctx: ctx('http://127.0.0.1'),
      airgap: false,
      firstByteTimeoutMs: 2_000,
      idleTimeoutMs: 200,
    });
    const err = await failureOf((async () => {
      for await (const chunk of res.chunks()) void chunk;
    })());
    expect(err.kind).toBe('timeout');
    expect(err.message).toMatch(/silent/);
  });

  it('cancellation before headers rejects with RequestCancelledError and closes the socket', async () => {
    let closed = false;
    const hang = await server((req) => {
      req.socket.on('close', () => {
        closed = true;
      });
    });
    let cancel = false;
    setTimeout(() => {
      cancel = true;
    }, 100);
    await expect(
      guardedRequest({
        url: `http://127.0.0.1:${hang.port}/x`,
        method: 'GET',
        headers: {},
        ctx: ctx('http://127.0.0.1'),
        airgap: false,
        isCancelled: () => cancel,
      }),
    ).rejects.toBeInstanceOf(RequestCancelledError);
    await new Promise((r) => setTimeout(r, 200));
    expect(closed).toBe(true);
  });

  it('upstream error bodies that echo the key are scrubbed', async () => {
    const echo = await server((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${String(req.headers.authorization)}` } }));
    });
    const err = await failureOf(
      guardedRequest({
        url: `http://127.0.0.1:${echo.port}/v1/models`,
        method: 'GET',
        headers: { authorization: `Bearer ${KEY}` },
        ctx: ctx('http://127.0.0.1'),
        airgap: false,
      }),
    );
    expect(err.kind).toBe('auth');
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain(KEY.slice(0, 8));
    expect(scrubSecrets(`x sk-abcdef123 ${KEY}`, KEY)).not.toMatch(/sk-abcdef123|SENTINEL/);
  });

  // Review round 1 (F7): DNS resolution is bounded and cancellable, and a
  // lookup that answers late never opens a socket.
  describe('DNS timeout and cancellation during lookup', () => {
    async function counted(): Promise<{ port: number; connections: () => number }> {
      let n = 0;
      const s = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end('reached');
      });
      s.on('connection', () => {
        n += 1;
      });
      await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
      servers.push(s);
      return { port: (s.address() as AddressInfo).port, connections: () => n };
    }
    /** A lookup that answers 127.0.0.1 only after `ms` (or never). */
    const lateLookup = (ms: number | null, calls: { n: number }): DnsLookup => async () => {
      calls.n += 1;
      if (ms === null) return new Promise<never>(() => undefined);
      await new Promise((r) => setTimeout(r, ms));
      return [{ address: '127.0.0.1', family: 4 }];
    };

    it('a lookup that never resolves fails with a typed DNS timeout within the bound', async () => {
      const calls = { n: 0 };
      const started = Date.now();
      const err = await failureOf(
        guardedRequest({
          url: 'http://gpu-box.lan:9/v1/models',
          method: 'GET',
          headers: { authorization: `Bearer ${KEY}` },
          ctx: ctx('http://gpu-box.lan:9'),
          airgap: false,
          lookup: lateLookup(null, calls),
          dnsTimeoutMs: 200,
        }),
      );
      expect(err.kind).toBe('timeout');
      expect(err.message).toMatch(/resolving gpu-box\.lan took longer than 200ms/);
      expect(err.message).not.toContain(KEY);
      expect(calls.n).toBe(1);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('a lookup that answers AFTER the DNS timeout never opens a socket', async () => {
      const target = await counted();
      const err = await failureOf(
        guardedRequest({
          url: `http://gpu-box.lan:${target.port}/v1/models`,
          method: 'GET',
          headers: {},
          ctx: ctx('http://gpu-box.lan'),
          airgap: false,
          lookup: lateLookup(300, { n: 0 }),
          dnsTimeoutMs: 100,
        }),
      );
      expect(err.kind).toBe('timeout');
      await new Promise((r) => setTimeout(r, 500));
      expect(target.connections()).toBe(0);
    });

    it('an AbortSignal fired mid-lookup rejects with RequestCancelledError and no socket is opened', async () => {
      const target = await counted();
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 80);
      const started = Date.now();
      await expect(
        guardedRequest({
          url: `http://gpu-box.lan:${target.port}/v1/models`,
          method: 'GET',
          headers: {},
          ctx: ctx('http://gpu-box.lan'),
          airgap: false,
          lookup: lateLookup(300, { n: 0 }),
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(RequestCancelledError);
      expect(Date.now() - started).toBeLessThan(290);
      await new Promise((r) => setTimeout(r, 500));
      expect(target.connections()).toBe(0);
    });

    it('isCancelled turning true mid-lookup (Stop) rejects promptly and no socket is opened', async () => {
      const target = await counted();
      let cancel = false;
      setTimeout(() => {
        cancel = true;
      }, 80);
      const started = Date.now();
      await expect(
        guardedRequest({
          url: `http://gpu-box.lan:${target.port}/v1/models`,
          method: 'GET',
          headers: {},
          ctx: ctx('http://gpu-box.lan'),
          airgap: false,
          lookup: lateLookup(null, { n: 0 }),
          isCancelled: () => cancel,
        }),
      ).rejects.toBeInstanceOf(RequestCancelledError);
      expect(Date.now() - started).toBeLessThan(2_000);
      await new Promise((r) => setTimeout(r, 200));
      expect(target.connections()).toBe(0);
    });

    it('an already-aborted signal rejects before any connection', async () => {
      const target = await counted();
      const controller = new AbortController();
      controller.abort();
      await expect(
        guardedRequest({
          url: `http://gpu-box.lan:${target.port}/v1/models`,
          method: 'GET',
          headers: {},
          ctx: ctx('http://gpu-box.lan'),
          airgap: false,
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(RequestCancelledError);
      await new Promise((r) => setTimeout(r, 100));
      expect(target.connections()).toBe(0);
    });

    it('resolveTarget honours an AbortSignal on its own (no isCancelled poll)', async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const started = Date.now();
      await expect(
        resolveTarget('gpu-box.lan', lateLookup(null, { n: 0 }), ctx('http://gpu-box.lan'), false, {
          signal: controller.signal,
          timeoutMs: 3_000,
        }),
      ).rejects.toBeInstanceOf(RequestCancelledError);
      expect(Date.now() - started).toBeLessThan(1_500);
    });

    it('resolveTarget keeps its 4-argument form (default bound) and still resolves', async () => {
      await expect(
        resolveTarget('gpu-box.lan', async () => [{ address: '10.0.0.5', family: 4 }], ctx('x'), false),
      ).resolves.toEqual({ addresses: [{ address: '10.0.0.5', family: 4 }] });
    });
  });

  // Review round 1 (F4): a header value node:http refuses (a stored key with a
  // character outside Latin-1) is a classified, key-free error, not an
  // untyped TypeError, and nothing is sent.
  it('an unsendable header value fails as a key-free auth error and sends nothing', async () => {
    const target = await server((_req, res) => {
      res.writeHead(200);
      res.end('reached');
    });
    const badKey = 'sk-☃-unsendable-SENTINEL';
    const err = await failureOf(
      guardedRequest({
        url: `http://127.0.0.1:${target.port}/v1/models`,
        method: 'GET',
        headers: { authorization: `Bearer ${badKey}` },
        ctx: { origin: `http://127.0.0.1:${target.port}`, model: 'm', apiKey: badKey },
        airgap: false,
      }),
    );
    expect(err.kind).toBe('auth');
    expect(err.message).toMatch(/cannot be sent in an HTTP header/);
    expect(err.message).not.toContain('SENTINEL');
    expect(err.message).not.toContain('☃');
    expect(target.hits).toHaveLength(0);
  });

  it('trusts Node defaults plus the OS certificate store', () => {
    const cas = trustedCertificateAuthorities();
    expect(Array.isArray(cas)).toBe(true);
    expect((cas as string[]).length).toBeGreaterThan(0);
  });
});

describe('safeStorage secret store', () => {
  const fakeSafe = (available = true) => ({
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.concat([Buffer.from('ENC:'), Buffer.from(plain, 'utf8').reverse()]),
    decryptString: (cipher: Buffer) => {
      if (cipher.subarray(0, 4).toString() !== 'ENC:') throw new Error('bad');
      return Buffer.from(cipher.subarray(4)).reverse().toString('utf8');
    },
  });
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-secret-'));
    dirs.push(d);
    return d;
  };

  it('stores only ciphertext and reads it back from a fresh store', () => {
    const dir = tmp();
    const file = path.join(dir, 'secrets.bin');
    const a = createSafeStorageSecretStore({ safeStorage: fakeSafe(), filePath: file });
    a.set('external-api-key', KEY);
    const raw = fs.readFileSync(file);
    expect(raw.includes(Buffer.from(KEY))).toBe(false);
    expect(raw.includes(Buffer.from(Buffer.from(KEY).toString('base64')))).toBe(false);
    expect(createSafeStorageSecretStore({ safeStorage: fakeSafe(), filePath: file }).get('external-api-key')).toBe(KEY);
  });

  it('refuses (throws, writes nothing) when encryption is unavailable', () => {
    const dir = tmp();
    const file = path.join(dir, 'secrets.bin');
    const store = createSafeStorageSecretStore({ safeStorage: fakeSafe(false), filePath: file });
    expect(() => store.set('k', KEY)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('an undecryptable entry reads as null', () => {
    const dir = tmp();
    const file = path.join(dir, 'secrets.bin');
    fs.writeFileSync(file, JSON.stringify({ v: 1, entries: { k: Buffer.from('not-ciphertext').toString('base64') } }));
    expect(createSafeStorageSecretStore({ safeStorage: fakeSafe(), filePath: file }).get('k')).toBeNull();
  });

  it('the memory store never touches disk', () => {
    const store = createMemorySecretStore();
    store.set('a', 'b');
    expect(store.get('a')).toBe('b');
    store.delete('a');
    expect(store.get('a')).toBeNull();
  });
});
