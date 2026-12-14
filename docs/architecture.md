# ClawGod_Y architecture

ClawGod_Y installs a patched native Claude Code AOT executable. Bun runs the
installer and the management commands, and the native executable preloads the
application runtime. The project does not rebuild Claude from extracted sources.

## Source boundaries

All paths below are relative to the repository root.

| Directory | Responsibility |
| --- | --- |
| `src/runtime/` | CLI startup, native preload, SDK and tool integration, plugin hooks, settings, `system-prompt.md` and version metadata |
| `src/prompts/` | Prompt assembly, identity normalization and text rules shared by the runtime and native patcher |
| `src/providers/` | Provider configuration, interactive provider import and the Anthropic Messages to OpenAI Chat Completions proxy |
| `src/native/` | ELF, Mach-O and PE readers, Bun AOT image patches, preload injection and macOS signing |
| `src/installer/` | Release and upstream version checks, package caching, staged installation, startup verification, rollback and uninstall |
| `src/installer/bootstrap/` | Shell and PowerShell sources for the install and uninstall release scripts |
| `scripts/` | Build staging, repository-to-release source mapping and release asset preparation/verification |
| `tests/` | Automated suites, isolated fixtures and platform compatibility checks |
| `tests/vendor/` | Unmodified Acorn parser and license for the test sandbox only |
| `.github/` | Cross-platform checks, release publication and issue templates |

`src/installer/install.mjs` coordinates installation and updates. It uses
`packages.mjs` to download and extract the upstream package, `manifest.mjs`
to identify managed files and `startup-check.mjs` to verify the staged runtime.

`src/native/executable-reader.mjs` reads executable sections and Bun compiled
images. `aot-patches.mjs` patches native strings and injects the preload.
`patch.mjs` writes the executable and signs it on macOS.

`src/runtime/preload.mjs` installs built-in hooks before loading `cli.mjs`,
redirects session storage and prepares the native plugin. `settings.mjs` defines
runtime defaults. `native-bridge.mjs` connects to the SDK and tool registry.
`plugin-hooks.mjs` registers model and UI callbacks. `src/prompts/assembly.mjs`
assembles requests using the text rules in `src/prompts/policy.mjs`.

`src/providers/config.mjs` reads and validates provider settings.
`src/providers/import.mjs` implements `clawgod import`. The CLI selects the native
Anthropic transport or starts `openai-proxy.mjs` for OpenAI Chat Completions.

## Build and installation

```sh
bun install
bun run build
bun run build:check
```

The build writes the four install/uninstall entry scripts to the repository
root and produces `dist/clawgod-runtime.tar.gz` and `dist/SHA256SUMS`. A release
build uses `bun scripts/build.mjs --release vX.Y.Z` to pin the installer tag and
runtime version. The development Bun version comes from `.bun-version` and the
minimum supported Bun version comes from `package.json`. By default, the installer
resolves the `latest` tag of the platform-specific Claude Code package on npm,
as configured in `src/runtime/runtime-version.json`.

`scripts/runtime-sources.mjs` maps source paths to filenames in the flat runtime
archive. During staging it rewrites mapped relative references. For example,
`src/installer/install.mjs` ships as `install-runtime.mjs` and
`src/runtime/preload.mjs` ships as `aot-runtime.mjs`. The temporary plugin uses
the installed module names. Its generated `assembly.mjs` holds configuration,
while `src/prompts/assembly.mjs` ships as `prompt-runtime.mjs`.

The platform scripts verify the ClawGod_Y release archive against `SHA256SUMS`
before running `install-runtime.mjs`. Installation, updates and uninstallation
share an exclusive lock at `~/.clawgod-install.lock`.

Running `clawgod update` checks the latest ClawGod_Y release on GitHub and the
upstream Claude Code version on npm. An optional `stable` tag or explicit version
selects the upstream package. If both versions are current and the runtime files
are present, the command skips reinstallation. For a newer ClawGod_Y release,
the updater verifies the archive and its version before using its installer.

The installer caches the original upstream archive in `~/.clawgod/.upstream.tgz`
when npm supplies a SHA-512 digest. It reuses the archive only if the digest
matches the selected package. This lets a new ClawGod_Y release reapply its
patches without downloading the same Claude Code package again.

The installer patches the native executable in a temporary directory and runs
`--version` there. It checks the reported version and waits for the runtime to
confirm initialization. Only then does it back up the managed files, move the
verified runtime into place and publish the launcher. If replacement fails, it
attempts to restore the backup. Uninstall removes managed files and the cached
archive while preserving user configuration and session data in `~/.clawgod/`.

## Existing verification entrypoints

`bun run check` runs the configured type and lint checks. `bun run test` runs
all suites under `tests/`. The `runtime/`, `prompts/`, `native/`, `providers/`
and `installer/` suites mirror `src/`. The `test:unit`, `test:installer` and
`test:proxy` scripts retain their existing selections. `tests/fixtures/` holds
the parser-backed sandbox.

`tests/compat/` contains provider preservation, terminal and coverage checks.
To compare native requests with a temporary patched copy, supply an original
executable to the capture script. It uses the same staging logic as the build.

```sh
bun tests/compat/native-capture.mjs /path/to/claude
```

PowerShell installer sources remain BOM-free ASCII for Windows PowerShell 5.1.
