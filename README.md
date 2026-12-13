<div align="center">

# ClawGod_Y

[Claude Code](https://docs.anthropic.com/en/docs/claude-code) native AOT runtime patches.

[![Bun](https://img.shields.io/badge/Bun-1.4.3%2B-000000?logo=bun&logoColor=white)](https://bun.sh/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-555)](#usage)
[![License](https://img.shields.io/badge/License-GPL_v3-orange)](./LICENSE)

[Overview](#overview) · [Usage](#usage) · [Security Scope](#security-scope) · [License and Related Files](#license-and-related-files)

[English](README.md) | [中文](README_ZH.md) | [日本語](README_JP.md)

</div>

## Overview

ClawGod_Y patches the official [Claude Code](https://docs.anthropic.com/en/docs/claude-code) runtime for software engineering, technical research, and authorized security testing. **Current and future releases support only native ahead-of-time (AOT) builds of Claude Code.**

The project draws on [0Chencc/clawgod](https://github.com/0Chencc/clawgod). Thanks to the original project for its open-source work. This fork installs its patched native runtime separately:

- **`clawgod` starts patched native Claude Code.** By default, the installer downloads the upstream `latest` release for your platform, as configured in [runtime-version.json](./src/runtime/runtime-version.json). Runtime files and session data live under `~/.clawgod` (`%USERPROFILE%\.clawgod` on Windows). The launcher is installed in `~/.local/bin`.
- **If Claude Code is already installed, its original `claude` command stays unchanged.** You don’t need to install Claude Code beforehand. If you already have it, `claude update` continues to work as usual.
- **New AOT builds must still pass compatibility checks.** The patch currently supports only Bun AOT image format 5. Installation stops if the format is incompatible, a required patch anchor is missing, or the startup check fails.

## Usage

### Requirements

| Item | Requirement |
| --- | --- |
| Host | Windows, macOS, or Linux/WSL on x64 or ARM64 |
| Runtime | Bun 1.4.3 or later; installed automatically if missing. |
| Windows | PowerShell 5.1 or later and `tar.exe` |
| macOS / Linux / WSL | Bash, `curl`, and `tar`. Automatic Bun installation also requires `unzip`; macOS uses the system `codesign` tool. |

### Installation

**macOS / Linux / WSL:**

```bash
curl -fsSL https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.sh | bash
```

**Windows PowerShell:**

```powershell
irm https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.ps1 | iex
```

After installation, open a new terminal and run `clawgod`. On macOS, Linux, or WSL, add `~/.local/bin` to `PATH` if the installer requests it.

Run `clawgod update` to check both the latest stable release of ClawGod_Y and the version of Claude Code tagged `latest`.

### Install from Source

From a checkout of this repository, with Bun and `tar` available:

```sh
bun install
bun run build
tar -xzf dist/clawgod-runtime.tar.gz -C dist
bun dist/install-runtime.mjs
```

### Configure a Model and Get Started

`~/.clawgod/provider.json` (`%USERPROFILE%\.clawgod\provider.json` on Windows) is optional and independent of Claude's own settings. Startup does not create it automatically:

```json
{
  "protocol": "anthropic",
  "apiKey": "REPLACE_WITH_YOUR_API_KEY",
  "baseURL": "https://api.anthropic.com",
  "model": "main-model-id",
  "smallModel": "small-model-id",
  "effort": "max",
  "timeoutMs": 3000000
}
```

For an OpenAI Chat Completions-compatible service, set `protocol` to `openai-chat` and enter the provider's `baseURL`, API key, and model name.

For an existing Claude subscription login, leave `provider.json` absent or at its defaults. The native runtime continues to use existing Claude authentication and configuration; session data is kept separately under `~/.clawgod/state`. Restart `clawgod` after changing provider settings.

The required application prompt is installed as `~/.clawgod/system-prompt.md`, sourced from [system-prompt.md](./src/runtime/system-prompt.md). Automatic loading of project/user `CLAUDE.md` and `AGENTS.md` instructions is disabled by the runtime.

### Uninstallation

```bash
clawgod --uninstall
```

If `clawgod` cannot start, on **macOS / Linux / WSL** run `bash "$HOME/.clawgod/uninstall.sh"`; in **Windows PowerShell** run `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.clawgod\uninstall.ps1"`.

Uninstalling ClawGod_Y removes the `clawgod` launcher, runtime files managed by the installer, and generated files. It preserves user settings such as `provider.json` and `assembly.json`, session data under `~/.clawgod/state`, and the official Claude settings.

## Security Scope

Read the [Disclaimer and Usage Compliance Notice](./SECURITY.md) before use.

- **Legal authorization** — Use only on your own systems, explicitly authorized targets, and CTFs or labs that permit testing. Stay within the authorized assets, time window, and operations. Unauthorized intrusion, data theft, and destruction are prohibited.
- **Human review** — Tools may run without confirmation even when permission rules require approval or deny access. Run ClawGod_Y in an isolated environment and verify model judgments and tool findings against the original evidence, actual impact, and coverage.
- **Information protection** — Before submitting source code, logs, credentials, or other materials, ensure compliance with confidentiality requirements and the model service's data processing terms.
- **Resource control** — Configure spending limits with your model service, and manually manage execution time, disk usage, and evidence retention.

Users must obtain testing authorization and are legally responsible for their actions and the resulting consequences. The project license does not grant permission to test third-party systems.

## License and Related Files

This repository is licensed under the [GNU General Public License v3.0](./LICENSE). Use, modification, distribution, and commercial use are permitted subject to the license's terms. Distribution requires compliance with applicable obligations concerning copyright notices, the license, and corresponding source code. See `LICENSE` for the full terms.

Third-party software, dependencies, and brand assets remain subject to their respective licenses and rights notices. This repository's license does not replace the terms of use for Claude Code, model services, or other third-party components.

| File | Contents |
| --- | --- |
| [LICENSE](./LICENSE) | Full English text of the GNU GPL v3 |
| [SECURITY.md](./SECURITY.md) | Disclaimer, usage compliance requirements, and deployment risks |
