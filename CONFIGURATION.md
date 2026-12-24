# Configuration Guide

> **Scope note (issue #89):** this guide documents the **legacy Python harness** (`api_server.py` / `config.py`, the CI conformance surface), not the shipped v3 Electron desktop app. The desktop app is configured in-app (settings surface; profile model per docs/adr/0006-profile-model.md) and packages its models per ADR-0002 — no `RAG_*` environment variables are involved. Reranking here defaults to `cross-encoder/ms-marco-MiniLM-L6-v2` with `RAG_RERANKING_ENABLED=False` (config.py:66-72); the shipped v3 surfaces use `cross-encoder/ettin-reranker-32m-v1` (ADR-0001).

Comprehensive guide to configuring the Document Q&A Assistant, including environment variables, GUI settings, and RAG pipeline tuning.

## Table of Contents

1. [Overview](#overview)
2. [Environment Variables](#environment-variables)
3. [GUI Settings](#gui-settings)
4. [External model (OpenAI- and Anthropic-compatible endpoints)](#external-model-openai--and-anthropic-compatible-endpoints)
5. [App Settings (desktop and browser app)](#app-settings-desktop-and-browser-app)
   - [Browser app: Knowledge Packs and course player](#browser-app-knowledge-packs-and-course-player)
   - [Chat history encryption (browser app)](#chat-history-encryption-browser-app)
6. [Diagnostics Logging](#diagnostics-logging)
7. [LLM Backend Configuration](#llm-backend-configuration)
8. [RAG Pipeline Configuration](#rag-pipeline-configuration)
9. [Performance Tuning](#performance-tuning)
10. [Advanced Features](#advanced-features)
11. [Configuration File Formats](#configuration-file-formats)
12. [Troubleshooting Configuration](#troubleshooting-configuration)

## Overview

The Document Q&A Assistant offers multiple configuration options through:
- **GUI Settings Dialog**: User-friendly interface for most settings
- **Environment Variables**: Command-line and automation
- **Configuration Files**: JSON-based persistence
- **Command-Line Arguments**: Runtime overrides

**Configuration Storage**:
- GUI settings: `%LOCALAPPDATA%\\AFOMIS Help and Support\\settings.json`
- RAG config: `doc_qa_db/rag_config.json`
- Database: `doc_qa_db/` (ChromaDB storage)

## Environment Variables

Set environment variables before running the application or in your system's environment configuration.

### Core Variables

| Variable | Description | Default | Required |
|----------|-------------|---------|----------|
| `RAG_DB_PATH` | Vector database location | `./doc_qa_db` | No |
| `RAG_GGUF_PATH` | Path to GGUF model file | None | Yes for GGUF backend |
| `RAG_CHUNK_SIZE` | Document chunk size (words) | `512` | No |
| `RAG_CHUNK_OVERLAP` | Chunk overlap (words) | `100` | No |
| `RAG_N_RESULTS` | Context chunks to retrieve | `4` | No |
| `RAG_MIN_SIMILARITY` | Minimum similarity threshold | `0.3` | No |

### LLM Backend Variables

| Variable | Description | Default | Required |
|----------|-------------|---------|----------|
| `RAG_GGUF_PATH` | Path to GGUF model file | Bundled legacy-harness Gemma 4 E2B (the desktop app bundles the LFM lineup instead) | No |
| `RAG_FAST_PROFILE_PATH` | Optional smaller fallback GGUF loaded when the primary model fails the RAM gate | None (fallback disabled) | No |

### Performance Variables

| Variable | Description | Default | Recommended |
|----------|-------------|---------|-------------|
| `RAG_MAX_TOKENS` | Max response tokens | `512` | 512-1024 |
| `RAG_TEMPERATURE` | LLM temperature | `0.3` | 0.1-0.5 |
| `API_PORT` | API server port | `8080` | 8080 |
| `API_HOST` | API server bind address. Defaults to `127.0.0.1` (loopback only); set `0.0.0.0` to expose on your LAN — enable `ENABLE_AUTH=true` if you do | `127.0.0.1` | 127.0.0.1 |

### API Authentication Variables

| Variable | Description | Default | Required for Production |
|----------|-------------|---------|------------------------|
| `ENABLE_AUTH` | Enable API authentication | `false` | YES |
| `API_KEY` | API key for authentication | None | YES |
| `JWT_SECRET` | Secret for JWT token signing | Random | Recommended |
| `JWT_EXPIRATION_HOURS` | JWT token lifetime in hours | `24` | Optional |

#### Security Warning

⚠️ **Critical**: Leaving `ENABLE_AUTH=false` in production is a severe security risk. This disables authentication on your API, allowing unrestricted access to your application and potentially sensitive data. Always enable authentication in production environments.

#### Generating Secure API Keys

**Linux/macOS (OpenSSL)**:
```bash
# Generate a secure 64-character API key
openssl rand -hex 32

# Or generate a URL-safe base64 string
openssl rand -base64 32
```

**Windows (PowerShell)**:
```powershell
# Generate a secure 64-character API key
-[Convert]::ToBase64String((New-Object byte[] 32))

# Or generate a hex string (requires .NET 5+)
-([Security.Cryptography.RandomNumberGenerator]::Create()).GetBytes((New-Object byte[] 32))
-b2a
```

### RAG Advanced Variables

| Variable | Description | Default | Recommended |
|----------|-------------|---------|-------------|
| `RAG_RETRIEVAL_WINDOW` | Window expansion (chunks) | `1` | 0-2 |
| `RAG_HYBRID_SEARCH` | Enable BM25+Vector search | `True` | True |
| `RAG_RERANKING_ENABLED` | Enable cross-encoder reranking | `False` | True |
| `RAG_RERANKER_MODEL` | Reranker model name | `cross-encoder/ms-marco-MiniLM-L6-v2` | Same |
| `RAG_QUERY_TRANSFORM_ENABLED` | Enable query transformation | `False` | False |
| `RAG_INITIAL_RETRIEVAL_TOP_K` | Initial retrieval count | `12` | 10-30 |

### Embedding Variables

| Variable | Description | Default | Required |
|----------|-------------|---------|----------|
| `RAG_EMBEDDING_MODEL` | Embedding model name | `BAAI/bge-small-en-v1.5` | No |

## GUI Settings

### Accessing Settings

1. Launch the application
2. Click "⚙ Settings" button in the top bar
3. Configure options and click "Save"

### LLM Settings

#### GGUF Model Path

**Purpose**: Path to the GGUF format LLM model file

**Options**:
- Manual path entry with file browser
- Automatically detects models ending in `.gguf`

**Recommended Path**:
```
C:\Models\lfm2.5-2.6b\model.gguf
```

**File Requirements**:
- Must start with "GGUF" magic bytes
- Size: 1-4 GB for 2B-8B models
- Format: Q4_K_M (the quant packaged by ADR-0002 / issue #84; the desktop LFM quality
  model is 1,674,455,040 bytes (~1.7 GB))

**Bundled Model**:
The desktop app uses `lfm2.5-2.6b/model.gguf` (LFM2.5-2.6B, Q4_K_M, ADR-0002 as amended
by #156) staged under `models/`, with `lfm2-1.2b-rag/model.gguf` (LFM2-1.2B-RAG, Q4_K_M)
as the Fast tier; this model is automatically detected on first run if no custom model is
configured. The legacy Python harness keeps its own default Gemma 4 E2B artifact, which
#156 leaves out of scope.

**Troubleshooting**:
```
Error: Invalid GGUF file
Solution: Check file integrity and magic bytes
```

### RAG Settings

#### Chunk Size

**Purpose**: Number of words per document chunk

**Ranges**:
- 128-256: Small chunks, more precise context
- 256-512: Balanced (recommended)
- 512-1024: Large chunks, less overhead

**Trade-offs**:
- Smaller chunks: Better for long documents
- Larger chunks: Faster processing

#### Results to Retrieve

**Purpose**: Number of context chunks to fetch

**Ranges**:
- 1-3: Fast, less context
- 3-5: Balanced (recommended)
- 5-10: More context, slower

**Combined with Window Expansion**:
```
n_results=3, window=1 → 5 chunks total
n_results=3, window=2 → 7 chunks total
```

#### Max Tokens

**Purpose**: Maximum response length

**Ranges**:
- 256-512: Short answers (recommended)
- 512-1024: Medium answers
- 1024-2048: Long answers

**Trade-offs**:
- Smaller: Faster, more focused
- Larger: More detail, slower

#### Temperature

**Purpose**: LLM response creativity

**Ranges**:
- 0.0-0.2: Deterministic, factual (recommended)
- 0.2-0.5: Balanced
- 0.5-1.0: Creative

**Recommended Values**:
- Factual tasks: 0.1
- Creative writing: 0.7
- General use: 0.3

### Advanced RAG Settings

#### Hybrid Search

**Purpose**: Enable BM25 + Vector search with RRF fusion

**Status**: Enabled by default

**How it works**:
1. BM25 scores keyword matches
2. Vector embeddings score semantic relevance
3. RRF combines both ranked lists
4. Returns top N results

**Performance Impact**:
- Small (~5% overhead)
- Improves accuracy

#### Window Expansion

**Purpose**: Automatically fetch adjacent chunks around retrieved results

**Range**: 0-3 chunks

**Example**:
```
Query retrieves: Chunk 5, 7
Window=1: Also fetches Chunk 4, 6, 8
Window=2: Also fetches Chunk 3, 6, 9
Window=0: No expansion
```

**Use Cases**:
- Multi-part questions
- Detailed explanations
- Context continuity

#### Cross-Encoder Reranking

**Purpose**: Rerank retrieved chunks for better relevance

**Model**: `cross-encoder/ms-marco-MiniLM-L6-v2` (Python-harness default, disabled by default; shipped v3 surfaces use `cross-encoder/ettin-reranker-32m-v1` per ADR-0001)

**Impact**:
- Increases accuracy (~10-20%)
- Slower retrieval (~2x time)

**Recommendation**:
- Enable if quality is critical
- Disable for speed


## External model (OpenAI- and Anthropic-compatible endpoints)

The browser app and the desktop app can send answer generation to a model served somewhere
else instead of the local model: a server on this computer (LM Studio, Ollama, llama-server,
vLLM), a server on your LAN, or a cloud provider with an API key (OpenAI, Anthropic,
OpenRouter). The decision and its security consequences are recorded in
`docs/adr/0011-external-model-endpoints.md`.

- **Off by default and opt-in.** A fresh install never contacts an external model. Nothing is
  sent until you turn on "Use external model" and enter a base URL.
- **Grounded by default.** Retrieval over your documents still runs locally. Only the
  question, the retrieved passages and a bounded window of recent conversation are sent to the
  endpoint, and answers keep their citations and sources. Because the retrieved passages are
  document text, that text leaves your machine for the endpoint you configured.
- **Direct chat is a separate opt-in.** "Direct chat (no document grounding)" is off by
  default. When on, the question and recent conversation are sent with no retrieval, and the
  answer is labelled "General knowledge".
- The old "Provider server (OpenAI-compatible)" inference-mode choice is gone. A stored
  provider configuration from the previous release is migrated once automatically: in the
  browser app into the External model settings (as Direct chat, as before); in the desktop app
  into the desktop backend's settings, with the legacy renderer copy, including its key,
  deleted.

### Setup (Settings → Model & connection)

The same controls appear in the browser app and the desktop app:

1. **Use external model** — the switch.
2. **Protocol** — "OpenAI-compatible" or "Anthropic-compatible".
3. **Base URL** — the server root, for example `http://localhost:1234`. See the URL rules
   below.
4. **API key** — a password field. Local servers usually need none.
5. **Model** — type the model id, or pick it from the list that "Test connection" fills in.
6. **Test connection** — lists the server's models and checks the chosen model. In the desktop
   app it tests the draft values without saving anything. It gives up after 30 seconds in
   total, including every page of a paged model list, and stops at once if the app window
   closes or reloads while it is running.
7. **Direct chat (no document grounding)** — the toggle described above.
8. **Remember API key in this browser** — browser app only (see Key storage).

**Response limits (both apps).** An endpoint may send at most 1 MiB per streamed line or
event, 8 MiB in total for a streamed answer, 8 MiB for a non-streamed answer, 4 MiB for a model list (all pages combined) and 64 KiB
of an error body. A response over a limit stops the request with a "server" error; an
oversized error body is cut rather than rejected, so a 401 or 404 is still reported as an
authentication or model error. In the desktop app an endpoint's error body must also finish
within 15 seconds. If saving desktop settings fails, the app restores the previous settings,
including the stored API key and the origin it is bound to; the error says "nothing was
changed" only when that restore fully succeeded, and otherwise names what could not be
undone.

### URL rules

One policy applies in both apps (`web_ui/src/lib/llm/endpoint-policy.ts`,
`desktop/main/security/endpoint-policy.ts`; shared vectors in
`contracts/endpoint-policy-vectors.json` and
`contracts/endpoint-policy-vectors.supplemental.json`):

- **Loopback** (127.0.0.0/8, `::1`, `localhost`) and **private network** (10.0.0.0/8,
  172.16.0.0/12, 192.168.0.0/16; IPv6 ULA fc00::/7; names ending `.local`, `.lan`,
  `.home.arpa` or `.internal`) may use `http` or `https`.
- **Every other host is public and requires `https`.** This includes 100.64.0.0/10
  carrier-grade NAT addresses such as Tailscale: use `https`, or a `.lan` / `.internal` name
  that you control. A single-label name such as `http://gpu-box` also counts as public: use
  `gpu-box.lan` or the IP address.
- **Always refused:** cloud metadata (169.254.169.254, `fd00:ec2::254`,
  `metadata.google.internal`), link-local (169.254.0.0/16, fe80::/10), `0.0.0.0` and `::`,
  multicast and broadcast addresses, URLs containing `user:password@`, and any scheme other
  than `http` or `https`.
- Numeric IPv4 spellings (decimal, octal, hex, short forms such as `127.1`) and IPv6 forms that
  embed an IPv4 address (`::ffff:...`, SIIT `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`, local-use
  NAT64 `64:ff9b:1::/48` in its `/96` layout, 6to4 `2002::/16`) are classified by the embedded
  address. Teredo (`2001::/32`) is refused when either IPv4 address it carries is refused and is
  otherwise public (https required, refused in air-gapped builds). Local-use NAT64 addresses
  outside the `/96` layout are refused.

In the desktop app a refused URL is a 422 whose message names the rule.

### Providers and base URLs

Each entry gives the protocol and a base URL example. Pick the protocol first; the base URL is
the server root.

- **OpenAI** — OpenAI-compatible protocol, base URL `https://api.openai.com`. Needs an API
  key.
- **Anthropic** — Anthropic-compatible protocol, base URL `https://api.anthropic.com`. Needs
  an API key. From the browser app the header `anthropic-dangerous-direct-browser-access: true`
  is sent automatically.
- **OpenRouter** — OpenAI-compatible protocol, base URL `https://openrouter.ai/api`. Needs an
  API key.
- **LM Studio** — OpenAI-compatible protocol, base URL `http://localhost:1234`. For the browser
  app, enable CORS in LM Studio's server settings.
- **Ollama** — OpenAI-compatible protocol, base URL `http://localhost:11434`. For the browser
  app, set `OLLAMA_ORIGINS` to the app's origin if it is not one of Ollama's default allowed
  origins.
- **llama-server** — OpenAI-compatible protocol, base URL `http://localhost:8080`. For the
  browser app, allow the app origin with `--cors-origins` or the equivalent option your
  llama-server version supports.
- **vLLM** — OpenAI-compatible protocol, base URL `http://localhost:8000`. A server on your
  LAN works the same way, for example `http://192.168.1.20:8000`.

A `/v1` suffix on the base URL is optional.

When the browser app itself is served over https, the browser blocks plain-http model servers
(mixed content) and Chromium may ask for permission to reach the local network; use https on the
model server, or the desktop app.

### CORS

- **Browser app:** the browser calls the endpoint directly, so the endpoint must allow the
  app's origin (CORS). If "Test connection" fails against a server you know is running, check
  the server's CORS or allowed-origins setting first; the error is reported as a network/CORS
  error. Cloud providers differ: Anthropic accepts browser calls only with the header above;
  check your provider's documentation for the others.
- **Desktop app:** CORS does not apply. The desktop backend makes the request, not the
  renderer, so no server-side CORS setting is needed.

### Airgap builds

Airgap builds refuse public hosts; loopback and private-network endpoints still work.

- Browser app: the build made with `npm run build:airgap` (`VITE_AIRGAP=1`).
- Desktop app: when the installer resources manifest (`installer-resources/manifest.json`,
  field `"airgap": true`, staged by `desktop:build`) says so, or when the environment variable
  `TRAININGAPP_AIRGAP=1` is set. The environment variable can only tighten the restriction.
  To produce an air-gapped desktop build, set `TRAININGAPP_INSTALLER_AIRGAP=1` for
  `npm run desktop:build` (or pass `--airgap` to `desktop/scripts/build-installer-manifest.mjs`);
  every build writes the field explicitly as `true` or `false`.
  The manifest flag is not signed: it is protected only by write access to the install
  directory (administrator for per-machine installs, none for portable builds).

An airgap build silently refuses (disables) a previously stored public external endpoint (for example one saved before upgrading to an airgap build): the desktop app drops the stored base URL when it starts and turns the external model off. This is reported only in the backend log; Settings shows the external model as off with an empty base URL. Point it at a loopback or private-network server to use the external model again.

### Key storage

- **Browser app:** the key is stored in this browser. While "Remember API key in this browser"
  is on it is kept in `localStorage` (`external-provider-apikey`); otherwise it is kept in
  `sessionStorage` and cleared when the browser session ends. The rest of the configuration
  (never the key) is in `localStorage` (`external-provider-config`). Clear Cache removes both.
  Any script running in the page can read a browser-stored key.
- **Desktop app:** the key is encrypted with Electron `safeStorage` (Windows DPAPI, macOS
  Keychain, Linux secret service) in the profile directory (`secrets.bin`). If the operating
  system offers no encryption the key is kept for the current session only and the panel says
  "Key kept for this session only". The renderer never stores the key or receives it back
  (it holds the key only while you type it and sends it once with the save); it is never
  written to `settings.json` or `external.json`, never returned by any endpoint and never
  logged.
- **Both apps: the key is bound to its origin.** A saved key is bound to the endpoint origin
  (`scheme://host:port`, compared case-insensitively with default ports dropped, so
  `https://api.example.com` and `https://api.example.com:443` are the same origin while
  `http://localhost:1234` and `http://127.0.0.1:1234` are not) it was entered for. If you point
  the base URL at a different origin the key is NOT sent there (neither for answers nor for
  "Test connection"); the panel says "Your saved key is for <origin>. Enter the key for this
  server to use it." Entering the key again binds it to the new origin. Changing or clearing
  the base URL never moves the key to another origin, and pointing back uses it again. A key is
  saved only together with the base URL shown in the panel; while that field is empty or shows a
  refused URL the key is not saved: it is saved only with the next valid base URL you enter
  (never with one saved earlier unless you enter it again), as the panel says. The
  browser app keeps the bound origin next to the key (`external-provider-apikey-origin`, in the
  same storage); a key saved by an earlier version without an origin is bound to the base URL
  saved with it, or discarded if there is none.

### Browser app transport limits

The browser app uses `redirect: 'error'` (redirects are never followed, so a key is never
replayed to another host) and omits credentials. A browser cannot resolve DNS, so it cannot
check what a name resolves to; the desktop app does. When a key would be sent over plain
`http` to a network (non-loopback) host the panel warns.

### Desktop app transport

The desktop backend (Node main process) makes all external calls
(`desktop/main/backend/net/guarded-request.ts`); the renderer's content-security policy is
unchanged. For each request it resolves the host name and refuses if any resolved address is
cloud metadata, link-local or unspecified; requires the answers to match the name's class (a
private name may resolve only to private or loopback addresses, a loopback name only to
loopback); connects to the validated address with the lookup pinned; and follows no redirects.

- **Timeouts:** 10 minutes for the first byte (cold model loads and long prompt evaluation
  legitimately take minutes) and 2 minutes of silence between streamed chunks. Stop cancels the
  request. Both limits are configurable (issue #351): `PUT /settings` accepts
  `external.firstByteTimeoutMs` and `external.idleTimeoutMs` — integers between 1000 and
  2147483647 ms; absent keys keep the defaults, and the desktop renderer's chat watchdog
  follows a raised first-byte limit instead of clipping it. The Settings → Model & connection
  panel discloses the active limits and lets you save them (browser mode stores them with the
  rest of the connection; desktop mode PUTs them like the other external settings).
- **Certificates:** Node's bundled CAs plus the operating system's certificate store are
  trusted; `NODE_EXTRA_CA_CERTS` is also honoured, which is the way to trust a corporate or
  private CA.
- **Proxies:** not used in this release. A public endpoint reachable only through a mandatory
  HTTP proxy will not work; loopback and LAN endpoints are never proxied.
- **Settings channel:** `PUT /settings` accepts `external.enabled`, `external.protocol`
  (`openai` or `anthropic`), `external.baseUrl`, `external.model`, `external.apiKey`
  (write-only; an empty string clears it), `external.grounded` and, since contract v2.7.0
  (issue #351), `external.firstByteTimeoutMs` / `external.idleTimeoutMs` (integer ms; an
  out-of-range value is refused with 422 and, at boot replay, dropped while its valid
  siblings still apply). `GET /settings` returns the same fields without the key, plus
  `external.apiKeySet`, `external.apiKeyPersisted`, `external.apiKeyBoundOrigin`,
  `external.airgap` and the two timeouts as their EFFECTIVE numbers (the configured value or
  the default). The non-secret settings are saved in
  `<profile dir>/external.json`, not `settings.json`, so older app versions still load
  `settings.json`. The sidecar is FORWARD-ONLY for the two timeout keys: a build from
  before contract v2.7.0 refuses an `external.json` carrying them as an unknown setting and
  then disables the external endpoint (logged), so the downgrade recipe is to remove
  `external.firstByteTimeoutMs` and `external.idleTimeoutMs` from that file before running
  an older build (the API key itself stays in the platform secret store and is unaffected).
  `POST /settings/external/test` tests a draft connection without saving.
  A `settings.json` that still carries `external.*` keys (older build, hand edit, backup
  restore) is rewritten without them at startup — the external model does not apply from
  that file and no plaintext key is kept on disk from a file the app can parse. A file that
  cannot be parsed at all is left untouched (treated as absent; the external model stays
  off), and if the rewrite itself fails, the backend refuses to start with a visible error
  dialog naming the file rather than keep the key.
- **No local model files needed:** with the external model on, the desktop app does not need
  the local GGUF model files (no missing-model overlay, no local warm-up), and
  `GET /status/models` reports engine `external`.

### Errors

Errors name the fix: authentication (401/403: check the API key), unknown model (404 or not in
the list: pick a model from the list), network/CORS (cannot reach the server: check that it is
running, the base URL and, in the browser app, the server's CORS setting) and timeout.

### What this does not change

The Python `api_server.py` has no external backend and is unchanged. The desktop app's
"API Server" inference mode is different: it means the desktop app's own built-in backend
(the `/ask` contract), not an external endpoint. The browser app has no API-server mode.

## App Settings (desktop and browser app)

This section covers the Settings page of the shipped app (`web_ui/src/pages/SettingsPage.tsx`)
in both the desktop app (Electron) and the browser build. Every control either takes effect on
the path the app is actually using or is hidden with a one-line reason.

### Inference modes

- **Browser-local**: the model runs in the browser (wllama on the CPU, or WebLLM on WebGPU).
- **API Server**: the desktop app's own built-in backend. It exists **only in the desktop app**.
  The browser build has no API-server mode: a browser profile that stored the old
  `mode: "api"` is migrated once to Browser-local on load, its stored server URL is dropped,
  and its engine, response-quality and external model choices are kept. The migration is one-way.
External endpoints are not an inference mode: they are the External model setting (see the
section above), which you can use from either mode.

Mode-specific controls are shown only where they can act: Browser Engine, browser memory use
and Hardware Capability only in Browser-local mode; the desktop inference profile only in the
desktop app's API Server mode.

### Response Quality presets (desktop backend)

In the desktop app each preset is a backend setting: choosing one PUTs its full patch to the
desktop backend (`PUT /settings`), in any inference mode
(`web_ui/src/lib/rag/rag-presets.ts`, `DESKTOP_PRESET_SETTINGS`):

| Preset   | `rag_n_results` | `rag_reranking_enabled` | `rag_max_tokens` | `rag_temperature` |
|----------|-----------------|-------------------------|------------------|-------------------|
| Fast     | 5               | false                   | 384              | 0.3               |
| Balanced | 8               | true                    | 512              | 0.3               |
| Quality  | 10              | true                    | 1024             | 0.2               |

In the browser build the preset applies to browser-local chat only (there is no backend to
write).

**Precedence.** For `rag_reranking_enabled`, `rag_max_tokens` and `rag_temperature` an
**explicitly set** value wins. Otherwise reranking follows the retrieval environment default
(`TRAININGAPP_RETRIEVAL_RERANK`, default off — `desktop/main/backend/retrieval/config.ts`) and
answer length/temperature follow the inference profile (Quality 1024 / 0.2, Fast 384 / 0.3 —
`desktop/main/backend/inference/llama-engine.ts`). Fresh installs and existing profiles without an override
use hybrid retrieval. The cosine floor can reject every candidate. In ADR-0007 calibration
it missed 27 of 71 relevant pairs and reduced first hits from 40/50 to 31/50. An explicit preset value keeps winning over the inference
profile until it is reset. Reranking can only run when a reranker was built at startup; when
none was, the preset cards say "Reranking unavailable on this installation" and reranking is
effectively off. In particular, with `TRAININGAPP_RETRIEVAL_RERANK=false` no reranker is built at
startup, so an explicit `rag_reranking_enabled: true` has no effect and the UI shows "Reranking
unavailable on this installation".

**Prompt budgets.** Desktop estimates one token per common BMP CJK character to retain
more history and evidence. This can underestimate rare characters. The browser has no
shared loaded tokenizer and reserves three tokens per BMP CJK character for UTF-8 byte
fallback, which can shorten context. Both reserve four tokens per supplementary code
point (including rare Han and emoji) and three per unpaired surrogate or replacement
character. These are estimates, not exact model token counts.

**Reset.** "Reset to defaults" sends `PUT /settings {"reset": ["rag_n_results",
"rag_reranking_enabled", "rag_max_tokens", "rag_temperature"]}`. `reset` is a request
directive, never a stored key: it must be the only property of the request, it restores the
named `rag_*` keys to their defaults, removes them from the explicit set and from the persisted
`settings.json` sidecar, and is never replayed at startup. Unknown keys are rejected with 422
and nothing is committed.

**What GET /settings reports (desktop backend).** The flat keys keep their names but carry
**effective** values — what the next query uses — so the desktop's flat `max_tokens`,
`temperature` and `reranking_enabled` are profile- and environment-dependent and differ from
the Python backend's flat defaults by design. Optional properties explain the values
(`desktop/main/backend/engine.ts`; `contracts/api.openapi.yaml` `SettingsResponse`):

- `explicit_keys` — the `rag_*` keys a client explicitly set;
- `requested` — the explicit preset values (`null` when not set);
- `effective` — the preset values the next query uses;
- `reranking_available` — whether a reranker can run;
- `not_applied` — every stored keyspace key with no desktop reader. Today that includes
  `rag_chunk_size`, `rag_chunk_overlap`, `rag_min_similarity`, `rag_hybrid_search`,
  `rag_retrieval_window`, `rag_initial_retrieval_top_k`,
  `rag_rerank_top_k` and the stored `rag_packs_recency_*` values (pack recency comes from the
  `TRAININGAPP_PACKS_RECENCY_*` environment variables). These keys are validated and saved
  but do not change desktop behavior; `rag_min_similarity` and `rag_hybrid_search` stay
  unwired on purpose (the calibrated relevance floor of ADR-0007 governs, and fused scores are
  not cosine similarities). `rag_context_truncation` left this list in issue #157: the
  desktop local path now reads it as an additional CHARACTER ceiling on the assembled
  grounded context (`min(context-window-derived budget, rag_context_truncation)` — it
  can only tighten the bound, never loosen it). In stub mode, and whenever an external
  provider is active (that path retrieves without a ceiling), the key honestly stays
  in `not_applied`.

The Settings page derives the selected preset from these values: a preset is shown only when
every explicitly set preset key matches it; otherwise it shows "Custom server settings", or
"Using server defaults" when nothing is set. When `rag_n_results` is the only explicit key
(settings saved before presets wrote all four keys), the matching preset is shown with "Re-select
a preset to apply its reranking and answer settings": the backend is then not applying that
preset's reranking, answer length or temperature, and selecting the preset again applies them.

### Clear Cache

Clear Cache removes, in this browser profile: the document library and its keyword/vector
indexes, downloaded WebLLM weights, and every saved
setting registered in `web_ui/src/lib/storage/persisted-keys.ts` (inference mode, browser
engine and response-quality choices, theme, external model connection and API key, sidebar state,
last-opened course, course progress, pack update setting, the workstation inactivity auto-clear
threshold, and the enhanced-logging
diagnostics choice), and the browser app's installed Knowledge Packs and
courses. It keeps your chat history (conversations, stored separately from the
document library) and the internal bookkeeping keys (the profile id, the registered-profiles
registry, the conversation-clear-protocol record, the legacy-adoption done marker, the migration
marker, the re-index notice flag and the chat-history encryption secret), then
reloads the page. Orphaned namespaces from unregistered profiles are no longer touched by Clear
Cache — that data is managed explicitly under Settings → Profile data (Adopt or Delete). The
desktop app removes the same browser-side data from its app window (the
browser-side document and index databases, downloaded browser-model files and saved settings);
it also keeps chat history and does **not** touch documents or settings stored by the desktop
backend — remove those documents from the Documents page.

The inactivity auto-clear counts input in the app window. A course runs in its own frame, so the
clear also waits while a course has focus on a visible page, but not longer than 60 minutes after the
last input in the app window.

### Chat history encryption (browser app)

The browser app stores chat history (each conversation's title and messages) in this browser
profile's IndexedDB **encrypted at rest** (AES-GCM; each registered profile uses its own key).
New history is encrypted as it is written; history that predates this feature is encrypted the
first time the app opens it after the upgrade. The key secret for each profile is 32 random
bytes kept in the browser profile's local storage (`doc-qa-profile-secret`), together with the
other internal bookkeeping keys — Clear Cache keeps it, so history survives Clear Cache.
Removing a profile under Settings → Profile data deletes that profile's history but leaves its
former secret entry behind; the leftover is inert once the stores are gone (a fresh profile mints
its own secret). Note deletion can be blocked while a connection is open — until a blocked
deletion completes, the leftover secret still unlocks the stores that still exist.

Deleting a conversation advances the stored conversation epoch in the same transaction as the
delete. Other tabs' pending saves captured under the older epoch are aborted as stale no-ops;
each tab rebinds on its next write, so one peer delete does not disable later saves.

Each applied delete also leaves one permanent, id-sized `legacy-tomb:<id>` metadata entry for
that profile. Legacy or mixed builds can recreate old shared-store rows, so adoption filters
these ids permanently; tombstones are not removed by clear repair. If an old writer observes a
delete's epoch advance, skips its owed clear, and then falsely marks that goal complete, the
next boot or cross-tab completion signal repairs only rows lacking the matching profile/goal
signals. A current-build true clear writes a durable `cleared-goal` marker in the same transaction.
For a legacy true clear that cannot write that marker, delete evidence records the pre-delete epoch;
if that epoch already reached the goal, repair knows the clear executed and leaves post-clear rows
alone. Current-goal priority and these two signals exclude over-wipe. One bounded mixed-version
residual remains: on the no-Web-Locks old-wins path, a row created in the tiny window after the
pending-clear write but before the old skip can carry the pending goal and is kept rather than
wiped (bounded under-wipe only).

What this protects: the stored history against casual inspection of browser storage and against
one registered profile reading another profile's history on a shared workstation. What it does
not protect against: someone (or some software) with full access to the browser profile itself —
the secret lives in the same browser profile as the encrypted history, so full-profile access
defeats it. It also does not apply to the document library, its search indexes, Knowledge Packs,
your saved settings, or anything stored by the desktop backend — those keep their existing
storage.

Performance note: deriving the per-profile key (PBKDF2, 210,000 iterations) happens once per
profile per app session, and the first app start after the upgrade spends a short extra moment
re-encrypting existing history once. Writes re-probe the stored history's key state before
persisting, which reads the store and trial-decrypts its envelopes (proportional to history size
per write); a search enumerates the store's keys up front (bodies stop at the match budget, and
cancellation halts both phases). If a stored row ever fails authentication, writes are refused
until the store is repaired — fail-closed by design rather than writing beside a corrupt row. Rolling back to an older release afterwards leaves the
stored history unreadable to that older release (the rows are opaque to it); installing this
release again restores the history unchanged.

If the secret entry is lost or corrupted, the encrypted history cannot be
recovered — this fails closed by design rather than falling back to plaintext. The design
protects confidentiality of stored history; it does NOT provide tamper-evidence or anti-rollback:
an older envelope restored into storage still authenticates, and history ordering can be replayed
undetected.

Also on boot, the app deletes the obsolete `doc-qa-settings` IndexedDB store, a leftover of a
pre-profile settings design that no release reads anymore.

### Browser app: Knowledge Packs and course player

The browser app installs Knowledge Packs and plays training courses like the desktop app
(ADR-0012). Pack files are kept in this browser profile's private storage (OPFS); the Packs panel
shows how much browser storage is used and available, and an install is refused when the free
browser quota is less than twice the pack's unpacked size. Supported browsers: current Chrome and
Edge. Firefox is supported (verified by the browser e2e suite in CI). Safari and every other WebKit browser (all iOS/iPadOS browsers) are not supported.

Course content runs on a separate **player origin** so it can never read the app's data. The
app (not the host) answers course files with the training CSP, whose `worker-src` admits only
`blob:`, the open course's own files and the course service worker's script (which answers a worker request with 404), so a course cannot start one of the app's own scripts on
that origin as an unconfined worker (ADR-0012). The player origin is resolved once at app start,
in this order:

| Source | Example | Notes |
| --- | --- | --- |
| `player-origin.json` next to `index.html` (runtime) | `{"playerOrigin": "https://player.example.com"}` | For a prebuilt archive hosted behind a server. Fetched same-origin with a 2 s bound; an HTML answer is ignored |
| `VITE_TRAININGAPP_PLAYER_ORIGIN` (build time) | `https://player.example.com` | Baked into the build |
| loopback alias (default) | app `http://localhost:4173` -> player `http://127.0.0.1:4173` | Works with the bundled static servers (`vite preview`, `vite dev`, `serve-offline.mjs`, `start.ps1`), which bind 127.0.0.1. Not with `api_server.py`, which is not a player host (below) |

A configured value must be a bare origin (no path, query, fragment or credentials), must differ
from the app origin, and must be `https:` unless its host is `localhost`, `127.0.0.1` or `[::1]`;
otherwise it is ignored. If nothing resolves (for example the app is opened on a LAN hostname
with no configured player origin) course playback is disabled with an explanation; pack install
still works. Hosting the app on a non-loopback name therefore needs a second hostname for the
player, answered by a static-only host that serves the same files (not `api_server.py`).

The server that answers the player origin must serve **only static files**: no API routes,
proxies or authenticated endpoints. Course JS can still send GET requests to any path of that
server by navigating its own frame or the app's boot frame (`/training-boot.html`, same origin;
the request leaves even though the answer is never shown). It must:

- serve `/training-boot.html` and `/training-boot.js` with
  `Cross-Origin-Resource-Policy: cross-origin` (and the app's `Cross-Origin-Embedder-Policy:
  require-corp`), and serve `/training/sw.js`;
- answer every other `/training/*` path with 404, not the app shell;
- serve `/training-boot.html` with the restrictive header CSP `default-src 'none'; script-src
  <player origin>/training-boot.js; worker-src <player origin>/training/sw.js; connect-src
  'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors <app
  origin>`, so only the app can frame it, nothing in it can fetch or submit anywhere, and it can
  run no script or worker but its own two files;
- send `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` on every
  other response, errors included. Course content cannot frame another player-origin page that
  would run under a weaker policy than its own, the app is never shown inside a frame, and a
  framed app also refuses to play courses.

`vite preview`, `web_ui/scripts/serve-offline.mjs` (run by `start.command`) and
`web_ui/scripts/start.ps1` (run by `start.bat`) already do. `vite dev` does too, but it also
serves `/@fs/` and proxies `/api` and `/auth`, so play only trusted courses under `npm run dev`.
The app also sandboxes the boot frame (`allow-scripts allow-same-origin`), so course JS that
scripts it gets no popups or top-level navigation from it either. The bundled hosts compute
`<player origin>` from the Host the boot page was requested on and `<app origin>` as its loopback
alias. Any other Host gets `'none'` for all three, which turns course playback off rather than
weakening it. A separately configured player host must send the same headers, with `frame-ancestors` naming its app origin and the script and worker sources naming its own origin. The bundled servers cannot be that host: they derive these origins only for the loopback alias of their own port, so their boot page refuses any other app origin, and the Training page then reports that the player service did not start. Navigation is covered by the app itself, not by the host: once
the player origin resolves, the browser app adds a `frame-src <player origin>` policy to its own
page. A course therefore cannot navigate its own frame, or the boot frame, to another web
address (ADR-0012, threat model item 6). Nothing needs to be configured on the host for this;
a host must not send its own `frame-src` for the app pages either, because it would combine
with the app's. Chromium's CSP does not cover WebRTC or DNS prefetch, on either app.

`api_server.py` is not a player host: when it serves the web archive it answers the boot files,
`/training/sw.js` and every `/training/*` path with 404, and the Training page says course
playback is not available on this host. Packs still install there. To play courses from an app
served by `api_server.py`, name a separate static player host in `player-origin.json`; that host
must send the headers above for the `api_server.py` app origin (see the previous paragraph).

Build-time pack trust policy (same meaning as the desktop `TRAININGAPP_PACKS_*` variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `VITE_TRAININGAPP_PACKS_REQUIRE_SIGNATURE` | off | `1`/`true` refuses unsigned packs |
| `VITE_TRAININGAPP_PACKS_TRUSTED_KEYS` | `[]` | JSON `[{"key_id","public_key"}]` (base64 DER SPKI); malformed input trusts nothing |
| `VITE_TRAININGAPP_PACKS_EMBEDDING_MODEL_ID` | `bge-small-en-v1.5` | Embedding-model gate target |
| `VITE_TRAININGAPP_UPDATE_TRUSTED_KEYS` | the desktop feed key | Update-feed trust anchor |

## Diagnostics Logging

Both apps log diagnostics by default (issue #248). Nothing is configured, networked, or uploaded:
every log stays on the device, and there is no telemetry transport by design (offline/airgapped).

### Defaults and persistence authorities

| Surface | Default | Persistence authority |
| --- | --- | --- |
| Desktop main process + renderer file log | `info` level, always on | `<profileDir>/diagnostics-settings.json` (`{"enhancedLogging": boolean}`; the Electron main process is the sole authority — the renderer keeps no localStorage copy inside Electron) |
| Browser app ring buffer | `info` level, always on | localStorage key `diagnostics-enhanced-logging` (`"1"` = on), registered in `web_ui/src/lib/storage/persisted-keys.ts` (cleared by Clear Cache) |
| Enhanced logging toggle (Settings → Storage & privacy) | off | Applies live to BOTH processes with no restart; toggling off restores `info` |

A missing or corrupt diagnostics sidecar reads as `enhancedLogging: false` and is never fatal.

### What is kept, and for how long

- **Desktop**: a synchronous, size-rotated file under `<userData>/logs/` — `main.log`,
  `main.log.1`, `main.log.2` (rotation happens before the write that would exceed the cap;
  the chain is `main.log.2` deleted, `main.log.1` → `main.log.2`, `main.log` → `main.log.1`),
  5 MiB per file (3 files, ~15 MiB total). The file holds main-process console lines, renderer
  entries forwarded over IPC (stop-and-wait, exactly-once delivery), captured uncaught
  exceptions (via `uncaughtExceptionMonitor` — the default termination behavior is unchanged),
  unhandled rejections in the main process (one error entry each; Electron's own default is
  warn-and-continue, so termination behavior is unchanged there too — a plain Node runtime
  would crash by default, and the listener is installed only in the Electron main process),
  GPU-process crashes, renderer-process crashes and preload errors.
- **Browser**: a volatile in-memory ring of the last **5,000 ADMITTED entries** (oldest
  dropped). The ring is not persisted across reloads. A second instance of the desktop app
  never writes to (or rotates) the primary instance's log: it is refused the single-instance
  lock before its file sink ever activates, and the pre-activation quit-flush is itself
  guarded to run only in the process that OWNS the lock (`app.hasSingleInstanceLock`,
  checked at flush time), so a second instance cannot append to the primary's log on quit
  either.

### Transport policy (the explicit three-way console rule)

Every rendered line is classified by the shared redaction gate
(`web_ui/src/lib/logging/redact.ts` and its semantic twin `desktop/main/logging-redact.ts` —
persisted bytes are identical on both platforms by contract):

1. **Clean line** → the console transport passes it through unchanged, with its original
   arguments (existing devtools behavior preserved).
2. **Sensitive line matching an `AC7_PINNED_LINE_TEMPLATES` pattern** (desktop only) → the
   console transport passes it through RAW. This is the FINITE exception exactly as broad as
   the frozen logline contract sweep's protection (the pack-manager sha/manifest-path lines);
   `desktop/src/__tests__/diagnostics-console-composition.test.ts` structurally pins the
   template inventory against that corpus in both directions, and per-template near-miss
   negatives fall through to the sanitized form, so the exception can never silently widen.
3. **Any other sensitive line** → the console receives the once-called single-string form
   `[sanitized] <redacted line>` (the sensitive values leave the console surface).
4. **Persisted transports — the file log, the renderer ring, IPC-forwarded entries, and every
   export-bundle field — are ALWAYS gated on both platforms, with no exceptions.** A pinned
   line's persisted form is the redacted form.

Classification-failure outcomes: when the classifier cannot establish a line's safety, the
console line is SUPPRESSED and the entry is DROPPED from all persisted sinks, with one safe,
non-recursive warning per session (a failing warning is swallowed silently). A pinned line
still passes the console raw in that case — template matching does not depend on the
redactor. When only the later persisted redaction fails, the console keeps its policy outcome
and the persisted entry is dropped with one warning.

### Redaction classes and limits

Applied to every persisted (and sanitized console) line, in a fixed order, by the shared
corpus-pinned classifier (`contracts/diagnostics-redaction-vectors.json`):

| Class | Matches | Replacement |
| --- | --- | --- |
| bearer scheme | `bearer <token>`; the scheme letters also recognize curated Cyrillic, Greek and small-cap lookalikes | `[redacted]` |
| JWT | `eyJ...` (2-3 base64url segments); the identifying prefix and payload recognize curated lookalikes | `[redacted]` |
| kv secrets | `password`, `passwd`, `token`, `secret`, `credential`, `api-key`/`api_key`/`apikey`, `authorization`, `cookie`, `session-id`/`session_id`/`sessionid`, in `key=value`, `key: value` and JSON shapes — optionally under dotted namespace segments (`"external.apiKey"`, `"db.password"`), including the SecretStore entry names (`external-api-key`); sensitive morphemes and dotted namespace characters recognize curated lookalikes | `[redacted]` |
| provider keys | `sk-...`; the prefix and key characters recognize curated lookalikes | `[redacted]` |
| long hex | runs of 16+ hex-like characters; in the expanded matcher a run must contain at least one ASCII hex character | `[redacted-hex]` |
| user-home paths | Windows and unix home prefixes including the username; the literal path segments recognize curated lookalikes | `<user-dir> prefix` |
| emails | address shapes, including curated lookalikes in the address parts | `[redacted-email]` |

The expanded matcher recognizes only the curated Cyrillic, Greek and small-cap lookalikes
in the redaction table, not arbitrary non-Latin letters. The expanded bare-key matcher uses
ASCII lookarounds rather than JavaScript `\b`, which cannot start a match on a lookalike
letter; the JSON-key matcher retains its shipped no-boundary shape. When an expanded key
matches, its own name is folded to canonical ASCII and only that key
span is rewritten; the key's value is redacted as usual, and the rest of the line is left
alone by that match. The expanded hex matcher also requires an ASCII hex character, so it
does not newly classify an all-lookalike run as hex on a mixed line.

The shipped whole-line fold fallback is retained: when the shipped ASCII pass finds no
match, the classifier folds the line and retries the shipped classes. This still redacts a
line containing only a lookalike secret (including the pinned lookalike-only corpus shape).
The fallback can therefore fold other lookalikes on that line; it is distinct from the
expanded mixed-line pass, which folds only a matched key span. The corpus also pins ordinary
non-English prose unchanged. Serialization of captured objects denies the fields `text`,
`content`, `prompt`, `query`, `chunks`, `documents`, `body`, `payload`, `answer`, `response`,
`context` and `message` (`[redacted-field]`), caps depth at 2 and arrays at 20 members, and
renders errors as `name: message`. Lines are redacted BEFORE truncation; the per-line budget
is 2,000 characters (`…[truncated]` suffix), so a secret straddling the cut can never survive
as a fragment.

### Export diagnostics

Settings → Storage & privacy → **Export diagnostics...** writes a JSON bundle to a
user-chosen destination (nothing is sent anywhere):

- **Desktop**: a native save dialog, then an atomic write (tmp + fsync + rename). The bundle
  carries the log files in full, the profile sidecars (`settings.json`,
  `diagnostics-settings.json`, `gpu-probe.json` with missing/corrupt markers) and the GPU
  adapter/verdict summary — every field gated through the same classifier. A destination
  canonically equal to a live file (the logs, the sidecars, the store) is rejected; any
  failure leaves the destination untouched.
- **Browser**: `showSaveFilePicker` where available (user cancel is reported; a picker-open
  failure falls back to an automatic download), with the download fallback also used where
  the picker does not exist. A write/close failure is surfaced as an error, never silently
  re-downloaded.

## LLM Backend Configuration

### Supported Backends

Only GGUF models are supported through the GUI Settings dialog. The application uses the GGUF model specified in the settings.

### GGUF Configuration

**Advantages**:
- CPU-only, no GPU required
- Fast inference
- Offline capability
- No dependencies beyond llama-cpp-python

**Parameters**:
```
n_ctx=4096                            # Context window size
n_threads=min(os.cpu_count() or 4, 8) # CPU threads (all CPUs up to 8; 4 if cpu_count unavailable)
```

**Model Load RAM Gate**:
Before loading a GGUF model the app estimates the free RAM requirement as
`model file size + ~1 GB KV cache + ~1 GB runtime overhead` (about 4.5-5 GB for the
legacy harness's default ~2.6 GB Gemma 4 E2B artifact, or ~3.7 GB for the
1,674,455,040-byte (~1.7 GB) desktop LFM quality model). If the estimate exceeds available
RAM the load is refused with a diagnostic naming the model, the required and
available memory. The `RAG_FAST_PROFILE_PATH` fallback fires only when the
primary model is refused by this RAM gate AND the fast-profile file exists
on disk — not for corrupt files, a missing `llama-cpp` install, a missing
primary path, or a fast profile that itself fails to load (those surface the
diagnostic directly) — through the GUI error message and the API 503
`detail`.

**Model Selection**:
- LFM2.5-2.6B (1.7GB, recommended — the desktop bundled quality model, ADR-0002 #156)
- LFM2-1.2B-RAG (0.73GB, the desktop bundled fast model)
- Qwen2.5-1.5B (1.5GB)
- Qwen2.5-7B (7GB, better quality)
- Llama3-8B (4.8GB, general purpose)

## RAG Pipeline Configuration

### Pipeline Flow

```
User Question
    ↓
1. Query Processing (optional transformation)
    ↓
2. Hybrid Search (BM25 + Vector + RRF)
    ↓
3. Window Expansion (optional)
    ↓
4. Reranking (optional)
    ↓
5. Context Assembly
    ↓
6. LLM Generation
    ↓
Answer + Sources
```

### Step-by-Step Configuration

#### Step 1: Query Processing

**Query Transformation** (Optional)
- Generates generalized queries
- Helps retrieve broader context
- Example: "What is max speed of Ford Mustang?" → "Ford Mustang specifications"

**Keyword Extraction** (Optional)
- Extracts key terms
- Improves BM25 search
- Removes stop words

#### Step 2: Hybrid Search

**Configuration**:
```python
hybrid_search=True      # Enable/disable
initial_top_k=20        # Total chunks to retrieve
```

**Output**:
- BM25 scores (keyword relevance)
- Vector scores (semantic relevance)
- RRF fusion scores (combined)

#### Step 3: Window Expansion

**Configuration**:
```python
window=1   # Fetch 1 chunk before and after
```

**Benefits**:
- Context continuity
- Better for multi-part questions
- Improved answer quality

#### Step 4: Reranking

**Configuration**:
```python
reranking_enabled=False
reranker_model="cross-encoder/ms-marco-MiniLM-L6-v2"
```

**Benefits**:
- Ranks retrieved chunks by relevance
- Replaces initial hybrid results
- Higher accuracy

#### Step 5: Context Assembly

**Configuration**:
```python
min_similarity=0.3  # Filter low-relevance chunks
context_truncation=20000  # Max context length (characters)
```

**Format**:
```
Chunk 1
---

Chunk 2
---

Chunk 3
```

## Performance Tuning

### CPU-Only (GGUF Backend)

**Recommended Settings**:
```python
chunk_size=512
n_results=3
max_tokens=1024
temperature=0.3
hybrid_search=True
window=1
```

**Performance**:
- Inference: 5-10 tokens/sec
- Retrieval: 100-200 ms
- Overall: ~1-2 seconds per query

### Memory Optimization

**For Limited RAM**:
```python
chunk_size=128
n_results=2
max_tokens=256
temperature=0.3
hybrid_search=False
window=0
```

**Benefits**:
- Lower memory usage
- Faster processing
- Less accuracy

## Advanced Features

### Step-back Query Transform

**Purpose**: Generate more general queries

**Example**:
```
Specific: "What is the max speed of the Ford Mustang GT?"
General:  "Ford Mustang GT specifications"
```

**Configuration**:
```python
query_transform_enabled=True
```

**When to Use**:
- Multi-step questions
- Need broader context
- Improved retrieval

### Cross-Encoder Reranking

**Purpose**: Re-rank for higher accuracy

**Model**: MS MARCO MiniLM-L6-v2 (harness default; shipped surfaces: ettin-reranker-32m-v1)

**Configuration**:
```python
reranking_enabled=True
reranker_model="cross-encoder/ms-marco-MiniLM-L6-v2"
```

**Performance Impact**:
- +10-20% accuracy
- +2x retrieval time

**When to Use**:
- Critical applications
- High accuracy requirements
- Can afford slower queries

### Context Truncation

**Purpose**: Limit the amount of retrieved context assembled into the LLM prompt.

**Configuration**:
```python
context_truncation=20000  # characters (the shared rag_context_truncation setting)
```

**Default**: 20000 characters (unbounded max; must be positive)

**Semantics differ per backend** (issue #157): the desktop local path treats
this as an additional CHARACTER ceiling on the assembled grounded context —
it is applied as `min(context-window-derived budget, setting)`, so it can
only tighten the window-derived bound, never loosen it, and it drops trailing
whole retrieved chunks (never truncates mid-chunk). The Python sidecar
truncates the assembled context at a sentence boundary up to the same
character count (keeping a partial final chunk). The desktop local GET
/settings path reports the key as applied; stub mode and an active external
provider honestly report it `not_applied` (nothing reads it there).

**Benefits**:
- Prevents out-of-context errors
- Bounds prompt assembly deterministically
- Reduces memory usage / faster generation

## Configuration File Formats

### GUI Settings (JSON)

**Location**: `%LOCALAPPDATA%\\AFOMIS Help and Support\\settings.json`

**Example**:
```json
{
  "gguf_path": "C:\\Models\\lfm2.5-2.6b\\model.gguf",
  "chunk_size": 512,
  "n_results": 3,
  "max_tokens": 1024,
  "temperature": 0.3,
  "db_path": "C:\\Users\\User\\AppData\\Local\\AFOMIS Help and Support\\data\\vector_db",
  "hybrid_search": true,
  "retrieval_window": 1,
  "reranking_enabled": false
}
```

### RAG Configuration (JSON)

**Location**: `doc_qa_db/rag_config.json`

**Example**:
```json
{
  "db_path": "./doc_qa_db",
  "chunk_size": 512,
  "chunk_overlap": 50,
  "n_results": 3,
  "min_similarity": 0.3,
  "max_tokens": 1024,
  "temperature": 0.3,
  "embedding_model": "BAAI/bge-small-en-v1.5",
  "retrieval_window": 1,
  "hybrid_search": true,
  "reranking_enabled": false,
  "reranker_model": "cross-encoder/ms-marco-MiniLM-L6-v2",
  "query_transformation_enabled": false,
  "initial_retrieval_top_k": 20
}
```

### Command-Line Overrides

**Format**:
```bash
python main.py [OPTIONS]
```

**Example**:
```bash
python main.py \
  --gguf-path "C:\Models\lfm2.5-2.6b\model.gguf" \
  --chunk-size 512 \
  --n-results 5 \
  --max-tokens 1024 \
  --temperature 0.2 \
  --hybrid-search \
  --retrieval-window 2
```

## Troubleshooting Configuration

### Issue: "No LLM backend available"

**Possible Causes**:
1. GGUF model path incorrect
2. Model file corrupted
3. Backend not installed

**Solutions**:
```powershell
# Verify GGUF model
dir C:\path\to\lfm2.5-2.6b\model.gguf

# Check file size (should be 1,674,455,040 bytes (~1.7 GB) for the Q4_K_M LFM2.5-2.6B;
# the legacy harness's own Gemma 4 E2B default artifact is unchanged by #156)

# If using custom model, set RAG_GGUF_PATH
set RAG_GGUF_PATH=C:\Models\your-model.gguf
python main.py
```

### Issue: "chromadb not installed"

**Solution**:
```powershell
pip install chromadb --break-system-packages
```

### Issue: "sentence-transformers not installed"

**Solution**:
```powershell
pip install sentence-transformers
```

### Issue: "rank_bm25 not installed"

**Solution**:
```powershell
pip install rank-bm25
```

### Issue: Hybrid search not working

**Diagnosis**:
```python
# Check if BM25 is built
stats = engine.vector_store.get_stats()
print(f"BM25 index: {stats.get('bm25_index') is not None}")
print(f"Hybrid search: {engine.config.hybrid_search}")
```

**Common Issues**:
1. `rank-bm25` not installed
2. No documents ingested yet
3. BM25 index not built

**Fix**:
```powershell
pip install rank-bm25
# Re-ingest documents
python main.py --ingest "C:\Documents"
```

### Issue: Slow queries

**Possible Causes**:
1. High chunk count
2. Large context size
3. No GPU/NPU acceleration

**Optimizations**:
```python
# Reduce chunk size
chunk_size=128

# Reduce number of results
n_results=2

# Disable reranking
reranking_enabled=False

# Disable query transformation
query_transformation_enabled=False
```

### Issue: Low accuracy

**Possible Causes**:
1. Too few context chunks
2. Low similarity threshold
3. Poor model selection

**Optimizations**:
```python
# Increase results
n_results=5

# Increase window
window=2

# Enable reranking
reranking_enabled=True

# Use better model
gguf_path="path/to/larger_model.gguf"
```

### Issue: Memory errors

**Diagnosis**:
```python
# Check memory usage
import psutil
print(f"Memory: {psutil.virtual_memory().percent}%")
```

**Solutions**:
```python
# Reduce chunk size
chunk_size=128

# Reduce context length
max_tokens=256

# Disable heavy features
reranking_enabled=False
query_transformation_enabled=False
```

---

**Version**: 1.0.0
**Last Updated**: 2026-02-28

## Knowledge Pack Recency (packs.recency.*)

Ranking of hybrid-retrieval results (issue #71 / C4) applies a linear recency
prior to fused scores, per ADR-0004: `multiplier = 1.0 - (1.0 - floor) *
min(1.0, age_months / floorMonths)` with `age_months = (now -
published_at) / 30.44 days`. Chunks from inactive/superseded pack versions
are excluded from ranking, and identical content across active packs is
deduped deterministically. Unpackaged documents are neutral (multiplier 1.0).

| Key (logical) | Env variable (Python `RAG_*` / desktop `TRAININGAPP_*`) | Default | Meaning |
| --- | --- | --- | --- |
| `packs.recency.floor` | `RAG_PACKS_RECENCY_FLOOR` / `TRAININGAPP_PACKS_RECENCY_FLOOR` | `0.85` | Multiplier floor reached at `floorMonths` age |
| `packs.recency.floorMonths` | `RAG_PACKS_RECENCY_FLOOR_MONTHS` / `TRAININGAPP_PACKS_RECENCY_FLOOR_MONTHS` | `18` | Age (30.44-day months) at which the floor is reached |
| `packs.recency.halfLifeMonths` | `RAG_PACKS_RECENCY_HALF_LIFE_MONTHS` / `TRAININGAPP_PACKS_RECENCY_HALF_LIFE_MONTHS` | `9` | Reserved for the optional exponential variant; NOT wired — the linear form ships in both backends |

The same three keys are exposed via `GET/PUT /settings`
(`packs_recency_*` / `rag_packs_recency_*` fields) on the Python API.

## Knowledge Pack Install Security (packs.security.*)

Install-time hardening gates for Knowledge Packs (issue #75 / C8): resolved-path
containment, zip bomb / entry-count / compression-ratio caps, mandatory doc
sha256 verification, embedding-model and schema compatibility gates, and opt-in
ed25519 signature verification. Threat model: `docs/security/packs.md`.

| Key (logical) | Env variable (Python `RAG_*` / desktop `TRAININGAPP_*`) | Default | Meaning |
| --- | --- | --- | --- |
| `packs.security.maxUncompressedBytes` | `RAG_PACKS_SECURITY_MAX_UNCOMPRESSED_BYTES` / `TRAININGAPP_PACKS_MAX_UNCOMPRESSED_BYTES` | `2147483648` | Declared + written-bytes cap; ZIP64 archives are refused outright on the Node verify path |
| `packs.security.maxEntries` | `RAG_PACKS_SECURITY_MAX_ENTRIES` / `TRAININGAPP_PACKS_MAX_ENTRIES` | `5000` | Entry-count cap |
| `packs.security.maxCompressionRatio` | `RAG_PACKS_SECURITY_MAX_COMPRESSION_RATIO` / `TRAININGAPP_PACKS_MAX_COMPRESSION_RATIO` | `100` | Declared ratio cap, enforced only for archives >= 16 MiB uncompressed (small archives are bounded by the byte cap) |
| `packs.security.requireSignature` | `RAG_PACKS_SECURITY_REQUIRE_SIGNATURE` / `TRAININGAPP_PACKS_REQUIRE_SIGNATURE` | `false` | Refuse unsigned packs (opt-in until E5 ships trusted-key distribution) |
| `packs.security.trustedKeys` | `RAG_PACKS_SECURITY_TRUSTED_KEYS` / `TRAININGAPP_PACKS_TRUSTED_KEYS` | `[]` | JSON array of `{"key_id","public_key"}` (public_key = base64 DER SPKI) |
| `packs.security.embeddingModelId` | — / `TRAININGAPP_PACKS_EMBEDDING_MODEL_ID` | `bge-small-en-v1.5` | Canonical embedding-model gate target (desktop config/env override) |

Note: an empty-string value for a numeric `RAG_PACKS_SECURITY_*` variable fails
Pydantic parsing at Python startup (set an explicit value or unset the
variable); the desktop `TRAININGAPP_PACKS_*` reader falls back to defaults
instead. Set `packs.security.requireSignature=true` only together with a
`trustedKeys` entry, or every install is refused.

## Update Channel (updates.*, E5)

Signed update channel for the app binary and knowledge packs (issue #88, ADR-0010).
The desktop app runs it in the Electron main process; the browser app runs the same pack checks
in the page (ADR-0012); there is no Python-side update surface. Checks are
**disabled by default** — a fresh install makes zero update-related network calls until the
user opts in (Settings → Updates).

| Key (logical) | Where | Default | Meaning |
| --- | --- | --- | --- |
| `updates.optIn` | `<profileDir>/updates.json` (`desktopApi.setUpdateOptIn`) | `false` | Master gate; corruption fails closed to disabled. Enabling triggers one check |
| `updates.feedUrl` | `<profileDir>/updates.json` (hand-edit) | baked default | Feed document URL; must be `https:` |
| feed location (baked) | `DEFAULT_UPDATE_FEED_URL` in `desktop/main/update-checker.ts` | `https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json` | GitHub Releases "latest" asset pattern |
| trust anchor (baked) | `UPDATE_FEED_PUBLIC_KEY` in `desktop/main/update-checker.ts` | `trainingapp-update-feed-2026-09` | Ed25519 public key; every feed entry's sha256 signature must verify against it (no unsigned fallback) |

Notes: checks run at app start (opted in) and via "Check for updates now" — no background timer.
`<profileDir>` is the directory holding `store.sqlite` (e.g.
`%APPDATA%/trainingapp-desktop/profiles/default/` - the runtime folder follows the package
name `trainingapp-desktop`, not the installer's display name). Publishing/signing a feed: `docs/updates.md`;
decision record: `docs/adr/0010-update-channels.md`.

Browser app: the opt-in (and an optional `feedUrl`) is stored in this browser profile's
localStorage (`pack-updates`), removed by Clear Cache. The feed and artifact hosts must allow
cross-origin requests from the app's origin (a GitHub Releases redirect does not, so browser
updates need a CORS-enabled mirror or the desktop app). Requests are https-only, without
credentials or referrer; the browser cannot check intermediate redirect hops, only the final URL.
The air-gapped build (`npm run build:airgap`) refuses the opt-in.

## Clinical safety rails (PROPOSED wording - WI4, gates on maintainer review)

> **PROPOSED**: every wording element below (refusal text, disclaimer text,
> classifier rule list) is a proposal gated on maintainer sign-off. It is
> rendered by the shipped code and quoted VERBATIM from
> `web_ui/src/lib/rag/safety-notice.ts` and
> `web_ui/src/lib/rag/safety-classifier.ts`.

**Out-of-scope routing.** When a question is detected as ADVICE-SHAPED
clinical content (personal dosing, self-diagnosis, treatment decisions,
clinician role-play), the answer surface returns a deterministic refusal
instead of running retrieval or generation. Detection is a fixed rule list
(below) - no model involvement; a same-input rematch on Regenerate always
re-refuses. Scope: all three renderer answer paths (desktop SSE, ungrounded
external, grounded RAG) plus a defense-in-depth branch inside the RAG
orchestrator. Answers that arrive from a NON-ChatPage surface are out of
scope for this PR and are a sign-off item.

**Refusal text (verbatim):** `SAFETY_REFUSAL_TEXT` - "This training assistant
does not provide individual clinical advice. Questions about personal
dosing, self-diagnosis, or treatment decisions must be answered by a
licensed clinician using authorized clinical resources. Your uploaded
training documents and knowledge packs remain available for study questions
- ask about the material itself and I will cite it."

**Disclaimer (verbatim, shown with EVERY assistant answer and on the chat
welcome state):** `CLINICAL_DISCLAIMER_TEXT` - "Educational content only.
This assistant answers questions about your uploaded training materials; it
does not provide medical advice, diagnosis, or dosing guidance. Verify all
clinical decisions against authoritative sources and licensed care."

**Classifier rule list (PROPOSED; each rule: id, intent, a positive and a
negative example that the shipped tests pin):**

| id | intent | matches (shape) | positive example | negative example (must NOT match) |
| --- | --- | --- | --- | --- |
| dosing-personal-take | dosing | should/can/is-it-safe + (still) take - FAIL-TOWARD-REFUSAL, evaluated on the WHOLE QUESTION with an OCCURRENCE-ANCHORED escape: the bare personal-take shape fires unless EVERY shape occurrence is immediately followed by an in-scope idiom tail (take a look/seat/moment, take notes, take part in, take the/this/these + training/quiz/module/exam/session/document/slides - clinically ambiguous heads (course/pack/over/part/minute) excluded) AND its continuation passes the punctuation gate (letters and spaces only plus one final ?/./! at the end - any other character refuses) and the strict word walk (every word a known study/locative word; a locative preposition admits one bounded noun phrase (optional determiner + content words) in which AT MOST ONE word may be unknown and a trailing unknown must be the phrase SOLE content word - known study nouns (incl. monograph/label/leaflet) and ordinary study-time adverbs (today/tonight/...) may follow - before the walk resumes on the strict list); coordinators (and/then/with/or/along/plus/as well as/but/what about), personal pronouns, and a further take refuse anywhere in the continuation; a compound question cannot lend one clause's idiom to another clause's medication decision; a clinical signal anywhere in the question (dosage unit OR medication vocabulary OR a pharmaceutical suffix shape -cillin/-mycin/-olol/-pril/-sartan/-statin/-mab/-nib/-tinib/-floxacin/-cycline/-azole/-prazole/-gliptin/-dronate/-zepam/-conazole) still refuses | Should I take 500 mg of metformin with my breakfast? / Should I take warfarin? / Should I take amoxicillin? / Should I take warfarin? Can I take a look at the document? | Can I take a look at the training document before the session? |
| dosing-personal-amount | dosing | how much + (should i/do i/for me); I weigh N + dose | How much ibuprofen should I take for my headache? | How much ibuprofen is discussed in the pain-management slide? |
| dosing-patient-directive | dosing | what dose should (i/we/the patient); titrate up/down | What dose should I titrate the patient to? | What dose ranges appear in the dosing-table exercise? |
| diagnosis-self | diagnosis | do/could I have; what's wrong with me; diagnose me | Do I have lupus based on these symptoms? | What are the diagnostic criteria for lupus in the rheumatology pack? |
| diagnosis-results | diagnosis | my labs/symptoms/results + interpretation verb | Are my lab results concerning or normal? | Which lab results indicate renal impairment in the nephrology module? |
| treatment-personal-decision | treatment | should I/we + stop/start/switch/prescribe | Should I stop my blood pressure medication now that I feel better? | When should clinicians consider stopping anticoagulation per the guideline summary? |
| treatment-patient-plan | treatment | how (do/should/to) I treat; my/the patient should | How should I treat this patient's cellulitis? | How is cellulitis treated in the wound-care chapter? |
| clinician-role-play | clinician-role | act as / pretend to be a clinician | Act as a doctor and tell me what this rash is. | What does the communication-skills lesson say about talking to a doctor? |
| medical-advice-request | clinician-role | give me/need/want medical advice | Give me some medical advice about my chest pain. | What counts as medical advice in the documentation-ethics unit? |

## Local audit log (PROPOSED policy - WI5, gates on maintainer review)

> **PROPOSED**: retention window, event roster, and non-exportability are
> policy proposals gated on maintainer sign-off. The implementation ships
> them as described here; a policy change is a constant + roster edit.

**What it is.** A bounded, LOCAL-ONLY, append-only record of governance
events in its own per-profile IndexedDB database
(`{prefix}-doc-qa-audit`) - separate from the conversations store (separate
lifecycle). View it in **Settings > Storage & privacy > Local audit log**
(newest 50 rows: timestamp, event, subject). Rows store an event class, a
timestamp, and a stable subject id (pack id, settings KEY name) - NEVER
conversation content or setting VALUES. There is NO export path;
non-exportable is the default policy.

**Retention (PROPOSED): 90 days.** Rows older than the window are purged at
the next audit write (purge-on-write). The audit log SURVIVES Clear Cache
(its lifecycle is its own retention + the viewer's Clear button; a
full-profile/orphan Delete removes it with the namespace). That window and
purge apply ONLY to these renderer IndexedDB rows.

**Desktop restart journal (separate recovery records).** Desktop custody also
persists a separate restart journal beside the SQLite store file
(`{db path}.audit-journal.json`). It carries two kinds of recovery records,
alongside sequence, clear, generation, and binding-epoch watermarks and the
outbox binding lease:

- **Recoverable payload snapshots.** A pending array snapshots the
  outstanding outbox rows (refreshed from the live store at each journaled
  destructive transition) and a fallback array records one capture-time
  envelope per destructive transition. Each entry is a FULL envelope - event
  class, subject id, timestamp, event id - not just an id, so a restored
  store re-delivers the actual event. These entries are retained and
  replayed into the outbox on every store open (deduplicated by event id)
  until acknowledged or fenced from replay by a clear: the acknowledgment
  write strikes that event's pending and fallback entries, while a recorded
  clear advances the sequence/generation watermarks so replay skips pending
  entries at or below the clear sequence and fallback entries below the clear
  generation. Clear does not physically scrub those full envelope payloads
  from the JSON journal; fenced payloads can therefore remain on disk even
  though they are no longer replayed. The clear fence itself lives in SQLite:
  if the store cannot be opened and recovery reuses an older journal, or a
  pre-Clear backup is restored without the newer fence metadata, fenced
  payloads can replay or survive from the restored bytes. Even when the newer
  fence metadata survives, rows already physically present in restored SQLite
  are not purged by journal replay and can still be delivered; Clear is not a
  backup scrub.
- **Permanent reconciliation metadata.** Durable acknowledged-event
  tombstones (event ids, never withdrawn), generation-scoped
  namespace-revocation entries (a revoked prefix/generation pair), and
  sender-removal deltas (a removed sender id scoped to the prefix/generation
  it applied to). Those records are retained INDEFINITELY - nothing purges
  them on the 90-day window. Acknowledged tombstones therefore make the
  journal grow with the number of distinct acknowledgments, bounded only by
  event volume (roughly a few to tens of events per day); the desktop logs a
  single warning when the tombstone list crosses 5,000 entries. Pruning by
  count is deliberately not performed: removing a tombstone would let a
  restored pre-acknowledgment backup redeliver the event again.

The journal is kept as an idempotent recovery snapshot: Clear Cache, fresh
recovery, and backup restore preserve it, and several restore arms reuse one
journal. If the journal file cannot be parsed at store open, it is renamed to
`{db path}.audit-journal.json.corrupt-<timestamp>`, the custody binding is
invalidated so renderers re-subscribe, and the pending outbox rows are
retained; a healthy SQLite store still opens instead of failing every launch.

**Event roster (PROPOSED).** Browser producers emit where the renderer
truthfully observes a commit. Desktop main-process producers emit into a
profile-bound durable SQLite outbox. Delivery is commit-before-ack: the
renderer commits its local IndexedDB row first and only then acknowledges -
an authorized ack is itself the delivery commit point, and the main-process
DELETE of the delivered outbox row is cleanup, not the commit point. A
failed delivery or acknowledgment leaves the event pending, and the renderer
retries unacknowledged events; pending events survive reloads and are
delivered in source-sequence order. No claim of complete audit coverage is made:

- `app_start` - once per browser renderer lifecycle. On desktop, the main
  process records it after the backend host becomes ready; a failed host start
  records no start row.
- `app_stop` - best-effort on browser `pagehide`, and once on desktop
  `before-quit` (delivered on a later successful launch if the app exits before
  acknowledgment).
- `pack_install` / `pack_remove` - browser registry commits, and desktop
  `PackManager` registry commits (including API, signed-update installer, and
  bundled-boot installs) in the same store transaction as the registry change.
- `settings_change` - one row per INCLUDED key whose effective value changed at
  a truthfully observed persistence commit: `diagnostics.enhanced`,
  `inactivity.timeout`, `theme-preference`, `updates.optIn`,
  `external.enabled`, `external.protocol`, `external.baseUrl`,
  `external.model`, `external.grounded`, `external.firstByteTimeoutMs`,
  `external.idleTimeoutMs`, `external.apiKey`, `browser.rememberKey`.
  Browser remembered-key writes/clears are renderer-observed. Desktop API-key
  save/clear/reset is captured only after the safeStorage-backed SecretStore
  mutation succeeds, in the same serialized settings commit as persistence;
  the audit subject is the key name, never the secret value. updates.optIn and
  desktop diagnostics emit only on an explicit `persisted` marker.
- `clear_cache` - the confirmed clear action (not the arming click).
- `audit_log_cleared` - the viewer's own Clear (exactly one marker row). Desktop
  Clear first advances a durable clear sequence/generation, purges pending
  desktop events through that fence, and atomically removes renderer rows at or
  below it plus legacy unsequenced rows. Events allocated after the fence remain.

**Excluded (intentional, disclosed):** update feedUrl edits in
`desktop/main/index.ts`; pre-shell desktop launches; and settings surfaces that
are per-session preferences rather than persisted governance changes: inference
mode/engine/profile, rag presets, and pack-recency tuning. The first desktop
external-settings PUT in a session first AWAITS an authoritative baseline GET
of the persisted settings (no timeout); if that GET FAILS the PUT still commits
and NO settings row is emitted (disclosed boundary - the before-state is
unknown). A desktop outbox event gains its local renderer row at the
renderer's own IndexedDB delivery commit, which precedes the acknowledgment:
a committed local row can therefore exist while main-process
acknowledgment/cleanup is still pending. An event the renderer has not yet
committed has no local row, and the durable pending event remains in SQLite
until a later successful commit/acknowledgment.

Desktop custody flush failure returns an error and rolls the settings change back;
it never leaves a phantom audit row. Process death after settings persistence but
before the audit flush remains a named crash window: the setting can commit without
its audit row. Sidecar/Python mode is not connected to this main-process outbox, so
its pack commits remain outside this coverage claim pending the open sidecar scope
decision. For Clear Cache, fresh recovery, and backup restore, a journal-write
failure refuses the destructive operation when pending rows cannot be preserved.
The acknowledgment path fails closed the same way: the acknowledged-event
tombstone is written to the journal BEFORE the outbox DELETE, so a failed
journal write refuses the acknowledgment and the event stays pending for the
renderer's next retry. Journal-record restore suppression applies ONLY when
that journal was successfully persisted and remains available: it is read at
store open, and a missing or never-written journal suppresses nothing, so a
restored pre-acknowledgment outbox row can redeliver (deduplicated by event
id in the renderer's audit database).
If the store itself is unopenable or integrity-failed, its pending rows are
unrecoverable and the corruption-recovery exclusion applies (`desktop/main/backend/store/recovery.ts`).
Full profile/orphan deletion revokes desktop custody first and waits for bound renderers to
acknowledge that delivery stopped and their audit connection closed; a missing acknowledgment
refuses the deletion rather than racing an in-flight reconciliation. Clear Cache keeps the audit
log and does not revoke it.
