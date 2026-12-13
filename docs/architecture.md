# ClawGod_Y architecture

ClawGod_Y installs a patched native Claude Code AOT executable. Bun runs the
installer and the management commands, and the native executable preloads the
application runtime. The project does not rebuild Claude from extracted sources.

## Source boundaries

All paths below are relative to the repository root.

| Directory | Responsibility |
| --- | --- |
| `src/runtime/` | CLI bootstrap, native preload and plugin hooks, prompt assembly, runtime settings and bundled prompt/version metadata |
| `src/providers/` | Provider configuration, interactive provider import and the Anthropic Messages to OpenAI Chat Completions proxy |
| `src/native/` | ELF, Mach-O and PE readers, Bun AOT image patches, preload injection and macOS signing |
| `src/installer/` | Release and upstream version checks, package caching, staged installation, startup verification, rollback and uninstall |
| `installers/` | Shell and PowerShell install/uninstall entry scripts used to produce release assets |
| `scripts/` | Build staging, repository-to-release source mapping and release asset preparation/verification |
| `tests/` | Automated suites, isolated fixtures and platform compatibility checks |
| `vendor/` | Unmodified Acorn parser and its license; used by the test sandbox, excluded from runtime payloads |
| `.github/` | GitHub workflows and issue templates |

`src/providers/config.mjs` reads and validates provider settings;
`import-provider.mjs` implements `clawgod import`. The CLI selects the native
Anthropic transport or starts `openai-proxy.mjs` for OpenAI Chat Completions.

`src/native/executable.mjs` reads executable sections and Bun compiled images.
`aot-patches.mjs` patches native identity strings and injects the preload;
`patch-native.mjs` writes the executable and signs it on macOS.

`src/runtime/aot-runtime.mjs` installs builtin hooks before loading `cli.mjs`,
redirects session storage and prepares the native plugin. `aot-hooks.mjs` and
`prompt-runtime.mjs` apply prompt rules and normalize application identity.
`settings.mjs` owns runtime environment defaults and settings overrides;
`src/installer/runtime-files.mjs` owns payload and lifecycle cleanup lists.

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

`scripts/runtime-sources.mjs` maps the organized source tree to the existing
flat runtime payload. During staging it rewrites mapped relative file literals
to their installed filenames. Public entrypoints such as `cli.mjs`,
`install-runtime.mjs` and `patch.mjs`, as well as release asset names, stay stable.
There are no forwarding modules at the old repository paths.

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

`bun run check` runs the configured type and lint checks. `bun run test` runs all
suites under `tests/`; `test:unit`, `test:installer` and `test:proxy` retain their
existing suite selections. `tests/fixtures/` contains the native capture fixture
and the parser-backed sandbox. Native capture uses the same staged source reader
as the build. `tests/compat/` contains provider preservation and terminal checks
used by CI. GitHub workflows cover the supported operating systems and release
asset publication.

PowerShell installer sources remain BOM-free ASCII for Windows PowerShell 5.1.
