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
