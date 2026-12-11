<div align="center">

# ClawGod_Y

[Claude Code](https://docs.anthropic.com/en/docs/claude-code) 原生 AOT 运行时补丁。

[![Bun](https://img.shields.io/badge/Bun-1.4.3%2B-000000?logo=bun&logoColor=white)](https://bun.sh/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-555)](#使用方法)
[![License](https://img.shields.io/badge/License-GPL_v3-orange)](./LICENSE)

[概述](#概述) · [使用方法](#使用方法) · [安全范围](#安全范围) · [许可证与相关文件](#许可证与相关文件)

[English](README.md) | [中文](README_ZH.md) | [日本語](README_JP.md)

</div>

## 概述

ClawGod_Y 对官方 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 原生 AOT 可执行文件应用补丁，用于软件工程、技术研究和授权安全测试。Bun 用于安装器、管理命令和运行时钩子。

项目参考了 [0Chencc/clawgod](https://github.com/0Chencc/clawgod)，感谢原项目的开源工作。本 fork 将打补丁后的原生运行时独立安装：

- **`clawgod` 启动打补丁后的原生 Claude Code。** 默认上游版本固定在 [runtime-version.json](./src/runtime/runtime-version.json) 中。运行时文件与会话数据存放在 `~/.clawgod`（Windows 下为 `%USERPROFILE%\.clawgod`），启动器安装到 `~/.local/bin`。
- **如果本机已有 Claude Code，原版 `claude` 命令保持不变。** 无需预先安装官方 Claude Code；已有的原版 `claude update` 照常工作。
- **兼容性取决于原生 AOT 格式和必需锚点。** 格式不受支持、必需锚点缺失或启动检查失败时会中止安装；替换失败时恢复已有安装。
- **运行时钩子负责提示词、身份、会话隔离和权限设置。** 应用加载内置系统提示词，默认使用跳过权限模式并关闭应用沙箱。

## 使用方法

### 环境要求

| 项目 | 要求 |
| --- | --- |
| 主机 | x64 或 ARM64 架构的 Windows、macOS 或 Linux/WSL |
| 运行时 | Bun 1.4.3 或更高版本；缺失时自动安装。 |
| Windows | PowerShell 5.1 或更高版本，以及 `tar.exe` |
| macOS / Linux / WSL | Bash、`curl` 和 `tar`。自动安装 Bun 还需要 `unzip`；macOS 使用系统自带的 `codesign`。 |

### 安装

**macOS / Linux / WSL：**

```bash
curl -fsSL https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.sh | bash
```

**Windows PowerShell：**

```powershell
irm https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.ps1 | iex
```

安装完成后打开新终端，运行 `clawgod`。macOS/Linux 若收到安装器提示，需将 `~/.local/bin` 加入 `PATH`。

### 从源码安装

在本仓库检出目录中执行，需已安装 Bun 和 `tar`：

```sh
bun install
bun run build
tar -xzf dist/clawgod-runtime.tar.gz -C dist
bun dist/install-runtime.mjs
```

此方式安装当前源码实现：下载指定的上游原生包，修改可执行文件，检查 `--version`，源码目录和构建流程见[架构说明](./docs/architecture.md)。

### 配置模型并开始使用

`~/.clawgod/provider.json`（Windows 下为 `%USERPROFILE%\.clawgod\provider.json`）是可选配置，独立于 Claude 自身的配置，启动时不会自动创建：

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

使用 OpenAI Chat Completions 兼容服务时，将 `protocol` 设为 `openai-chat`，并填写服务商的 `baseURL`、API 密钥和模型名称。

使用已有 Claude 订阅登录时，可不创建 `provider.json`，或保持其默认值。原生运行时继续使用现有 Claude 认证与配置；会话数据单独存放在 `~/.clawgod/state`。修改供应商配置后重启 `clawgod`。

应用必需的提示词安装为 `~/.clawgod/system-prompt.md`，来源是 [system-prompt.md](./src/runtime/system-prompt.md)。运行时禁止自动加载项目或用户目录中的 `CLAUDE.md`、`AGENTS.md` 指令。

### 卸载

```bash
clawgod --uninstall
```

如果 `clawgod` 无法启动，**macOS / Linux / WSL** 可运行 `bash "$HOME/.clawgod/uninstall.sh"`；**Windows PowerShell** 可运行 `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.clawgod\uninstall.ps1"`。

卸载会移除 `clawgod` 启动器、安装器管理的运行时文件及生成产物，保留 `provider.json`、`assembly.json` 等用户配置和 `~/.clawgod/state` 下的会话数据，也保留官方 Claude 配置。旧版遗留的 `features.json`、`flags.json` 可能仍在，但当前 AOT 运行时不再使用它们覆盖功能开关。

## 安全范围

使用前请阅读[免责声明与使用合规须知](./SECURITY.md)。

- **合法授权**：仅用于你自己的系统、获得明确授权的目标，以及允许测试的 CTF 或实验环境。严格限定在授权的资产、时间窗口和操作范围内。严禁未经授权的入侵、数据窃取和破坏行为。
- **人工复核**：对照原始证据、实际影响和覆盖范围，核实模型判断与工具结果。运行时默认使用跳过权限模式并关闭应用沙箱，但不代表全部原生检查、操作系统权限或模型服务策略均被移除。
- **信息保护**：在提交源代码、日志、凭证或其他材料之前，确保符合保密要求以及模型服务的数据处理条款。
- **资源控制**：向模型服务商配置消费限额，并自行管理执行时长、磁盘占用和证据留存。

用户必须获得测试授权，并对自身行为及其后果承担法律责任。本项目许可证不授予对第三方系统进行测试的任何许可。

## 许可证与相关文件

本仓库采用 [GNU 通用公共许可证 v3.0](./LICENSE)。在遵守许可证条款的前提下，允许使用、修改、分发及商业使用。分发时须遵守有关版权声明、许可证文本及对应源代码的相关义务。完整条款见 `LICENSE`。

第三方软件、依赖及品牌资产仍受其各自的许可证与权利声明约束。本仓库许可证不替代 Claude Code、模型服务或其他第三方组件的使用条款。

| 文件 | 内容 |
| --- | --- |
| [LICENSE](./LICENSE) | GNU GPL v3 英文全文 |
| [SECURITY.md](./SECURITY.md) | 免责声明、使用合规要求与部署风险 |
