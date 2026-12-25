[English](README.md) | [简体中文](README.zh-CN.md) | **日本語**

# GakuLoader-Registry

**GakuLoader** プラグインマーケット（`gakuloader-plugin/1`）向けの公式中央プラグインレジストリ、検証ツール、および GitHub トピック自動検出スナップショットリポジトリです。

## ブランチ構成

| ブランチ | 内容 | 用途 |
|---|---|---|
| `main` | `official.json`, `curated.json`, `withdrawn.json`, `scripts/`, `.github/` | 公式・厳選プラグインフィード、スキーマおよび検証ツール |
| `dist` | `tagged.json`, `changes.json` | GitHub Actions により定期更新される GitHub トピック検出スナップショット |

## 信頼レベルと Origin Pinning

GakuMarket はクライアント側の購読設定に基づいて 5 段階の信頼レベルを適用します（リモートマニフェスト側で自己申告により `official` ステータスを付与することはできません）：

1. **`official`**（`official.json`）：コアローダー（`gakuloader.core`）および公式システムプラグイン（`gaku.market`）。HTTPS、Origin Pinning、`gakuloader-plugin.json` の整合性、および SHA-256（`SHA256SUMS.txt` / リリースアセットダイジェスト）により検証されます。
   - セキュリティ境界：リリース配信プラットフォームおよびメンテナーアカウントが信頼の起点となり、SHA-256 は独立した暗号学的真正性ではなくダウンロードおよびペイロードの完全性を検証します。
2. **`curated`**（`curated.json`）：Pull Request によるレビューを経て掲載されたコミュニティおよびコンパニオンプラグイン。SHA-256 と `gakuloader-plugin.json` の整合性で検証されます。
3. **`custom-feed`**：ユーザーが手動追加した HTTPS フィード。
4. **`github-discovered`**（`dist/tagged.json` またはライブ GitHub API）：`gakumas`、`gakumas-plugin`、`gakuloader-plugin` のいずれかのトピックが付与され、リポジトリルートに有効な `gakuloader-plugin.json` を持つリポジトリ。UI 上では未レビューとして表示されます。
5. **`local-manual`**：`GakuLoader/plugins/` に手動で配置されたローカルプラグイン。

インストール済みプラグインには厳格な **Origin Pinning** が適用されます。ユーザーが配信元の切り替えを明示的に承認しない限り、更新チェックは元のインストール元からのみ行われます。

## プラグイン作者向けオンボーディング

### 1. リポジトリルートに `gakuloader-plugin.json` を追加する

リポジトリのルート（および Release ZIP アーカイブのルート）には、`gakuloader-plugin/1` に準拠した `gakuloader-plugin.json` を配置する必要があります：

```json
{
  "schema": "gakuloader-plugin/1",
  "id": "author.my-plugin",
  "kind": "plugin",
  "systemPlugin": false,
  "name": "MyPlugin",
  "summary": "Short description of what the plugin does.",
  "authors": ["YourName"],
  "license": "MIT",
  "categories": ["utility"],
  "tags": ["gakumas"],
  "links": {
    "repository": "https://github.com/YourName/MyPlugin",
    "issues": "https://github.com/YourName/MyPlugin/issues"
  },
  "compatibility": {
    "minLoaderVersion": ">=1.1.0",
    "abiVersion": 1
  },
  "dependencies": [],
  "conflicts": [],
  "release": {
    "provider": "github-releases",
    "assetPattern": "MyPlugin-*-win-x64.zip",
    "prereleaseAssetPattern": "MyPlugin-*-win-x64.zip"
  },
  "install": {
    "layout": "plugins-root",
    "entryDll": "MyPlugin.dll",
    "auxiliaryDlls": [],
    "preservePaths": []
  }
}
```

主な検証ルール：
- `schema` は `"gakuloader-plugin/1"` である必要があります。
- `id` は `^[a-z0-9][a-z0-9._-]{1,63}$` に一致する必要があります。
- `kind` は `"plugin"`、`"system-plugin"`、`"loader"`、`"component"` のいずれかである必要があります（`systemPlugin` が `true` を取れるのは `kind === "system-plugin"` の場合のみです）。
- `"plugin"` および `"system-plugin"` の場合、`install.layout` は `"plugins-root"`、かつ `install.entryDll` はパス区切りや親ディレクトリ参照（`..`）を含まない純粋な `.dll` ファイル名である必要があります。
- すべての URL は `https://` を使用する必要があります。
- 任意のマルチブランチ更新チャンネル（後方互換）：
  - `release.defaultChannel`：`^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$` に一致するデフォルトチャンネル ID。
  - `release.assetPattern` / `release.prereleaseAssetPattern`：安全なパターン文字列または非空の配列。省略・不一致時はヒューリスティック選択にフォールバックします。
  - `release.channels[]`：一意の `id` と任意の `branch`、`label`、`labels`、`tagPattern`、`includePrerelease`、`assetPattern`、`hidden`、`archived` を指定できる明示的なチャンネルルール配列。

### 2. GitHub トピック自動検出を有効にする（任意）

GitHub リポジトリに次のトピックを 1 つ以上設定してください：
- `gakuloader-plugin`（推奨）
- `gakumas-plugin`
- `gakumas`

定期クローラーがこれらのトピックを巡回し、ルートにある `gakuloader-plugin.json` を検証したうえで `release.assetPattern` に一致する GitHub Releases をインデックスします。まだ Release が公開されていないリポジトリも検出対象となりますが、ダウンロードは無効状態で表示されます。

### 3. `curated.json` へ Pull Request を送信する

1. ローカル環境でマニフェストを検証します（Node.js >= 20 が必要です）：
   ```bash
   node scripts/validate-registry.mjs --manifests path/to/your/gakuloader-plugin.json
   ```
2. `curated.json` にパッケージエントリを追加します（`verifiedAt`、`manifestUrl`、`release` メタデータを含めて整然と追記してください）。
3. PR を作成する前に、すべての検証とテストを実行します：
   ```bash
   node scripts/validate-registry.mjs
   npm test
   ```

## スクリプト一覧

- `node scripts/validate-registry.mjs` — `official.json`、`curated.json`、`withdrawn.json` を検証します。
- `node scripts/validate-registry.mjs --manifests <path...>` — 単体の `gakuloader-plugin.json` ファイルを検証します。
- `node scripts/validate-registry.mjs --dist-dir <dir>` — `tagged.json` と `changes.json` を検証します。
- `node scripts/crawl-github-tags.mjs [--offline --fixtures <file>] --out-dir <dir>` — `tagged.json` と `changes.json` を生成します。
- `npm test` — レジストリ、マニフェスト、撤回フィード、およびオフラインクローラーのすべてのテストを実行します。
