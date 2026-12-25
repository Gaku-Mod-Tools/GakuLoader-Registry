**English** | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

# GakuLoader-Registry

Central plugin registry, validation tooling, and GitHub topic discovery snapshots for the **GakuLoader** Plugin Marketplace (`gakuloader-plugin/1`).

## Branch Layout

| Branch | Contents | Purpose |
|---|---|---|
| `main` | `official.json`, `curated.json`, `withdrawn.json`, `scripts/`, `.github/` | Canonical curated & official plugin feeds, schemas, and tooling |
| `dist` | `tagged.json`, `changes.json` | Scheduled GitHub topic discovery snapshot updated by GitHub Actions |

## Trust Levels & Origin Pinning

GakuMarket enforces five trust levels determined by client subscription configuration (remote manifests cannot self-assign `official` status):

1. **`official`** (`official.json`): Core loader (`gakuloader.core`) and official system plugins (`gaku.market`). Verified via HTTPS, Origin Pinning, `gakuloader-plugin.json` consistency, and SHA-256 (`SHA256SUMS.txt` / release asset digest).
   - Security boundary: The release hosting platform and maintainer accounts are the trust root; SHA-256 validates download/payload integrity rather than independent cryptographic authenticity.
2. **`curated`** (`curated.json`): Community and companion plugins reviewed via Pull Request. Verified by SHA-256 and `gakuloader-plugin.json` consistency.
3. **`custom-feed`**: User-added HTTPS feeds.
4. **`github-discovered`** (`dist/tagged.json` or live GitHub API): Repositories tagged with `gakumas`, `gakumas-plugin`, or `gakuloader-plugin` containing a valid root `gakuloader-plugin.json`. Displayed as unreviewed in UI.
5. **`local-manual`**: Plugins installed locally into `GakuLoader/plugins/`.

Installed plugins use strict **Origin Pinning**: updates are checked only from the original installation source unless the user explicitly confirms switching sources.

## Plugin Author Onboarding

### 1. Add `gakuloader-plugin.json` to your repository root

Your repository root (and Release ZIP archive) must contain `gakuloader-plugin.json` conforming to `gakuloader-plugin/1`:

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

Key validation rules:
- `schema` must be `"gakuloader-plugin/1"`.
- `id` must match `^[a-z0-9][a-z0-9._-]{1,63}$`.
- `kind` must be `"plugin"`, `"system-plugin"`, `"loader"`, or `"component"` (`systemPlugin` must be `true` only when `kind === "system-plugin"`).
- For `"plugin"` and `"system-plugin"`, `install.layout` must be `"plugins-root"` and `install.entryDll` must be a pure `.dll` filename without path separators or traversal (`..`).
- All URLs must use `https://`.
- Optional multi-branch update channels (backwards-compatible):
  - `release.defaultChannel`: default channel ID matching `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$`.
  - `release.assetPattern` / `release.prereleaseAssetPattern`: single safe pattern string or non-empty array of pattern strings; falls back to heuristic asset selection when omitted or unmatched.
  - `release.channels[]`: explicit channel overrides with unique `id` and optional `branch`, `label`, `labels`, `tagPattern`, `includePrerelease`, `assetPattern`, `hidden`, and `archived`.

### 2. Enable GitHub Topic Auto-Discovery (Optional)

Add one or more of the following GitHub repository topics:
- `gakuloader-plugin` (recommended)
- `gakumas-plugin`
- `gakumas`

The scheduled crawler inspects these topics, validates root `gakuloader-plugin.json`, and indexes GitHub Releases matching `release.assetPattern`. Repositories without a Release yet remain discoverable with download disabled.

### 3. Submit a Pull Request to `curated.json`

1. Validate your repository's manifest locally (requires Node.js >= 20):
   ```bash
   node scripts/validate-registry.mjs --manifests path/to/your/gakuloader-plugin.json
   ```
2. Add your package entry to `curated.json` (sorted or appended cleanly with `verifiedAt`, `manifestUrl`, and `release` metadata).
3. Run full validation and tests before opening your PR:
   ```bash
   node scripts/validate-registry.mjs
   npm test
   ```

## Scripts

- `node scripts/validate-registry.mjs` — Validate `official.json`, `curated.json`, and `withdrawn.json`.
- `node scripts/validate-registry.mjs --manifests <path...>` — Validate standalone `gakuloader-plugin.json` files.
- `node scripts/validate-registry.mjs --dist-dir <dir>` — Validate `tagged.json` and `changes.json`.
- `node scripts/crawl-github-tags.mjs [--offline --fixtures <file>] --out-dir <dir>` — Generate `tagged.json` and `changes.json`.
- `npm test` — Run all registry, manifest, withdrawn, and offline crawler tests.
