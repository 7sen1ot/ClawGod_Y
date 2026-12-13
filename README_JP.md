<div align="center">

# ClawGod_Y

[Claude Code](https://docs.anthropic.com/en/docs/claude-code) のネイティブ AOT ランタイムパッチ。

[![Bun](https://img.shields.io/badge/Bun-1.4.3%2B-000000?logo=bun&logoColor=white)](https://bun.sh/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-555)](#使用方法)
[![License](https://img.shields.io/badge/License-GPL_v3-orange)](./LICENSE)

[概要](#概要) · [使用方法](#使用方法) · [セキュリティの範囲](#セキュリティの範囲) · [ライセンスと関連ファイル](#ライセンスと関連ファイル)

[English](README.md) | [中文](README_ZH.md) | [日本語](README_JP.md)

</div>

## 概要

ClawGod_Y は公式 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) のネイティブ AOT 実行ファイルにパッチを適用し、ソフトウェア開発、技術調査、許可されたセキュリティテストに利用します。Bun はインストーラ、管理コマンド、ランタイムフックで使用します。

本プロジェクトは [0Chencc/clawgod](https://github.com/0Chencc/clawgod) を参考にしています。オープンソース化してくれた原プロジェクトに感謝します。本フォークはパッチ済みのネイティブランタイムを独立してインストールします：

- **`clawgod` がパッチ済みのネイティブ Claude Code を起動します。** デフォルトの上流バージョンは [runtime-version.json](./src/runtime/runtime-version.json) で固定されています。ランタイムファイルとセッションデータは `~/.clawgod`（Windows では `%USERPROFILE%\.clawgod`）、ランチャは `~/.local/bin` に配置されます。
- **Claude Code がすでにインストールされている場合、既存の `claude` コマンドは変更されません。** 公式 Claude Code の事前インストールは不要です。既存のオリジナルの `claude update` は通常どおり動作します。
- **互換性はネイティブ AOT の形式と必須アンカーに依存します。** 未対応の形式、必須アンカーの欠落、起動確認の失敗でインストールを中止し、置き換えに失敗した場合は既存のインストールを復元します。
- **ランタイムフックがプロンプト、識別情報、セッション分離、権限設定を処理します。** 同梱のシステムプロンプトを読み込み、デフォルトで権限確認を省略するモードを使い、アプリケーションのサンドボックスを無効にします。

## 使用方法

### 必要条件

| 項目 | 要件 |
| --- | --- |
| ホスト | x64 または ARM64 の Windows、macOS、Linux/WSL |
| ランタイム | Bun 1.4.3 以降。未検出時は自動インストールします。 |
| Windows | PowerShell 5.1 以降と `tar.exe` |
| macOS / Linux / WSL | Bash、`curl`、`tar`。Bun の自動インストールには `unzip` も必要です。macOS ではシステムの `codesign` を使います。 |

### インストール

**macOS / Linux / WSL：**

```bash
curl -fsSL https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.sh | bash
```

**Windows PowerShell：**

```powershell
irm https://github.com/7sen1ot/ClawGod_Y/releases/latest/download/install.ps1 | iex
```

インストール後、新しいターミナルを開き、`clawgod` を実行してください。macOS/Linux でインストーラから案内された場合は、`~/.local/bin` を `PATH` に追加します。

### ソースからのインストール

Bun と `tar` が利用できる状態で、このリポジトリのチェックアウト先から実行します：

```sh
bun install
bun run build
tar -xzf dist/clawgod-runtime.tar.gz -C dist
bun dist/install-runtime.mjs
```

現在のソース実装をインストールします。指定した上流のネイティブパッケージをダウンロードし、実行ファイルにパッチを適用して `--version` を確認します。ソース構成とビルド手順は[アーキテクチャ](./docs/architecture.md)を参照してください。

### モデルの設定と開始

`~/.clawgod/provider.json`（Windows では `%USERPROFILE%\.clawgod\provider.json`）は任意の設定ファイルで、Claude 自身の設定とは独立しています。起動時には自動作成されません：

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

OpenAI Chat Completions 互換サービスの場合は `protocol` を `openai-chat` に設定し、プロバイダの `baseURL`、API キー、モデル名を入力してください。

既存の Claude サブスクリプションのログインを使う場合、`provider.json` は作成しないか、デフォルトのままにします。ネイティブランタイムは既存の Claude 認証と設定を使い、セッションデータは `~/.clawgod/state` に分離します。プロバイダ設定の変更後は `clawgod` を再起動してください。

必須のアプリケーションプロンプトは `~/.clawgod/system-prompt.md` に配置され、ソースは [system-prompt.md](./src/runtime/system-prompt.md) です。プロジェクトやユーザーディレクトリの `CLAUDE.md`、`AGENTS.md` の自動読み込みはランタイムが無効にします。

### アンインストール

```bash
clawgod --uninstall
```

`clawgod` を起動できない場合、**macOS / Linux / WSL** では `bash "$HOME/.clawgod/uninstall.sh"`、**Windows PowerShell** では `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.clawgod\uninstall.ps1"` を実行してください。

アンインストールでは `clawgod` ランチャ、インストーラが管理するランタイムファイル、生成物を削除します。`provider.json`、`assembly.json` などのユーザー設定と、`~/.clawgod/state` 以下のセッションデータ、公式 Claude の設定は保持します。旧版の `features.json` と `flags.json` が残っていても、現在の AOT ランタイムは機能の上書きには使用しません。

## セキュリティの範囲

使用前に[免責事項および利用コンプライアンス通知](./SECURITY.md)をお読みください。

- **合法的な許可**：自分のシステム、明示的に許可されたターゲット、テストが許可された CTF やラボ環境でのみ使用してください。許可された資産・期間・操作の範囲内に留まってください。許可のない侵入、データ窃取、破壊行為は禁止です。
- **人間によるレビュー**：モデルの判断やツールの結果は、生の証拠・実際の影響・カバレッジと照らし合わせて検証してください。ランタイムはデフォルトで権限確認を省略するモードを使い、アプリケーションのサンドボックスを無効にしますが、すべてのネイティブチェック、OS の権限、モデルサービスのポリシーを解除するものではありません。
- **情報保護**：ソースコード、ログ、認証情報などを送信する前に、機密保持要件とモデルサービスのデータ処理条項への準拠を確認してください。
- **リソース管理**：モデルサービスで利用上限を設定し、実行時間・ディスク使用量・証拠の保存を自身で管理してください。

ユーザーはテストの許可を取得し、自身の行為とその結果について法的責任を負う必要があります。本プロジェクトのライセンスは、第三者のシステムへのテストを許可するものではありません。

## ライセンスと関連ファイル

このリポジトリは [GNU General Public License v3.0](./LICENSE) の下でライセンスされています。ライセンス条項に従う限り、使用・改変・配布・商用利用が可能です。配布時には、著作権表示・ライセンス・対応するソースコードに関する義務を遵守してください。全文は `LICENSE` を参照してください。

サードパーティのソフトウェア、依存関係、ブランド資産は、それぞれのライセンスと権利表示に従います。このリポジトリのライセンスは、Claude Code、モデルサービス、その他のサードパーティコンポーネントの利用規約に取って代わるものではありません。

| ファイル | 内容 |
| --- | --- |
| [LICENSE](./LICENSE) | GNU GPL v3 の英語全文 |
| [SECURITY.md](./SECURITY.md) | 免責事項、利用コンプライアンス要件、デプロイリスク |
