# Windows Packaging Contract

This document is the source of truth for the Windows desktop package. If
`src-tauri/tauri.conf.json`, the packaging scripts and this document disagree, resolve the
difference before shipping a package.

## Pinned identity

| Field      | Value                                      |
| ---------- | ------------------------------------------ |
| Product    | `FerroAPI`                                 |
| Version    | `0.1.0`                                    |
| Identifier | `dev.ferroapi.desktop`                     |
| GUI binary | `FerroAPI.exe`                             |
| CLI binary | `ferro.exe`                                |
| Publisher  | `FerroAPI`                                 |
| License    | MIT                                        |
| Copyright  | `Copyright (c) 2026 FerroAPI contributors` |
| Homepage   | unset                                      |

The version must be valid semver and identical in `package.json`,
`src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`. `pnpm verify:package` reads all three
(Cargo through `cargo metadata`) and fails on any mismatch. `staticVCRuntime` is enabled,
so the executables do not need a separate Visual C++ redistributable install.

## Artifacts

| Artifact       | Path                                                                |
| -------------- | ------------------------------------------------------------------- |
| GUI executable | `src-tauri/target/release/FerroAPI.exe`                             |
| CLI executable | `src-tauri/target/release/ferro.exe`                                |
| NSIS installer | `src-tauri/target/release/bundle/nsis/FerroAPI_0.1.0_x64-setup.exe` |
| MSI installer  | `src-tauri/target/release/bundle/msi/FerroAPI_0.1.0_x64_en-US.msi`  |

The installer names are generated from the pinned version. Updater artifacts are disabled
(`createUpdaterArtifacts: false`), so no `.sig` file is produced or expected. The two
executables are portable: `FerroAPI.exe` is the desktop GUI and `ferro.exe` is the CLI
runner and MCP server.

## Install scopes

### NSIS (per-user)

- Install mode `currentUser`; no elevation required.
- Default install directory: `%LOCALAPPDATA%\FerroAPI`.
- Start Menu folder: `FerroAPI`.
- Uninstaller: `uninstall.exe` inside the install directory.
- Add/Remove Programs entry:
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\FerroAPI`.
- Install-location key: `HKCU\Software\FerroAPI\FerroAPI`.
- Installer language: English.

### MSI (per-machine)

- Default install directory: `%ProgramFiles%\FerroAPI`.
- Add/Remove Programs entry under `HKLM` (the 64-bit and `WOW6432Node` uninstall roots).
- Install-location value `InstallDir` under `HKCU\Software\FerroAPI\FerroAPI`, removed by
  MSI uninstall.
- Requires an elevated PowerShell for install, upgrade and uninstall.
- WiX language `en-US`; the upgrade code `6464303a-d24f-5774-9c80-0f907e43ab3d` is pinned
  so MSI upgrades replace the previous install instead of installing side by side.

## WebView2

Both installers use `embedBootstrapper` with `silent: true`: the WebView2 bootstrapper is
embedded in the package and installs the runtime silently when it is missing. A portable
`FerroAPI.exe` still needs the WebView2 Runtime on the target machine. `ferro.exe` does not
use WebView2.

## Uninstall and app data

`src-tauri/windows/nsis/cleanup.nsh` runs in the NSIS post-uninstall hook. It is guarded by
`$UpdateMode <> 1`, so an upgrade keeps the registry state. On a real uninstall it:

1. Deletes only `HKCU\Software\FerroAPI\FerroAPI`.
2. Deletes the empty `HKCU\Software\FerroAPI` vendor key with `DeleteRegKey /ifempty`.

The hook never deletes application data, workspaces, request files, environments or
`*.secrets.json`. By default, uninstall preserves:

- `%APPDATA%\dev.ferroapi.desktop`
- `%LOCALAPPDATA%\dev.ferroapi.desktop`

The NSIS uninstaller's opt-in **Delete the application data** option is the only packaging
path that removes those directories. It is off by default. The smoke harness exercises it
only with `--delete-app-data`, and only when both directories are absent before the run;
otherwise it skips with exit code `3`. MSI uninstall removes its files, shortcuts, ARP
entry and install-location value through Windows Installer and does not run the NSIS hook.

## Verification

### Package verification

`pnpm verify:package` checks:

- Tauri config invariants: product name, identifier, main binary, static VC runtime, bundle
  targets `nsis` + `msi`, updater artifacts disabled, publisher, copyright, license,
  homepage unset, no `externalBin`, WebView2 bootstrapper mode, NSIS install mode, Start
  Menu folder, language, icons and hooks, and the WiX upgrade code and language.
- Version parity across the three version sources.
- All four artifacts exist and are non-empty.
- `ferro.exe --version` output contains the package version.
- No updater dependency in `package.json` or `src-tauri/Cargo.toml`, and no `.sig` files in
  the bundle directories.

It exits `0` on success and `1` on any failure.

### Installer smoke test

```powershell
pnpm smoke:installer --installer nsis
pnpm smoke:installer --installer nsis --delete-app-data
```

The NSIS run performs a silent per-user install, then verifies installed binaries, the Start
Menu shortcut, Add/Remove Programs metadata, the GUI window title, `ferro.exe --version`, a
sentinel workspace and silent uninstall cleanup. It refuses to run when an existing
installation, install directory, shortcut or running FerroAPI process is detected, and it
creates fixtures only in a unique `%TEMP%\ferroapi-smoke-*` directory.

MSI lifecycle verification requires an elevated PowerShell:

```powershell
pnpm smoke:installer --installer msi
```

The MSI run is per-machine and must not be started from a normal shell. It is not part of
the default checks.

| Exit code | Meaning                                                                   |
| --------- | ------------------------------------------------------------------------- |
| `0`       | Smoke test passed.                                                        |
| `1`       | Smoke test failed, or a safety precondition was not met.                  |
| `2`       | Invalid or missing command-line arguments.                                |
| `3`       | Skipped: MSI needs elevation, or `--delete-app-data` was not safe to run. |

Unit tests for the pure packaging logic run with `pnpm test:run`. They do not install
anything, write to the registry or touch real `%APPDATA%` / `%LOCALAPPDATA%` data.

## Deferred scope

The following are intentionally out of scope for this packaging contract:

- Code signing. The NSIS and MSI installers are unsigned, so Windows may show an
  unknown-publisher or SmartScreen warning.
- The updater plugin, update endpoints, public keys and `.sig` artifacts.
- Release publishing, hosting and automatic version bumps.

Adding any of them requires a contract update, config changes and new verification steps.

## Build and verify

```powershell
pnpm install
pnpm build:windows
pnpm verify:package
```

`pnpm build:windows` runs the frontend build and `tauri build --bundles nsis,msi`. The
artifacts land under `src-tauri/target/release/` as listed above.
