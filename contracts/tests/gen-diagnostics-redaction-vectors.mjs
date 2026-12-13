#!/usr/bin/env node
// gen-diagnostics-redaction-vectors.mjs — regenerates contracts/diagnostics-redaction-vectors.json,
// the shared diagnostics-redaction corpus (issue #248, AC5) consumed by
//   desktop/src/__tests__/diagnostics-redact-parity.test.ts  (both twins + desktop console outcomes)
//   web_ui/src/lib/logging/__tests__/web-logging.test.ts      (renderer console outcomes + persisted parity)
// The persisted bytes are computed FROM THE REAL TWINS (desktop/main/logging-redact.ts and
// web_ui/src/lib/logging/redact.ts are both imported and must agree), so the corpus and the gates
// cannot drift; the console expectations are declared policy (clean raw / AC7-pinned raw on
// desktop / other sensitive sanitized). Fully deterministic — no keys, no timestamps.
//
// Secret-shaped literals in the corpus are deliberately synthetic (PRR-066/067): provider keys
// use the sk-test- prefix with alternating characters, emails use example.com, and home paths
// use the neutral username op01 — shapes that still exercise every redaction class without
// resembling real credentials in a public repo.
//
// usage: node contracts/tests/gen-diagnostics-redaction-vectors.mjs [outFile]
// (outFile defaults to the committed corpus; desktop/src/__tests__/diagnostics-redact-parity.test.ts
// passes a temp path to prove the committed corpus still matches this generator.)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, '..', 'diagnostics-redaction-vectors.json');

// Node >= 23.6 loads the type-stripped TS twins natively (the repo pins Node 24);
// both twins deliberately import nothing, so plain node resolves them.
const desktopRedact = await import(pathToFileURL(path.join(here, '..', '..', 'desktop', 'main', 'logging-redact.ts')).href);
const webRedact = await import(pathToFileURL(path.join(here, '..', '..', 'web_ui', 'src', 'lib', 'logging', 'redact.ts')).href);

/** Persisted form for one vector, computed by the twins (they must agree). */
function persist(input) {
  const line = typeof input === 'string' ? input : webRedact.renderLine(input.args);
  const fromDesktop = desktopRedact.persistedForm(line);
  const fromWeb = webRedact.persistedForm(line);
  if (fromDesktop !== fromWeb) {
    throw new Error(`the redaction twins disagree on ${JSON.stringify(input)}: desktop=${JSON.stringify(fromDesktop)} web=${JSON.stringify(fromWeb)}`);
  }
  return fromDesktop;
}

const vectors = [];
/** raw = clean passthrough on both platforms. */
const clean = { desktop: 'raw', renderer: 'raw' };
/** sanitized = gated on both platforms (no AC7 exception). */
const sanitized = { desktop: 'sanitized', renderer: 'sanitized' };
/** AC7 exception: the desktop pins this exact shape raw; the renderer's exception set is empty. */
const pinnedDesktopRaw = { desktop: 'raw', renderer: 'sanitized' };
/**
 * The expected persisted bytes for EVERY vector, pinned BEFORE the twins are
 * consulted. The generator computes the twins' value and refuses to write a
 * corpus that disagrees with the pin, so a twin drift can no longer bless
 * itself by regenerating the corpus (issue #410 AC3).
 *
 * The pre-existing vectors' pins are the committed corpus's values at the
 * base revision - they are exactly what must NOT change. The vectors added
 * by this change carry hand-authored expectations (the round-4 and round-5
 * critics' counterexamples).
 */
const PINNED_EXPECTATIONS = {
  "ascii-secret-with-cyrillic-prose": "[redacted] \u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430",
  "bearer-scheme-token": "request rejected: [redacted]",
  "budget-parity-record-numeric": "[RAG] budget-parity {\"estimated\":true,\"reservedTokens\":608,\"contextBudgetChars\":30336,\"droppedForBudget\":1}",
  "classification-failure-guard-json-nested-secrets": "{\"session_id\":\"[redacted]\",\"nested\":{\"Authorization\":\"[redacted]\"}}",
  "clean-backend-status-line": "[trainingapp-backend] sidecar exited; restarting (attempt 2 after 4321ms backoff)",
  "confusable-key-with-unicode-prefix": "\u043f[redacted] password=[redacted]",
  "content-bearing-object-denylist": "[RAG] content-gap {\"query\":\"[redacted-field]\",\"droppedByFloor\":2,\"floor\":0.12}",
  "denylist-prefixed-keys": "[RAG] gap {\"userText\":\"[redacted-field]\",\"answer\":\"[redacted-field]\",\"response\":\"[redacted-field]\",\"context\":\"[redacted-field]\",\"message\":\"[redacted-field]\"}",
  "dotted-non-secret-clean": "loaded {\"release.version\": \"1.2.3\"} from config",
  "email-address": "profile owner [redacted-email] re-ran setup",
  "homoglyph-cyrillic-key": "auth ok password=[redacted]",
  "homoglyph-cyrillic-o-key": "auth ok password=[redacted]",
  "homoglyph-greek-key": "auth ok password=[redacted]",
  "hyphenated-secret-keys": "store {\"external-api-key\": \"[redacted]\"} external-api-key-origin=binding; api-key=[redacted]",
  "jwt-token": "handoff failed for [redacted]",
  "kv-bare-value-is-rest-of-line": "auth ok password=[redacted]",
  "kv-compound-keys": "oauth client_secret=[redacted]\nrefresh_token=[redacted]\nopenai_api_key=[redacted]\nsecrets: [redacted]",
  "kv-prose-not-mangled": "the secret of the universe remains unknown; tokenizer loaded vocab 51206",
  "kv-secret-shapes": "connect host=db.internal password=[redacted] token: [redacted] api_key=[redacted]",
  "long-hex-run": "doc hash [redacted-hex] computed",
  "macos-home-path": "cache miss for <user-dir>/Library/Application Support/trainingapp/x.bin",
  "mixed-ascii-and-confusable-email": "[redacted] [redacted-email]",
  "mixed-ascii-and-confusable-hex-run": "[redacted] [redacted-hex]",
  "mixed-ascii-and-confusable-home-path": "[redacted] <user-dir>/private.txt",
  "mixed-ascii-and-homoglyph-first-letter-key": "[redacted] password=[redacted]",
  "mixed-ascii-and-confusable-namespace-key": "[redacted] {\"external.password\":\"[redacted]\"}",
  "mixed-ascii-and-confusable-json-object-key": "[redacted] {\"password\": \"[redacted]\"}",
  "mixed-ascii-and-confusable-second-prefix-key": "[redacted] {\"client_secret\":\"[redacted]\"}",
  "mixed-ascii-and-confusable-jwt-payload": "[redacted] [redacted]",
  "mixed-ascii-and-confusable-provider-suffix": "[redacted] [redacted]",
  "shipped-json-with-prefix-is-redacted": "x\"password\":\"[redacted]\"",
  "shipped-lookalike-only-line": "[redacted] [redacted-hex]",
  "shipped-bare-key-span-preserves-prefix": "пpassword=[redacted]",
  "mixed-ascii-and-homoglyph-bearer": "[redacted] [redacted]",
  "mixed-ascii-and-homoglyph-json-key": "[redacted] \"password\": \"[redacted]\"",
  "mixed-ascii-and-homoglyph-secret": "auth [redacted] password=[redacted]",
  "multiline-with-secret": "ingest failed\nrow 2: session_id=[redacted]\nrow 3 skipped",
  "namespaced-json-external-key": "\"external.apiKey\": \"[redacted]\"",
  "namespaced-json-other-namespace-key": "\"db.password\": \"[redacted]\"",
  "non-english-prose-unchanged": "\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u0441\u0435\u0442\u0438 \u0437\u0430\u0432\u0435\u0440\u0448\u0435\u043d\u0430 \u0443\u0441\u043f\u0435\u0448\u043d\u043e",
  "pinned-corpus-shape-manifest-unparseable (AC7 exception)": "[pack-manager] demo-pack@1.2.3: managed manifest unparseable at <user-dir>\\AppData\\Roaming\\trainingapp\\packs\\demo-pack\\1.2.3\\pack.json; treating as no docs",
  "pinned-corpus-shape-manifest-unreadable (AC7 exception)": "[pack-manager] demo-pack@1.2.3: managed manifest unreadable at <user-dir>\\AppData\\Roaming\\trainingapp\\packs\\demo-pack\\1.2.3\\pack.json; treating as no docs",
  "pinned-corpus-shape-no-live-chunks (AC7 exception)": "[pack-manager] demo-pack@1.2.3: no live chunks for doc [redacted-hex]; row deactivated",
  "posix-home-path": "model load failed at <user-dir>/models/quality/model.gguf after 3 tries",
  "secret-straddling-truncation-boundary": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx[reda\u2026[truncated]",
  "sk-provider-key": "provider rejected key [redacted] for model x",
  "split-across-console-args": "handoff failed session_id=[redacted]",
  "token-budget-record-numeric": "[RAG] token-budget {\"profile\":\"quality\",\"estimatedPromptTokens\":142,\"promptChars\":568,\"realPromptTokens\":112233}",
  "uppercase-jwt-prefix-stays-clean": "EYJhbGciOiJIUzI1NiJ9.e30.sig",
  "uppercase-provider-prefix-stays-clean": "SK-abcdefgh",
  "user-home-path": "model load failed at <user-dir>/models/quality/model.gguf after 3 tries",
  "zero-width-split-key": "auth scheme token=[redacted]",
};
const add = (name, input, consoleOutcome) => {
  const persisted = persist(input);
  const expected = PINNED_EXPECTATIONS[name];
  if (expected !== undefined && persisted !== expected) {
    throw new Error(
      `vector ${name} drifted: the twins produce ${JSON.stringify(persisted)} but the pinned expectation is ${JSON.stringify(expected)}`,
    );
  }
  vectors.push({ name, input, persisted, console: consoleOutcome });
};

add('clean-backend-status-line', '[trainingapp-backend] sidecar exited; restarting (attempt 2 after 4321ms backoff)', clean);
add('long-hex-run', 'doc hash deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef computed', sanitized);
add('bearer-scheme-token', 'request rejected: bearer abcdef1234567890abcdef', sanitized);
add('jwt-token', 'handoff failed for eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', sanitized);
// Quoted values redact exactly the quoted span, so several kv shapes fit on one line.
add(
  'kv-secret-shapes',
  'connect host=db.internal password="hunter2" token: "8f3a9c1d" api_key="sk-live-abcdef123456"',
  sanitized,
);
// PRR-011: a BARE value is the rest of the line — a password phrase, not its first token.
add('kv-bare-value-is-rest-of-line', 'auth ok password=correct horse battery staple', sanitized);
// PRR-012: compound/plural key names reach the key union.
add(
  'kv-compound-keys',
  'oauth client_secret=synth-secret-value-one\nrefresh_token=synth-refresh-value-two\nopenai_api_key=synth-openai-value-three\nsecrets: rotate monthly',
  sanitized,
);
// Issue #256: dotted namespace segments must not dodge the JSON/quoted-key
// shape. The external vector closes this issue's realized leak; the
// non-external vector keeps an external-only special case (the rejected
// Candidate F) from passing the corpus; the dotted non-secret negative keeps
// the union from redacting ordinary namespaced config.
add('namespaced-json-external-key', '"external.apiKey": "synth-external-value-seven"', sanitized);
add('namespaced-json-other-namespace-key', '"db.password": "synth-db-value-eight"', sanitized);
add('dotted-non-secret-clean', 'loaded {"release.version": "1.2.3"} from config', clean);
// Issue #256 round 2: hyphenated morphemes (the shapes CONFIGURATION.md
// documents and the SecretStore's own entry names use) must redact too.
add(
  'hyphenated-secret-keys',
  'store {"external-api-key": "synth-store-value-eleven"} external-api-key-origin=binding; api-key=synth-api-value-twelve; session-id=synth-session-value-thirteen',
  sanitized,
);
// The prose guard: "the secret of" and "tokenizer" must stay clean (no separator, no bare key).
add('kv-prose-not-mangled', 'the secret of the universe remains unknown; tokenizer loaded vocab 51206', clean);
add('sk-provider-key', 'provider rejected key sk-test-AbCdAbCdAbCdAbCdAbCd for model x', sanitized);
add('user-home-path', 'model load failed at C:\\Users\\op01/models/quality/model.gguf after 3 tries', sanitized);
// PRR-025: the POSIX branch of the user-home class.
add('posix-home-path', 'model load failed at /home/op01/models/quality/model.gguf after 3 tries', sanitized);
add('macos-home-path', 'cache miss for /Users/op01/Library/Application Support/trainingapp/x.bin', sanitized);
add('email-address', 'profile owner op01@example.com re-ran setup', sanitized);
// PRR-029: a zero-width character inside a key must not dodge the union.
add('zero-width-split-key', 'auth scheme token\u200b=hunter2 rejected', sanitized);
add('multiline-with-secret', 'ingest failed\nrow 2: session_id=9182736465abc\nrow 3 skipped', sanitized);
// PRR-029 (homoglyph half): a secret key spelled with Cyrillic/Greek
// lookalikes must not classify CLEAN. The expected value is the FOLDED,
// redacted form — the leak-avoidance override only rewrites a line that would
// otherwise pass as clean, so this is the one case where the persisted text
// intentionally differs from the input's script.
add('homoglyph-cyrillic-key', 'auth ok \u043f\u0430ssword=hunter2 rejected', sanitized);
add('homoglyph-cyrillic-o-key', 'auth ok passw\u043erd=hunter2 rejected', sanitized);
add('homoglyph-greek-key', 'auth ok p\u03b1ssword=hunter2 rejected', sanitized);
// Control: an ordinary non-English line keeps its own characters (the override
// must not rewrite prose that carries no secret).
add('non-english-prose-unchanged', '\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u0441\u0435\u0442\u0438 \u0437\u0430\u0432\u0435\u0440\u0448\u0435\u043d\u0430 \u0443\u0441\u043f\u0435\u0448\u043d\u043e', clean);
add('secret-straddling-truncation-boundary', `${'x'.repeat(1995)}${'deadbeef'.repeat(8)}`, sanitized);
add(
  'pinned-corpus-shape-no-live-chunks (AC7 exception)',
  '[pack-manager] demo-pack@1.2.3: no live chunks for doc deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef; row deactivated',
  pinnedDesktopRaw,
);
add(
  'pinned-corpus-shape-manifest-unreadable (AC7 exception)',
  '[pack-manager] demo-pack@1.2.3: managed manifest unreadable at C:\\Users\\op01\\AppData\\Roaming\\trainingapp\\packs\\demo-pack\\1.2.3\\pack.json; treating as no docs',
  pinnedDesktopRaw,
);
add(
  'pinned-corpus-shape-manifest-unparseable (AC7 exception)',
  '[pack-manager] demo-pack@1.2.3: managed manifest unparseable at C:\\Users\\op01\\AppData\\Roaming\\trainingapp\\packs\\demo-pack\\1.2.3\\pack.json; treating as no docs',
  pinnedDesktopRaw,
);
add(
  'classification-failure-guard-json-nested-secrets',
  '{"session_id":"a1b2c3d4e5f6a7b8c9d0","nested":{"Authorization":"Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig"}}',
  sanitized,
);
// PRR-031: a multi-arg console call; the persisted form is the joined redaction.
add('split-across-console-args', { args: ['handoff failed', 'session_id=a1b2c3d4e5f6a7b8c9d0', 'retry 1'] }, sanitized);
add('content-bearing-object-denylist', {
  args: ['[RAG] content-gap', { query: 'what is the onboarding password policy?', droppedByFloor: 2, floor: 0.12 }],
}, clean);
// PRR-086: prefix-tolerant denylist names (userText/answer/response/context/message).
add('denylist-prefixed-keys', {
  args: ['[RAG] gap', { userText: 'what is the onboarding password policy?', answer: 'rotate monthly', response: 'ok', context: 'web', message: 'docx style named List Paragraph' }],
}, clean);
// #364 (E10) naming-mutant guardrail: the dual-report records carry ONLY
// numbers, so their token-suffixed keys (estimatedPromptTokens,
// realPromptTokens, reservedTokens) must survive the twins — the KV-secret
// rule redacts a token-suffixed key only when its value is QUOTED, and the
// content-denylist is SUFFIX-based (contextBudgetChars ends in Chars, not
// context; estimatedPromptTokens ends in Tokens, not prompt). If a rename ever
// makes one of these keys land on a denylist suffix, the persisted form flips
// from raw to redacted and this vector fails — the record stays observable.
add('token-budget-record-numeric', {
  args: ['[RAG] token-budget', { profile: 'quality', estimatedPromptTokens: 142, promptChars: 568, realPromptTokens: 112233 }],
}, clean);
add('budget-parity-record-numeric', {
  args: ['[RAG] budget-parity', { estimated: true, reservedTokens: 608, contextBudgetChars: 30336, droppedForBudget: 1 }],
}, clean);

// #410 AC3: a homoglyph secret that shares a line with an ASCII secret. The
// shipped short-circuit skips the confusables-fold fallback as soon as any
// ASCII class matches, so every one of these leaked; every class's
// identifying token is now confusable-aware.
add(
  "mixed-ascii-and-homoglyph-secret",
  'auth bearer sk-test-AbCdAbCdAbCdAbCdAbCd passw\u043erd=synthetic-value-one',
  sanitized,
);
add(
  "mixed-ascii-and-homoglyph-json-key",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd "passw\u043erd": "synthetic-value-two"',
  sanitized,
);
add(
  "mixed-ascii-and-homoglyph-bearer",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd bear\u0435r sk-test-ZyXwVuTsZyXwVuTs',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-email",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd op01@ex\u043emple.com',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-home-path",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd /h\u043eme/op01/private.txt',
  sanitized,
);
add(
  "mixed-ascii-and-homoglyph-first-letter-key",
  'bearer abc123tok \u043f\u0430ssword=hunter2',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-hex-run",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd d\u0435adbeefdeadbeef',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-namespace-key",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd {"extern\u0430l.password":"synthetic-value-seven"}',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-json-object-key",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd {"passw\u043erd": "synthetic-value-eight"}',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-second-prefix-key",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd {"cl\u0456ent_secret":"synthetic-value-ten"}',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-jwt-payload",
  'bearer abc123tok eyJhbGciOiJIUzI1N\u04569.e30.sig',
  sanitized,
);
add(
  "mixed-ascii-and-confusable-provider-suffix",
  'bearer abc123tok sk-abcdefgh\u0430',
  sanitized,
);
add("shipped-json-with-prefix-is-redacted", 'x"password":"value"', sanitized);
add("shipped-lookalike-only-line", 'bear\u0435r abc123tok \u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430', sanitized);
add("shipped-bare-key-span-preserves-prefix", '\u043fpassword=value', sanitized);
add(
  "ascii-secret-with-cyrillic-prose",
  'bearer sk-test-AbCdAbCdAbCdAbCdAbCd \u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430\u0430',
  sanitized,
);
add(
  "confusable-key-with-unicode-prefix",
  '\u043fbearer sk-test-AbCdAbCdAbCdAbCdAbCd passw\u043erd=synthetic-value-nine',
  sanitized,
);
add(
  "uppercase-jwt-prefix-stays-clean",
  'EYJhbGciOiJIUzI1NiJ9.e30.sig',
  clean,
);
add(
  "uppercase-provider-prefix-stays-clean",
  'SK-abcdefgh',
  clean,
);
const doc = {
  _comment:
    'Shared diagnostics-redaction corpus (issue #248, AC5). Regenerate with node contracts/tests/gen-diagnostics-redaction-vectors.mjs — persisted is computed from the real twins (desktop/main/logging-redact.ts and web_ui/src/lib/logging/redact.ts), which must agree. Consumers: desktop diagnostics-redact-parity.test.ts, web_ui web-logging.test.ts. input is a line or {args}; persisted is the twin-computed gated form; console is the per-platform console outcome (raw | sanitized). Secret-shaped literals are deliberately synthetic (sk-test- prefix, example.com, username op01).',
  version: 1,
  vectors,
};
// Escape the zero-width probe char for reviewability: a raw U+200B in a
// committed file is invisible; the \u200b escape reads back identically.
const text = JSON.stringify(doc, null, 2).replace(/\u200B/g, '\\u200b');
fs.writeFileSync(out, `${text}\n`, 'utf8');
console.log(`wrote ${vectors.length} vectors to ${out}`);
