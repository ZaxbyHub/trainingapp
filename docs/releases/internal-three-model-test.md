# Internal three-model Windows installation test

This record covers the x64 build from commit ea2f0ed7e61d1a1dfeb126ba0d3833c8e778a676 on 2026-12-17. The unsigned Inno Setup test is separate from the [offline tester release process](offline-bundle-contract.md). The installer, weights, screenshots, logs and private evaluation documents stay local.

## Build recipe

Use an isolated checkout with dependencies installed, the desktop model assets described in [the desktop README](../../desktop/README.md), and the bundled minimum pack. Review the staging inventory before packaging. From the repository root in PowerShell, build an unpacked Windows directory to avoid the NSIS size limit.

```powershell
$env:TRAININGAPP_INCLUDE_MEDICAL = '1'
npm --prefix web_ui run prepare-models -- --no-reranker
npm --prefix web_ui run build:desktop
Set-Location desktop
node scripts/stage-installer-resources.mjs
npm run compile
node scripts/build-installer-manifest.mjs --stage-dir installer-resources --out installer-resources/manifest.json
npx electron-builder --win dir --x64
```

This internal desktop test used `--no-reranker` to skip the browser reranker weights. Desktop staging independently supplies Ettin to the desktop backend. Omit this flag when preparing a standalone production web build. Confirm all three GGUF groups in the manifest before continuing.

For this build, save the following as internal.iss in a separate empty working directory. Pass the absolute win-unpacked directory as SourceRoot to the Inno Setup 7 compiler, for example from desktop using `ISCC.exe "/DSourceRoot=$PWD\desktop-release\win-unpacked" C:\temp\internal.iss`. The identifiers below belong to this exact test build. Change them before testing other revisions.

```ini
[Setup]
AppId=TrainingApp.Internal.ea2f0ed
AppName=TrainingApp Internal
AppVersion=0.1.0-ea2f0ed
AppVerName=TrainingApp Internal 0.1.0 (ea2f0ed)
DefaultDirName={localappdata}\Programs\TrainingApp-Internal-ea2f0ed
DefaultGroupName=TrainingApp Internal
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern dynamic
UninstallDisplayIcon={app}\TrainingApp.exe
UsePreviousAppDir=no
DisableProgramGroupPage=auto
AllowNoIcons=yes
OutputDir=Installer
OutputBaseFilename=TrainingApp-Internal-ea2f0ed-Setup
Compression=lzma2/fast
SolidCompression=no
DiskSpanning=yes
DiskSliceSize=1992294400
SlicesPerDisk=1
CloseApplications=no
RestartApplications=no
[Files]
Source: "{#SourceRoot}\*"; DestDir: "{app}"; Excludes: "\resources\models\*"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceRoot}\resources\models\*"; DestDir: "{app}\resources\models"; Flags: ignoreversion recursesubdirs nocompression
[Icons]
Name: "{group}\TrainingApp Internal"; Filename: "{app}\TrainingApp.exe"
[Run]
Filename: "{app}\TrainingApp.exe"; Description: "Launch TrainingApp Internal"; Flags: nowait postinstall skipifsilent
```

## Verified on one Windows machine

- Silent per-user installation produced 2,364 matching payload files by SHA-256. The application verified 18 manifest files. Setup produced one executable and five adjacent data files totaling 8,723,811,764 bytes.
- The stock packaged smoke harness forces both embedder settings to hash. Activation failed against the BGE starter index. A local copy of desktop/scripts/packaged-smoke.mjs with the two hash environment overrides omitted passed all eight checks with the installed executable, including relaunch. The stock smoke configuration remains unchanged.
- In a fresh profile, LFM Fast generated an incorrect arithmetic answer. Medical Training required agreement. The first admission hit the memory guard. A retry succeeded with Vulkan and search unchecked. The model correctly identified the left ventricle but exceeded a one-letter format request.
- A simulated real-patient request triggered a refusal. Turning search on reset the conversation and the answer matched the two-document FAQ. Ending the session restored Fast. Reopening required agreement. Switching to LFM Quality in standard Chat produced the correct answer to a capital-city question.
- Uninstall removed the isolated application directory without a reboot. These checks establish basic operation on one machine. They do not qualify clinical use, answer accuracy or a tester release.

## Installed real-assets check (#464)

Use Node 24 with desktop dependencies installed and a local Windows installation built with the three pinned GGUFs, BGE and bundled-min 1.0.0. Run from `desktop`. Capture the pin from the trusted unpacked build before distributing it. Keep it separate from the installation under test. The pin covers the EXE, app.asar, resource manifest and renderer index. The driver independently checks the four model digests against the approved set in `scripts/real-assets-smoke.mjs`. Review those pins before changing weights.

```powershell
$env:TRAININGAPP_SMOKE_BUILD_SHA256 = node --input-type=module -e "import {fingerprint} from './scripts/real-assets-smoke.mjs';console.log(await fingerprint('desktop-release/win-unpacked/TrainingApp.exe'))"
$env:TRAININGAPP_SMOKE_EXE = "$env:LOCALAPPDATA\Programs\TrainingApp-Internal-4554f13a\TrainingApp.exe"
node scripts/packaged-smoke.mjs --real-assets --cpu
```

Omit `--cpu` to exercise automatic backend selection. The CPU setting applies only to the temporary test profile. Both launchers use isolated storage and clear inherited model overrides in real mode. Use the default real-assets CDP transport for this packaged EXE. Its Electron fuses disable the Node inspector used by the legacy Playwright launcher. The normal fixture command without `--real-assets` retains the hash embedder.

Check the exit code and the JSON line prefixed with `SMOKE: real-assets `. The probe uses the packaged renderer and authenticated loopback API with synthetic questions. It checks the active pack, the configured embedder and vector identities reported by /stats, and the SQLite embedding stamp, rejects declined agreement, starts an agreed session, asks with retrieval omitted and enabled, ends the session, rejects reuse and generates in Chat again. Only a memory-guard response gets one delayed retry. Chat identity comes from the resident profile and resolved model path. Medical uses the Quality slot internally. Its identity relies on the pinned GGUF and successful medical admission, where the engine verifies the loaded GGUF metadata. No raw answers, credentials or private documents belong in the receipt.

### Windows x64 evidence, 2026-12-18

The packaged application was built from master `4554f13ae732dc7e7bac11bafd8e1376719c4dce` using the recipe above and the new build identifier. The smoke driver runs outside the app. The unsigned internal setup and five parts total 8,723,821,069 bytes. All 2,375 installed payload files matched the unpacked build by SHA-256. The app verified 19 manifest files. Both conflicting inherited hash settings were present in the test shell.

- Six CDP CPU runs passed during development, including the final driver after review. No patient data, external provider or remote model was used. The machine was network-connected. A physically disconnected AC4 run remains outstanding. These checks cover local operation, not network isolation or clinical accuracy.
- Four automatic or forced GPU runs failed medical admission after Fast. The first returned 503 without a classified reason. Explicit Vulkan hit the memory guard. Two automatic runs exhausted the one allowed memory retry. The Intel Arc 140V Vulkan probe succeeded. Keep these failed attempts in #462. The guard was unchanged.
- The explicit Playwright launch opened the window but stalled before assertions. The operator closed that test window. No Playwright pass is claimed.
- An intentionally incorrect build fingerprint and a missing EXE were rejected before launch. Replaying a successful installed result with the active index changed to hash was also rejected.

Installer SHA-256 values and one CPU run follow. Durations are observations from a smoke test.

```text
138300c92e6874b53da6b6ec0a2f0ba8726e223c841c13c88393d1dccdde72c0  TrainingApp-Internal-4554f13a-Setup-1.bin
e864af66189f8ac154aaf76a2d8aec73f5462251792df60052b1c91575c067e0  TrainingApp-Internal-4554f13a-Setup-2.bin
5f0ac55b821aa3b466326e059060475719e76e859bf256c9c017949e72eb0afe  TrainingApp-Internal-4554f13a-Setup-3.bin
055447e5571778c00fa0b4e6a9f6f38800a308e8806249cc9bdf71a4fb2af4a2  TrainingApp-Internal-4554f13a-Setup-4.bin
c4da10ecfa1da257d531259ee5fd76c3aef4cda79c0602d45df29fc921819b40  TrainingApp-Internal-4554f13a-Setup-5.bin
d8f5e35168788f4f56ed56fa983b83a5b86d5cc1718dc8ef8449c6777ed6617b  TrainingApp-Internal-4554f13a-Setup.exe
```

```json
{
  "build": "a23dfa804a01be137bfe3d221c5f2e49a4e3e70c99e18cb09b54a9b0b2a87127",
  "models": {
    "fast": {
      "id": "lfm2-1.2b-rag",
      "sha256": "5e4d123cd76dd38a1b55f86a5e1f5fa579e452ff89fa636709edbecd3513db0a"
    },
    "quality": {
      "id": "lfm2.5-2.6b",
      "sha256": "02a8b7e17487d326e46d68ce0ba24211e1b80a14c4cd0597fa73c1cd697f52ed"
    },
    "medical": {
      "id": "medgemma-2-e4b-it",
      "sha256": "dd1faa93f7ad4c163101340870d38a33d16d1006701290d96fc515fe5341da6f"
    },
    "embedding": {
      "id": "bge-small-en-v1.5",
      "sha256": "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35"
    }
  },
  "index": "bge-small-en-v1.5",
  "active": "bundled-min",
  "configured": "bge-small-en-v1.5",
  "vectors": "bge-small-en-v1.5",
  "turns": [
    {
      "engine": "llama.cpp",
      "backend": "cpu",
      "model": "lfm2-1.2b-rag",
      "profile": "fast",
      "state": "ready",
      "abstained": false,
      "characters": 5,
      "inferenceMs": 1244,
      "context": 0,
      "sources": 0
    },
    {
      "engine": "llama.cpp",
      "backend": "cpu",
      "model": "medgemma-2-e4b-it",
      "profile": "quality",
      "state": "ready",
      "abstained": false,
      "characters": 114,
      "inferenceMs": 2874,
      "context": 0,
      "sources": 0
    },
    {
      "engine": "llama.cpp",
      "backend": "cpu",
      "model": "medgemma-2-e4b-it",
      "profile": "quality",
      "state": "ready",
      "abstained": false,
      "characters": 51,
      "inferenceMs": 2411,
      "context": 212,
      "sources": 2
    },
    {
      "engine": "llama.cpp",
      "backend": "cpu",
      "model": "lfm2.5-2.6b",
      "profile": "quality",
      "state": "ready",
      "abstained": false,
      "characters": 5,
      "inferenceMs": 2971,
      "context": 0,
      "sources": 0
    }
  ],
  "ended": true,
  "attempts": [
    "accepted"
  ],
  "relaunched": true,
  "driver": "cdp",
  "cpu": true,
  "passed": true,
  "failures": []
}
```

### GPU switch verification

The preceding CPU receipt and failed GPU attempts describe the original installation. The revised application was built from local pre-squash commit `b91e350ce4e75397ce2385a75140483638a14418` on 2026-12-18. Its runtime source matches this change. The unsigned setup and five data files totaled 8,723,821,528 bytes. All 2,375 installed payload files matched the unpacked build by SHA-256. The installer, model weights and raw logs remain local.

With LFM Fast resident, the original app rejected both Vulkan admissions. The sampled free memory was 8,795 MiB. Releasing Chat before checking the 10 GiB cold-load floor allowed loading to begin, but full offload still crossed the 6 GiB operating floor on this host. The revised engine measures available memory after releasing Chat. Below 7 GiB above the configured floor it requests 12 GPU layers. From 7 to under 9 GiB above the floor it requests 24. Otherwise it retains full offload. Partial offload uses 64-token batches and keeps the 8,192-token context.

Run these commands in a fresh shell from `desktop` for this exact installation. For another build, replace the EXE path and derive the fingerprint from that build as described above. Each invocation creates a fresh profile. The conflicting hash overrides test that the installed driver selects BGE.

```powershell
$env:TRAININGAPP_SMOKE_EXE = "$env:LOCALAPPDATA\Programs\TrainingApp-Internal-b91e350c\TrainingApp.exe"
$env:TRAININGAPP_SMOKE_BUILD_SHA256 = "ed2fa026c8f9045d8d8b0f3a30baa952bfd8e54b48ed669398816df8c0fc9a6b"
$env:TRAININGAPP_DESKTOP_EMBEDDER = 'hash'
$env:TRAININGAPP_PACKS_EMBEDDING_MODEL_ID = 'hash'
node scripts/packaged-smoke.mjs --real-assets --repeat-swap
node scripts/packaged-smoke.mjs --real-assets --repeat-swap --vulkan
node scripts/packaged-smoke.mjs --real-assets --repeat-swap --cpu
```

The probe exercised Fast → Medical → Quality and Quality → Medical → Fast in the same process, then verified setup after relaunch. Every session required a fresh agreement. All six medical sessions reported zero sources by default and two sources with search enabled. The active pack was bundled-min. The index, stored vectors and configured embedder all reported bge-small-en-v1.5. The model digests matched the earlier CPU receipt.

| Selection | Observed backend | Admissions on first attempt | Completed turns | Lowest sampled free memory on medical turns |
|---|---|---|---|---|
| Automatic | Vulkan | 2/2 | 8 | 7,100 MiB |
| Forced GPU | Vulkan | 2/2 | 8 | 7,197 MiB |
| CPU | CPU | 2/2 | 8 | 6,984 MiB |

Periodic samples can miss peaks. The thresholds are empirical. These runs used local inference on a network-connected Intel Arc 140V host. The disconnected check under #464 remains open.

#### Revised installer SHA-256

```text
5284204c911a4aa7313c13350819bc85d593543b9bdb4dd4f58ccfc5f80c2d68  TrainingApp-Internal-b91e350c-Setup-1.bin
44a736c5da0cdff56584f9c8735c8325cd6b748c03d1bad63647d433bacb137f  TrainingApp-Internal-b91e350c-Setup-2.bin
ecf2356f217542862cd2b209946d18087f130e9a093d7b806ac32087ac43f4ba  TrainingApp-Internal-b91e350c-Setup-3.bin
254149baf704357113939306d3e956c282ca7ecf95964c951ed5d0c487b06fef  TrainingApp-Internal-b91e350c-Setup-4.bin
86556359ae4f6858b6cc1de1f2aa56d7bd819b45cbbbf7368aef703770a60224  TrainingApp-Internal-b91e350c-Setup-5.bin
2db966d031e340d1366369f59961eac46587c1d1c07c6e77e255cda625c0b9bc  TrainingApp-Internal-b91e350c-Setup.exe
```
