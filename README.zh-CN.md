[English](README.md) | **简体中文** | [日本語](README.ja.md)

# GakuLoader-Registry

面向 **GakuLoader** 插件市场（`gakuloader-plugin/1`）的中心化插件注册表、校验工具集以及 GitHub Topic 自动发现快照仓库。

## 分支结构

| 分支 | 内容 | 用途 |
|---|---|---|
| `main` | `official.json`、`curated.json`、`withdrawn.json`、`scripts/`、`.github/` | 规范的精选与官方插件订阅源、Schema 与校验工具 |
| `dist` | `tagged.json`、`changes.json` | 由 GitHub Actions 定时更新的 GitHub Topic 发现快照 |

## 可信等级与 Origin Pinning

GakuMarket 依据客户端订阅配置执行五级可信模型（远端清单不可自行声明 `official` 状态）：

1. **`official`**（`official.json`）：核心加载器（`gakuloader.core`）与官方系统插件（`gaku.market`）。通过 HTTPS、Origin Pinning、`gakuloader-plugin.json` 一致性及 SHA-256（`SHA256SUMS.txt` / Release 资产摘要）校验。
   - 安全边界：Release 托管平台与维护者账号构成信任根；SHA-256 用于验证下载与载荷完整性，而非独立的密码学身份认证。
2. **`curated`**（`curated.json`）：通过 Pull Request 审核收录的社区与配套插件。通过 SHA-256 与 `gakuloader-plugin.json` 一致性校验。
3. **`custom-feed`**：用户自行添加的 HTTPS 订阅源。
4. **`github-discovered`**（`dist/tagged.json` 或实时 GitHub API）：带有 `gakumas`、`gakumas-plugin` 或 `gakuloader-plugin` Topic 且根目录包含有效 `gakuloader-plugin.json` 的仓库。界面中会标记为未审核。
5. **`local-manual`**：本地手动安装至 `GakuLoader/plugins/` 的插件。

已安装的插件遵循严格的 **Origin Pinning（来源锁定）**：除非用户明确确认切换来源，否则仅从原始安装来源检查更新。

## 插件作者接入指南

### 1. 在仓库根目录添加 `gakuloader-plugin.json`

仓库根目录（以及 Release ZIP 压缩包根目录）必须包含符合 `gakuloader-plugin/1` 规范的 `gakuloader-plugin.json`：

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

关键校验规则：
- `schema` 必须为 `"gakuloader-plugin/1"`。
- `id` 必须匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`。
- `kind` 必须为 `"plugin"`、`"system-plugin"`、`"loader"` 或 `"component"`（仅当 `kind === "system-plugin"` 时 `systemPlugin` 才可为 `true`）。
- 对于 `"plugin"` 与 `"system-plugin"`，`install.layout` 必须为 `"plugins-root"`，且 `install.entryDll` 必须为纯 `.dll` 文件名，禁止包含路径分隔符或目录穿越（`..`）。
- 所有 URL 必须使用 `https://`。
- 可选多分支更新通道配置（均向后兼容）：
  - `release.defaultChannel`：默认通道 ID（匹配 `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$`）。
  - `release.assetPattern` / `release.prereleaseAssetPattern`：支持单个安全通配符字符串，或非空字符串数组（按顺序匹配）；省略或未命中时爬虫会回退到启发式资产选择（排除 `source`/`src`/`desktop`/`all-in-one`）。
  - `release.channels[]`：显式通道规则数组，每项包含唯一 `id`，以及可选的 `branch`、`label`、`labels`（多语言映射）、`tagPattern`、`includePrerelease`、`assetPattern`、`hidden`、`archived`。

### 2. 启用 GitHub Topic 自动发现（可选）

为仓库添加以下一个或多个 GitHub Topic：
- `gakuloader-plugin`（推荐）
- `gakumas-plugin`
- `gakumas`

定时爬虫会扫描这些 Topic，校验根目录的 `gakuloader-plugin.json`，并索引匹配 `release.assetPattern` 的 GitHub Releases。尚未发布 Release 的仓库仍可被发现，仅禁用下载安装。

### 3. 向 `curated.json` 提交 Pull Request

1. 在本地校验你的仓库清单（需要 Node.js >= 20）：
   ```bash
   node scripts/validate-registry.mjs --manifests path/to/your/gakuloader-plugin.json
   ```
2. 将你的插件条目添加到 `curated.json`（按规范整理或追加，并包含 `verifiedAt`、`manifestUrl` 与 `release` 元数据）。
3. 提交 PR 前运行完整校验与测试：
   ```bash
   node scripts/validate-registry.mjs
   npm test
   ```

## 脚本说明

- `node scripts/validate-registry.mjs` — 校验 `official.json`、`curated.json` 与 `withdrawn.json`。
- `node scripts/validate-registry.mjs --manifests <path...>` — 校验独立的 `gakuloader-plugin.json` 文件。
- `node scripts/validate-registry.mjs --dist-dir <dir>` — 校验 `tagged.json` 与 `changes.json`。
- `node scripts/crawl-github-tags.mjs [--offline --fixtures <file>] --out-dir <dir>` — 生成 `tagged.json` 与 `changes.json`。
- `npm test` — 运行全部注册表、清单、撤回列表及离线爬虫测试。
