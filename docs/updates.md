# Update channels — operator and release runbook (E5, issue #88)

This runbook operationalizes ADR-0010: how a release owner publishes a signed update feed, and
how a user applies (or rolls back) app and pack updates. The mechanism shipped with issue #88:
`desktop/main/update-checker.ts` (default-OFF checker), `contracts/pack-feed.schema.json` (feed
format), and the Ed25519 trust anchor baked into the build.

## Update flow (what the app does)

1. The user opts in (Settings → Updates). Until then the app makes **zero** update-related
   network calls.
2. On start (opted in) or on "Check for updates now", the checker fetches the feed — by default
   `https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json`, overridable
   per profile in `<profileDir>/updates.json` (`feedUrl`). HTTPS-only, no credentials, no
   identifying payload.
3. The checker fetches `pack-feed.json.sig` and verifies its signature over the exact feed
   bytes before decoding or validating the JSON. A missing or invalid companion stops the
   check before any update notice. Each offered version also needs a trusted Ed25519 signature
   over its artifact's SHA-256 digest.
4. Pack updates appear as an "Update available: vNext" badge on the Knowledge Packs panel
   (Documents page). **Update** downloads the artifact (size-checked), re-verifies the digest +
   signature, and installs through the same loopback route as a drag-drop zip — so every C8 zip
   guard and the regular version semantics apply.
5. App-binary updates surface in Settings → Updates with the download link and the expected
   sha256. The app never installs its own binary: download, verify the digest if you want to be
   thorough, run the installer.

### Browser app (ADR-0012)

The browser app runs the same pack-update flow in the page
(`web_ui/src/lib/packs/pack-update-browser.ts`, `pack-update-controller.ts`): opt-in in
Settings → Updates (stored in this browser profile, removed by Clear Cache), the same feed
schema and Ed25519 trust anchor (build-time `VITE_TRAININGAPP_UPDATE_TRUSTED_KEYS`, default the
desktop key), the same digest + signature re-verification, and install through the browser
pack manager's guarded path. Differences: the feed, companion, and artifact hosts must allow CORS from the
app's origin (the default GitHub Releases URL redirects to a host that does not, so publish a
CORS-enabled mirror for browser users), only the final URL is checked for https (`fetch` hides
intermediate hops), and app-binary updates are not offered. The air-gapped build refuses the
opt-in.

## Publishing a feed (release owner)

Attach both `pack-feed.json` and `pack-feed.json.sig` to the same release. Clients derive
the companion URL by appending `.sig` to the configured URL's path before redirects. They
keep the query string and discard the fragment.

### Pack-only feed with a review step

**This feed omits the `app` entries.** If you replace a shared feed at the
same URL with this pack-only output, Desktop stops showing application update
notices. To keep those notices, include the application updates using the
[manual publishing steps](#manual-publishing-including-application-updates) below.

Use Node 24 and a checkout with the locked `desktop` dependencies already
installed. Run both commands from the repository root in private staging.
Put the completed pack archives in `release`. The assembler reads regular
top-level `.zip` files (case-insensitive) in filename order. Each archive
must fit in 512 MiB and contain a root `pack.json` of at most 5 MiB. This
step checks the archive metadata and manifest. Verify document contents and
installation separately. For browser clients, also observe the 50 MiB limit
below. The feed schema rejects dots and underscores in pack IDs, including
IDs in `supersedes`, even when the manifest allows them.

Choose the HTTPS directory where clients will download the ZIPs. Omit
credentials, query strings and fragments. The tool encodes each original
filename as one URL segment. Supply an explicit generation time. By default,
each entry uses its manifest's `published_at`. To publish the entire set with
one date, add `--published-at` and an RFC 3339 timestamp.

```bash
node scripts/assemble-pack-feed.mjs --packs release --base-url https://updates.example.test/v1/ --generated-at 2027-01-01T00:00:00Z --out draft.json
```

**Stop and review `draft.json`.** Check the pack IDs, versions, generation
and publication times, `supersedes` lists, HTTPS destinations, ZIP sizes and
SHA-256 digests. Confirm that every intended pack is present. Keep the
unsigned draft private. Move the reviewed draft and the same ZIPs to the
offline signing environment and keep the directory unchanged during signing.

Replace `KEY_PATH` with the path to the offline Ed25519 private key and
`KEY_ID` with its trusted publisher ID (see ADR-0010 §4 for custody).

```bash
node scripts/sign-pack-feed.mjs --draft draft.json --packs release --private-key KEY_PATH --key-id KEY_ID --out pack-feed.json
```

The signer rebuilds the inventory and checks it against the draft before
reading the key. The release owner chooses the destination and dates.
Both commands refuse to overwrite files. Each feed must fit in 5 MiB.
The final `pack-feed.json` and `pack-feed.json.sig` are separate writes.
An interruption can leave a partial pair. In that case, start again with
fresh output paths. Publish only after signing succeeds and you have
checked both files. The commands do not upload anything. Serve the ZIPs
unchanged at the reviewed URLs and stage the feed and companion together.

### Manual publishing, including application updates

1. Build the artifacts (installer, pack zips) and compute digests:
   `sha256sum <artifact>` (lowercase hex, 64 chars).
2. Sign each digest with the release signing key (offline store; see ADR-0010 §4 for custody):

   ```bash
   printf '%s' "<64-hex-sha256>" > msg.bin
   openssl pkeyutl -sign -rawin -inkey update-feed-ed25519.pem -in msg.bin | base64 -w0
   rm msg.bin
   ```

   The message is the artifact digest string itself (UTF-8, no trailing newline — hence `printf '%s'`).
   Ed25519 one-shot signing cannot read from a pipe (review F-018: the piped form fails with
   "unable to determine file size"), so the digest goes through `msg.bin` with `-rawin -in`.
   `key_id` is `trainingapp-update-feed-2026-09` (or the current baked key's id).
3. Assemble `pack-feed.json` per `contracts/pack-feed.schema.json` (`signature` is required in
   the format — the schema rejects unsigned entries). Validate:

   ```bash
   python -m pytest contracts/tests/test_pack_feed_schema.py -q   # format guards
   python -c "import json,sys; from jsonschema import Draft202012Validator; \
     s=json.load(open('contracts/pack-feed.schema.json')); \
     d=json.load(open('pack-feed.json')); \
     Draft202012Validator(s).validate(d); print('feed ok')"
   ```

4. In the offline signing environment, generate the detached signature with the trusted
   publisher's Ed25519 key and its configured key ID.

   ```bash
   node scripts/sign-pack-feed.mjs --feed pack-feed.json --private-key /offline/key.pem --key-id trainingapp-update-feed-2026-09
   ```

   The command signs the ASCII string `TrainingApp pack feed v1`, one LF byte, and the exact
   feed bytes. It writes `pack-feed.json.sig` beside the feed and refuses an existing output.
   The feed limit is 5 MiB. The UTF-8 companion is at most 4096 bytes and contains exactly
   `algorithm`, `key_id`, and `value`. The value is padded base64 of the 64-byte signature.
   Regenerate the companion whenever the feed bytes change, including whitespace or line endings.
5. Stage both assets before directing users to the release. Check both default asset URLs
   and, for a browser deployment, publish the same pair on the CORS-enabled mirror.

   - `https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json`
   - `https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json.sig`

### Rotating the publisher key

1. Generate the replacement key offline. Release Desktop and Browser clients that trust
   both the old and new public keys.
2. While clients that trust only the old key are still supported, sign
   `pack-feed.json.sig` and the artifact digests offered to those clients with the old
   key. Each feed has one detached signature, so clients must share trust in its signer.
3. After support for old-key-only clients ends, sign the companion and current artifact
   entries with the new key. Keep the old public key trusted for any entries that still
   carry an old artifact signature, or re-sign those entries before removing that key.
   Regenerate the companion after changing any feed entry.

## Applying updates (user)

- **Packs:** Documents page → Knowledge Packs → **Update** on the badge row. Requires the
  opt-in; installation reuses the hardened zip pipeline, then the new version becomes active.
  Desktop pack archives are capped at **512 MiB** compressed. Desktop streams uploads to
  disk and gives larger downloads more time to finish, with a 60-second idle timeout.
  Browser pack downloads are capped at **50 MiB** and have a fixed 120-second timeout.
  Setting a new custom HTTPS feed in Desktop Settings requires native confirmation of its address.
  The shared feed must stay within the limits of every supported client using it.
  App installers are manual downloads and use the app entry's own cap.
- **App binary:** Settings → Updates → download from the notice → run the installer
  (per-user NSIS; profiles, packs, and settings survive — `deleteAppDataOnUninstall` is false).

For an offline Desktop feed, keep `pack-feed.json` and `pack-feed.json.sig` together in
one directory. Use Settings → Updates to select the JSON file. Desktop verifies the same
file pair when selected and whenever it checks that source.

## Rolling back

- **Packs (automatic-safe):** superseded versions are retained on disk (C1/C8
  inactive-but-retained semantics). Knowledge Packs → row of the prior version → **Rollback**.
  No re-download: the retained files are reactivated in place.
- **Packs (failed update):** a refused update never touched the store — the prior version stays
  active; the refusal reason is shown on the panel/in Settings.
- **App binary (manual runbook):** reinstall the prior installer (keep it, or re-download from
  the Release whose `sha256` you can verify against the old feed entry — feeds for old releases
  stay valid). Per-user install; data survives. If the new build migrated data forward, check
  `docs/migration-notes.md` (the store migration notes: the live schema migration is forward-only, and
  the downgrade recipe restores the pre-upgrade store) before downgrading.

## Verification recipe (local, offline)

```bash
cd desktop && npx vitest run src/__tests__/e5-update-checker.test.ts src/__tests__/e5-update-apply.test.ts src/__tests__/e5-update-network.test.ts
python -m pytest contracts/tests/test_pack_feed_schema.py -q
```

(The acceptance checks' frozen driver scripts live in a git-excluded trace directory and are not
part of a checkout; the committed suites above are the same assertions, runnable from any clone.)

## Decision summary (issue #88 acceptance)

- transport: manual signed feed (ADR-0010 Option B)
- opt-in: default OFF; zero calls until enabled (C5)
- signatures: Ed25519 over the exact feed bytes and a separate signature over each artifact digest
- pack rollback: retained-version reactivation without re-fetch (C4)
- app updates: detect + notify + operator-run installer; Authenticode deferred with named risk
  acceptance and owner (ADR-0010 §5)
- feed format: `contracts/pack-feed.schema.json` (authoritative)

## Invalidations

Re-verify this runbook if: the baked key rotates (new `key_id`, new default URL owner), the feed
moves off GitHub Releases (update `DEFAULT_UPDATE_FEED_URL` and this doc), C1/C8's
supersede/rollback semantics change (the pack flow builds on them — the issue explicitly
invalidates on that), or electron-updater is revisited per ADR-0010.
