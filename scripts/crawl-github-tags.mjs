#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import {
  isSafePureDllFilename,
  isSafeRelativePath,
  isValidHttpsUrl,
  isValidSemVer,
  isValidSemVerRange,
  validateBundleSnapshot,
  validateChangesSnapshot,
  validatePluginManifest,
  validateTaggedSnapshot,
} from './validate-registry.mjs';

export const DISCOVERY_TOPICS = ['gakumas', 'gakumas-plugin', 'gakuloader-plugin'];
export const MOD_DIRECTORY_REPO_URL = 'https://github.com/Gaku-Mod-Tools/Mod-Directory';
export const MOD_DIRECTORY_README_URL = 'https://raw.githubusercontent.com/Gaku-Mod-Tools/Mod-Directory/main/README.md';

const KNOWN_GAKULOADER_PLUGINS = new Set([
  'gakustage',
  'gakuactors',
  'gakultm',
  'gakusmm',
  'gakusrm',
  'gakufsr4',
  'gakumotion',
  'gkms-localify-dmm-re',
  'gakulocalifyrehost',
  'gakumas-vrify',
]);

const EXCLUDED_MOD_DIRECTORY_REPOS = new Set([
  'maagakumasu',
  'gkmasobjectmanager',
  'gkms-meta-dec',
  'gakumas_mod',
  'hiro-gakumas-hero',
  'gakumasassetexplorer',
  'gakumas_helper',
  'kotones-auto-assistant',
  'gakuloader-api',
  'gakuloader-registry',
]);

const NEGATIVE_GAKULOADER_RE = /(?:不依赖|does\s+not\s+depend\s+on|independent\s+of|without)\s*`?gakuloader`?/i;
const GITHUB_REPO_URL_RE = /^https:\/\/github\.com\/([^/\s#?]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i;
const GITEE_REPO_URL_RE = /^https:\/\/gitee\.com\/([^/\s#?]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_DISCOVERED_REPOS = 60;
const MAX_README_SUMMARY_LEN = 240;
const MAX_ICON_BYTES = 64 * 1024;
const ICON_FETCH_TIMEOUT_MS = 10_000;
export const MAX_RELEASE_ARCHIVE_BYTES = 30 * 1024 * 1024;
export const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_MANIFEST_BYTES = 256 * 1024;
const ARCHIVE_FETCH_TIMEOUT_MS = 60_000;
const ALLOWED_ICON_MIMES = new Set([
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/x-icon',
]);
const EXT_TO_ICON_MIME = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};
const DANGEROUS_SVG_RE = /<script|<foreignObject|\son[a-z]+\s*=|javascript\s*:/i;

const EPHEMERAL_BRANCH_PREFIXES = [
  'pr/',
  'wip/',
  'docs/',
  'doc/',
  'feature/',
  'feat/',
  'fix/',
  'hotfix/',
  'codex/',
  'review/',
  'backup/',
  'backup-',
  'temp/',
  'tmp/',
  'chore/',
  'test/',
];

const PRERELEASE_TAG_RE = /(?:^|[-_.+])(rc|beta|alpha|wip|test|pre|preview|nightly|canary)(?:[-_.0-9]|$)/i;
const WITHDRAWN_TITLE_RE = /\[[^\]]*(?:已撤回|withdrawn|yanked)[^\]]*\]/i;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const INTEGRATION_BRANCH_NAMES = new Set(['dev', 'develop', 'staging']);
const SEMVER_PARSE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const HEURISTIC_EXCLUDE_ZIP_RE = /(?:source|src|desktop|all-in-one)/i;
const SOURCE_ARCHIVE_URL_RE = /\/(?:archive\/refs|repository\/archive)\//i;
const EXCLUDED_DIRECT_DLL_NAMES = new Set(['openxr_loader.dll', 'webview2loader.dll']);
const MAX_SHA_LOOKUPS_PER_REPO = 5;
const MAX_COMPARE_LOOKUPS_PER_REPO = 8;
const MAX_RELEASES_PER_CHANNEL = 5;
const MAX_TOTAL_RELEASES = 20;

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function normalizeTagToSemVer(tagName) {
  if (typeof tagName !== 'string') return null;
  const trimmed = tagName.trim();
  const stripped = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed;
  return isValidSemVer(stripped) ? stripped : null;
}

function parseSemVer(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER_PARSE_RE.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareSemVerDesc(aStr, bStr) {
  const a = parseSemVer(aStr);
  const b = parseSemVer(bStr);
  if (!a || !b) return null;
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return -1;
  if (bPre.length === 0) return 1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return 1;
    if (i >= bPre.length) return -1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(bi) - Number(ai);
    if (aNum) return 1;
    if (bNum) return -1;
    return bi < ai ? -1 : 1;
  }
  return 0;
}

function matchesSimpleSemVerRange(version, range) {
  if (typeof range !== 'string' || range.trim() === '' || range.trim() === '*') return true;
  const v = parseSemVer(version);
  if (!v) return false;
  const orBranches = range.trim().split('||');
  for (const branch of orBranches) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let allOk = true;
    for (const tok of tokens) {
      if (tok === '*') continue;
      const m = /^(>=|<=|!=|>|<|=|~|\^)?(.+)$/.exec(tok);
      if (!m) {
        allOk = false;
        break;
      }
      const op = m[1] || '=';
      const target = m[2];
      const cmpDesc = compareSemVerDesc(version, target);
      if (cmpDesc === null) {
        allOk = false;
        break;
      }
      // cmpDesc < 0 means version > target
      const cmp = -cmpDesc;
      const t = parseSemVer(target);
      if (op === '=' && cmp !== 0) allOk = false;
      else if (op === '!=' && cmp === 0) allOk = false;
      else if (op === '>' && !(cmp > 0)) allOk = false;
      else if (op === '>=' && !(cmp >= 0)) allOk = false;
      else if (op === '<' && !(cmp < 0)) allOk = false;
      else if (op === '<=' && !(cmp <= 0)) allOk = false;
      else if (op === '~') {
        allOk = cmp >= 0 && v.major === t.major && v.minor === t.minor;
      } else if (op === '^') {
        if (cmp < 0) allOk = false;
        else if (t.major > 0) allOk = v.major === t.major;
        else if (t.minor > 0) allOk = v.major === 0 && v.minor === t.minor;
        else allOk = v.major === 0 && v.minor === 0 && v.patch === t.patch;
      }
      if (!allOk) break;
    }
    if (allOk) return true;
  }
  return false;
}

export function isEphemeralBranch(branchName) {
  if (typeof branchName !== 'string') return true;
  const trimmed = branchName.trim().toLowerCase();
  if (!trimmed) return true;
  return EPHEMERAL_BRANCH_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function isPrereleaseTagHeuristic(tagName) {
  if (typeof tagName !== 'string') return false;
  return PRERELEASE_TAG_RE.test(tagName.trim());
}

function getReleaseTitle(release) {
  if (!release) return '';
  if (typeof release.name === 'string') return release.name;
  if (typeof release.title === 'string') return release.title;
  return '';
}

function findMatchingWithdrawnEntry(release, withdrawnEntries = [], pluginId = null) {
  if (!release || !Array.isArray(withdrawnEntries) || withdrawnEntries.length === 0) return null;
  const semver = normalizeTagToSemVer(release.tag_name);
  for (const entry of withdrawnEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.id && pluginId && entry.id !== pluginId) continue;
    if (entry.id && !pluginId) continue;
    if (typeof entry.tag === 'string' && entry.tag === release.tag_name) return entry;
    if (entry.affectedVersions === undefined || entry.affectedVersions.trim() === '*') return entry;
    if (semver && matchesSimpleSemVerRange(semver, entry.affectedVersions)) return entry;
  }
  return null;
}

export function isWithdrawnRelease(release, withdrawnEntries = [], pluginId = null) {
  if (!release) return false;
  if (WITHDRAWN_TITLE_RE.test(getReleaseTitle(release))) return true;
  return findMatchingWithdrawnEntry(release, withdrawnEntries, pluginId) !== null;
}

function getWithdrawnReason(release, withdrawnEntries = [], pluginId = null) {
  const title = getReleaseTitle(release).trim();
  const entry = findMatchingWithdrawnEntry(release, withdrawnEntries, pluginId);
  if (entry?.reason) return entry.reason;
  if (WITHDRAWN_TITLE_RE.test(title)) return title;
  return undefined;
}

export function compareReleaseRecords(a, b) {
  const aSemver = parseSemVer(a?.version);
  const bSemver = parseSemVer(b?.version);
  if (aSemver && bSemver) {
    const semverCmp = compareSemVerDesc(a.version, b.version);
    if (semverCmp !== 0) return semverCmp;
  }

  const aTime = Date.parse(a?.publishedAt ?? '');
  const bTime = Date.parse(b?.publishedAt ?? '');
  const aValid = !Number.isNaN(aTime);
  const bValid = !Number.isNaN(bTime);
  if (aValid && bValid && aTime !== bTime) return bTime - aTime;
  if (aValid !== bValid) return bValid ? 1 : -1;

  const aTag = typeof a?.tag === 'string' ? a.tag : '';
  const bTag = typeof b?.tag === 'string' ? b.tag : '';
  if (aTag === bTag) return 0;
  return bTag < aTag ? -1 : 1;
}

export function parseSha256Sums(sumsText, targetAssetName) {
  if (typeof sumsText !== 'string' || !targetAssetName) return null;
  for (const line of sumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (!match) continue;
    const fileName = match[2].trim().replace(/^\.\//, '');
    if (fileName === targetAssetName || path.posix.basename(fileName) === targetAssetName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function parseChecksumText(sumsText, targetAssetName, checksumAssetName) {
  if (typeof sumsText !== 'string') return null;
  const parsed = parseSha256Sums(sumsText, targetAssetName);
  if (parsed) return parsed;
  if (typeof checksumAssetName === 'string' && checksumAssetName.toLowerCase().endsWith('.sha256')) {
    const trimmed = sumsText.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  }
  return null;
}

function extractDigestSha256(asset) {
  if (!asset || typeof asset.digest !== 'string') return null;
  const match = /^sha256:([0-9a-fA-F]{64})$/i.exec(asset.digest.trim());
  return match ? match[1].toLowerCase() : null;
}

function applyCompatibilityMetadata(record, compat) {
  if (!record || !compat || typeof compat !== 'object' || Array.isArray(compat)) return;
  if (typeof compat.minLoaderVersion === 'string' && isValidSemVerRange(compat.minLoaderVersion)) {
    record.minLoaderVersion = compat.minLoaderVersion;
  }
  if (Number.isInteger(compat.abiVersion) && compat.abiVersion >= 1) {
    record.abiVersion = compat.abiVersion;
  }
}

function inflateZipEntry(buf, entry, maxBytes) {
  if (entry.method !== 0 && entry.method !== 8) return null;
  if (entry.uncompressedSize > maxBytes) return null;
  if (entry.localOffset < 0 || entry.localOffset + 30 > buf.length) return null;
  if (buf.readUInt32LE(entry.localOffset) !== 0x04034b50) return null;

  const localNameLen = buf.readUInt16LE(entry.localOffset + 26);
  const localExtraLen = buf.readUInt16LE(entry.localOffset + 28);
  const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart < 0 || dataEnd > buf.length || entry.compressedSize < 0) return null;

  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (entry.compressedSize > maxBytes || entry.compressedSize !== entry.uncompressedSize) return null;
    return raw;
  }
  try {
    return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
  } catch {
    return null;
  }
}

export function extractZipEntriesForHashing(zipBuf, { entryDll = null, repoName = null, includeManifest = true } = {}) {
  const empty = { dll: null, manifest: null };
  if (!zipBuf) return empty;
  const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
  if (buf.length < 22) return empty;

  const minEocdOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return empty;

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const cdEntryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (
    diskNumber !== 0 ||
    cdDisk !== 0 ||
    cdEntryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > buf.length
  ) {
    return empty;
  }

  let manifestEntry = null;
  const dllEntries = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < cdEntryCount && pos + 46 <= cdEnd; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) break;

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos = nextPos;

    if ((flags & 1) !== 0) continue;
    const normName = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normName || normName.endsWith('/')) continue;

    const baseName = path.posix.basename(normName);
    const depth = normName.split('/').length - 1;
    const entry = { normName, baseName, depth, method, compressedSize, uncompressedSize, localOffset };

    if (includeManifest && normName.toLowerCase() === 'gakuloader-plugin.json' && !manifestEntry) {
      manifestEntry = entry;
    } else if (baseName.toLowerCase().endsWith('.dll')) {
      dllEntries.push(entry);
    }
  }

  let manifest = null;
  if (manifestEntry) {
    const manifestBuf = inflateZipEntry(buf, manifestEntry, MAX_ZIP_MANIFEST_BYTES);
    if (manifestBuf) {
      try {
        const parsed = JSON.parse(manifestBuf.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          manifest = parsed;
        }
      } catch {
        manifest = null;
      }
    }
  }

  const effectiveEntryDll =
    (typeof entryDll === 'string' && entryDll.trim() ? entryDll.trim() : null) ??
    (typeof manifest?.install?.entryDll === 'string' && manifest.install.entryDll.trim()
      ? manifest.install.entryDll.trim()
      : null);

  let selectedDll = null;
  const byDepthAndName = (a, b) => (a.depth !== b.depth ? a.depth - b.depth : a.normName.localeCompare(b.normName, 'en'));

  if (effectiveEntryDll) {
    const targetLower = path.posix.basename(effectiveEntryDll).toLowerCase();
    const matches = dllEntries.filter((e) => e.baseName.toLowerCase() === targetLower).sort(byDepthAndName);
    selectedDll = matches[0] ?? null;
  } else {
    const candidates = dllEntries
      .filter((e) => !EXCLUDED_DIRECT_DLL_NAMES.has(e.baseName.toLowerCase()))
      .sort(byDepthAndName);
    if (candidates.length === 1) {
      selectedDll = candidates[0];
    } else if (candidates.length > 1 && typeof repoName === 'string' && repoName.trim()) {
      const targetStem = repoName.trim().toLowerCase();
      selectedDll = candidates.find((e) => e.baseName.slice(0, -4).toLowerCase() === targetStem) ?? null;
    }
  }

  let dll = null;
  if (selectedDll && isSafePureDllFilename(selectedDll.baseName)) {
    const dllBuf = inflateZipEntry(buf, selectedDll, MAX_ZIP_ENTRY_BYTES);
    if (dllBuf) {
      dll = {
        name: selectedDll.baseName,
        path: selectedDll.normName,
        sha256: crypto.createHash('sha256').update(dllBuf).digest('hex'),
        sizeBytes: dllBuf.length,
      };
    }
  }

  return { dll, manifest };
}

function normalizePatternList(raw) {
  if (typeof raw === 'string' && raw.trim().length > 0) return [raw.trim()];
  if (Array.isArray(raw)) return raw.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim());
  return [];
}

function isSourceArchiveAsset(asset) {
  if (!asset || typeof asset.browser_download_url !== 'string') return true;
  return SOURCE_ARCHIVE_URL_RE.test(asset.browser_download_url);
}

export function selectReleaseAsset(release, manifest, channelConfig = null) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const usableAssets = assets.filter(
    (a) => a && typeof a.name === 'string' && a.name.trim().length > 0 && !isSourceArchiveAsset(a)
  );
  if (usableAssets.length === 0) return null;

  const effectivePrerelease = Boolean(release?.prerelease) || isPrereleaseTagHeuristic(release?.tag_name);
  const rawPatternSource =
    channelConfig?.assetPattern !== undefined
      ? channelConfig.assetPattern
      : effectivePrerelease
        ? (manifest?.release?.prereleaseAssetPattern ?? manifest?.release?.assetPattern)
        : manifest?.release?.assetPattern;
  const patterns = normalizePatternList(rawPatternSource);

  let matchedAsset = null;
  let heuristicAsset = false;

  for (const patternStr of patterns) {
    const pattern = globToRegExp(patternStr);
    const matchingAssets = usableAssets.filter((a) => pattern.test(a.name));
    if (matchingAssets.length === 0) continue;
    const prefersStandalone = !/all-in-one/i.test(patternStr);
    matchedAsset =
      (prefersStandalone ? matchingAssets.find((a) => !/all-in-one/i.test(a.name)) : null) ??
      matchingAssets[0];
    heuristicAsset = false;
    break;
  }

  if (!matchedAsset) {
    const zipCandidates = usableAssets.filter(
      (a) => a.name.toLowerCase().endsWith('.zip') && !HEURISTIC_EXCLUDE_ZIP_RE.test(a.name)
    );
    if (zipCandidates.length > 0) {
      matchedAsset =
        zipCandidates.find((a) => /plugin/i.test(a.name)) ??
        zipCandidates.find((a) => /minimal/i.test(a.name)) ??
        zipCandidates.find((a) => /(?:win-x64|win64|windows)/i.test(a.name)) ??
        (zipCandidates.length === 1 ? zipCandidates[0] : null);
    }

    if (!matchedAsset) {
      const dllCandidates = usableAssets.filter((a) => {
        const lower = a.name.toLowerCase();
        if (!lower.endsWith('.dll')) return false;
        if (EXCLUDED_DIRECT_DLL_NAMES.has(lower)) return false;
        if (/cleanlegacy/i.test(a.name)) return false;
        return true;
      });
      if (dllCandidates.length > 0) {
        const entryDll = manifest?.install?.entryDll?.toLowerCase();
        matchedAsset =
          (entryDll ? dllCandidates.find((a) => a.name.toLowerCase() === entryDll) : null) ??
          (dllCandidates.length === 1 ? dllCandidates[0] : dllCandidates[0]);
      }
    }

    if (matchedAsset) {
      heuristicAsset = true;
    }
  }

  if (!matchedAsset) return null;

  const checksumName = manifest?.release?.checksumAsset ?? 'SHA256SUMS.txt';
  const checksumAsset =
    assets.find((a) => a && a.name === checksumName && !isSourceArchiveAsset(a)) ??
    assets.find((a) => a && a.name === `${matchedAsset.name}.sha256` && !isSourceArchiveAsset(a)) ??
    null;

  return {
    asset: matchedAsset,
    assetKind: matchedAsset.name.toLowerCase().endsWith('.dll') ? 'dll' : 'zip',
    heuristicAsset,
    checksumAsset,
  };
}

function normalizeBranchNames(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const name = typeof item === 'string' ? item.trim() : (typeof item?.name === 'string' ? item.name.trim() : '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function getCommitBranchList(commitBranches, sha) {
  if (!commitBranches || !sha) return [];
  const raw = commitBranches[sha] ?? commitBranches[sha.toLowerCase()];
  return normalizeBranchNames(raw);
}

function matchesExplicitRule(rule, release, resolvedCommitBranches) {
  const hasTag = typeof rule?.tagPattern === 'string' && rule.tagPattern.length > 0;
  const hasBranch = typeof rule?.branch === 'string' && rule.branch.length > 0;
  if (!hasTag && !hasBranch) return false;
  const tagOk = hasTag ? globToRegExp(rule.tagPattern).test(release.tag_name) : true;
  if (!tagOk) return false;
  if (!hasBranch) return true;
  const target = typeof release.target_commitish === 'string' ? release.target_commitish.trim() : '';
  return target === rule.branch || resolvedCommitBranches.includes(rule.branch);
}

export function classifyReleasesIntoChannels({
  releases = [],
  manifest,
  defaultBranch = 'main',
  branches = [],
  commitBranches = {},
  withdrawnEntries = [],
}) {
  const explicitRules = Array.isArray(manifest?.release?.channels) ? manifest.release.channels : [];
  const nonEphemeralBranches = normalizeBranchNames(branches).filter((b) => !isEphemeralBranch(b));
  const branchSet = new Set(nonEphemeralBranches);
  const explicitById = new Map();
  for (const rule of explicitRules) {
    if (rule?.id) explicitById.set(rule.id, rule);
  }

  const defaultChannel = manifest?.release?.defaultChannel || defaultBranch || 'main';
  const channelBuckets = new Map();

  const ensureBucket = (id, source, branchName = null) => {
    let bucket = channelBuckets.get(id);
    if (!bucket) {
      const explicitCfg = explicitById.get(id) ?? null;
      bucket = {
        id,
        branch: explicitCfg?.branch ?? branchName ?? (branchSet.has(id) ? id : null),
        source: explicitCfg ? 'explicit' : source,
        config: explicitCfg,
        records: [],
      };
      channelBuckets.set(id, bucket);
    } else if (bucket.source === 'fallback' && source !== 'fallback') {
      bucket.source = source;
      if (!bucket.branch && branchName) bucket.branch = branchName;
    }
    return bucket;
  };

  for (const rule of explicitRules) {
    if (rule?.id) {
      ensureBucket(rule.id, 'explicit', rule.branch ?? null);
    }
  }

  for (const rel of releases) {
    if (!rel || rel.draft || typeof rel.tag_name !== 'string' || rel.tag_name.trim().length === 0) continue;

    const target = typeof rel.target_commitish === 'string' ? rel.target_commitish.trim() : '';
    const isSha = COMMIT_SHA_RE.test(target);
    const resolvedCommitBranches = isSha
      ? getCommitBranchList(commitBranches, target).filter((b) => !isEphemeralBranch(b))
      : [];

    let channelId = null;
    let source = null;
    let branchName = null;
    let channelConfig = null;

    // 1. Explicit release.channels[] rule matching tagPattern or branch wins.
    const matchedRule = explicitRules.find((rule) => matchesExplicitRule(rule, rel, resolvedCommitBranches));
    if (matchedRule) {
      channelId = matchedRule.id;
      source = 'explicit';
      branchName = matchedRule.branch ?? (resolvedCommitBranches[0] || (!isSha && branchSet.has(target) ? target : null));
      channelConfig = matchedRule;
    } else if (target && !isSha) {
      // 2. target_commitish matches an existing non-ephemeral branch.
      if (branchSet.has(target) || (branchSet.size === 0 && target === defaultBranch && !isEphemeralBranch(target))) {
        channelId = target;
        source = 'branch';
        branchName = target;
      } else {
        // 4. Ephemeral or deleted branch name: omit from auto channels.
        continue;
      }
    } else if (isSha) {
      // 3. 40-char hex SHA: use resolved non-ephemeral branch if available, else fall back.
      const branchHit =
        resolvedCommitBranches.find((b) => branchSet.has(b)) ??
        resolvedCommitBranches[0] ??
        null;
      if (branchHit) {
        channelId = branchHit;
        source = 'branch';
        branchName = branchHit;
      } else {
        channelId = defaultChannel;
        source = branchSet.has(defaultChannel) ? 'branch' : 'fallback';
        branchName = branchSet.has(defaultChannel) ? defaultChannel : defaultBranch;
      }
    } else {
      channelId = defaultChannel;
      source = branchSet.has(defaultChannel) ? 'branch' : 'fallback';
      branchName = branchSet.has(defaultChannel) ? defaultChannel : defaultBranch;
    }

    const effectivePrerelease = Boolean(rel.prerelease) || isPrereleaseTagHeuristic(rel.tag_name);
    const withdrawn = isWithdrawnRelease(rel, withdrawnEntries, manifest?.id);
    const withdrawnReason = withdrawn ? getWithdrawnReason(rel, withdrawnEntries, manifest?.id) : undefined;
    const selected = withdrawn ? null : selectReleaseAsset(rel, manifest, channelConfig);

    if (!selected && !withdrawn) continue;

    const releaseTitle = getReleaseTitle(rel).trim();
    const version = normalizeTagToSemVer(rel.tag_name) ?? rel.tag_name.trim();
    const sha256 = selected ? extractDigestSha256(selected.asset) : null;

    const record = {
      tag: rel.tag_name,
      version,
      prerelease: Boolean(rel.prerelease),
      effectivePrerelease,
      publishedAt: rel.published_at || rel.created_at,
      channel: channelId,
      ...(target ? { targetCommitish: target } : {}),
      ...(releaseTitle ? { releaseTitle } : {}),
      ...(withdrawn ? { withdrawn: true, ...(withdrawnReason ? { withdrawnReason } : {}) } : {}),
      ...(selected ? {
        assetName: selected.asset.name,
        downloadUrl: selected.asset.browser_download_url,
        sizeBytes: Number.isInteger(selected.asset.size) ? selected.asset.size : 0,
        assetKind: selected.assetKind,
        heuristicAsset: selected.heuristicAsset,
        ...(sha256 ? { sha256 } : {}),
        ...(selected.checksumAsset?.browser_download_url ? { checksumAssetUrl: selected.checksumAsset.browser_download_url } : {}),
      } : {}),
    };
    applyCompatibilityMetadata(record, manifest?.compatibility);

    const bucket = ensureBucket(channelId, source, branchName);
    bucket.records.push(record);
    // Attach checksum asset name internally? Keep public object clean; infer sidecar via URL when fetching.
  }

  const orderedBuckets = [...channelBuckets.values()].sort((a, b) => {
    const aDef = a.id === defaultChannel ? 0 : 1;
    const bDef = b.id === defaultChannel ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    const order = { explicit: 0, branch: 1, fallback: 2 };
    if (order[a.source] !== order[b.source]) return order[a.source] - order[b.source];
    if (a.source === 'explicit') return 0;
    return a.id.localeCompare(b.id, 'en');
  });

  const channels = [];
  const allKeptReleases = [];

  for (const bucket of orderedBuckets) {
    const sortedRecords = [...bucket.records].sort(compareReleaseRecords);
    if (bucket.source !== 'explicit' && sortedRecords.length === 0) continue;
    const usable = sortedRecords.filter((r) => !r.withdrawn && Boolean(r.downloadUrl));
    const withdrawnRecs = sortedRecords.filter((r) => r.withdrawn);

    const latestStable = usable.find((r) => !r.effectivePrerelease) ?? null;
    const latestPrerelease = usable.find((r) => r.effectivePrerelease) ?? null;

    const keptUsable = usable.slice(0, MAX_RELEASES_PER_CHANNEL);
    allKeptReleases.push(...keptUsable, ...withdrawnRecs);

    const isDefault = bucket.id === defaultChannel;
    const defaultIncludePrerelease =
      typeof bucket.config?.includePrerelease === 'boolean'
        ? bucket.config.includePrerelease
        : !isDefault;

    const summary = {
      id: bucket.id,
      branch: bucket.branch,
      source: bucket.source,
      ...(bucket.config?.label ? { label: bucket.config.label } : {}),
      ...(bucket.config?.labels ? { labels: bucket.config.labels } : {}),
      defaultIncludePrerelease,
      ...(typeof bucket.config?.hidden === 'boolean' ? { hidden: bucket.config.hidden } : {}),
      ...(typeof bucket.config?.archived === 'boolean' ? { archived: bucket.config.archived } : {}),
      latestStable,
      latestPrerelease,
    };
    channels.push(summary);
  }

  const finalReleases = allKeptReleases.sort(compareReleaseRecords).slice(0, MAX_TOTAL_RELEASES);

  const defaultSummary = channels.find((c) => c.id === defaultChannel) ?? null;
  const latestRelease = defaultSummary?.latestStable ?? null;
  let latestPrerelease = defaultSummary?.latestPrerelease ?? null;
  if (!latestPrerelease) {
    const fallbackPrereleases = channels
      .filter((c) => c.id !== defaultChannel && c.latestPrerelease)
      .map((c) => c.latestPrerelease)
      .sort(compareReleaseRecords);
    latestPrerelease = fallbackPrereleases[0] ?? null;
  }

  return {
    branches: nonEphemeralBranches,
    defaultChannel,
    channels,
    releases: finalReleases,
    latestRelease,
    latestPrerelease,
  };
}

async function enrichReleaseChecksum(record, fetchText, checksumCache) {
  if (!record || record.sha256 || !record.checksumAssetUrl || !fetchText) return;
  const url = record.checksumAssetUrl;
  let sumsText;
  if (checksumCache.has(url)) {
    sumsText = checksumCache.get(url);
  } else {
    try {
      sumsText = await fetchText(url);
    } catch {
      sumsText = null;
    }
    checksumCache.set(url, sumsText);
  }
  if (!sumsText) return;
  const checksumName = (() => {
    try {
      return path.posix.basename(new URL(url).pathname);
    } catch {
      return '';
    }
  })();
  const sha256 = parseChecksumText(sumsText, record.assetName, checksumName);
  if (sha256) {
    record.sha256 = sha256;
  }
}

async function enrichReleaseArchive(record, { provider, manifest, repo, archiveCache }) {
  if (!record || record.withdrawn || !record.downloadUrl) return;
  if (typeof provider.fetchArchive !== 'function') return;
  if (Number.isInteger(record.sizeBytes) && record.sizeBytes > MAX_RELEASE_ARCHIVE_BYTES) return;
  const url = record.downloadUrl;
  let extracted;
  if (archiveCache.has(url)) {
    extracted = archiveCache.get(url);
  } else {
    let buf = null;
    try {
      buf = await provider.fetchArchive(url, MAX_RELEASE_ARCHIVE_BYTES);
    } catch {
      buf = null;
    }
    if (!buf || buf.length === 0 || buf.length > MAX_RELEASE_ARCHIVE_BYTES) {
      extracted = null;
    } else if (record.assetKind === 'dll') {
      const dllName = path.posix.basename(record.assetName || '');
      extracted = {
        dll: isSafePureDllFilename(dllName)
          ? {
            name: dllName,
            sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          }
          : null,
        manifest: null,
      };
    } else if (record.assetKind === 'zip') {
      const repoName = typeof repo?.full_name === 'string' ? repo.full_name.split('/')[1] : null;
      extracted = extractZipEntriesForHashing(buf, {
        entryDll: manifest?.install?.entryDll ?? null,
        repoName,
        includeManifest: true,
      });
    } else {
      extracted = null;
    }
    archiveCache.set(url, extracted);
  }
  if (!extracted) return;
  if (extracted.dll) {
    record.entryDllSha256 = extracted.dll.sha256;
    record.entryDllName = extracted.dll.name;
  }
  const historicalCompat = extracted.manifest?.compatibility;
  if (historicalCompat && typeof historicalCompat === 'object' && !Array.isArray(historicalCompat)) {
    delete record.minLoaderVersion;
    delete record.abiVersion;
    applyCompatibilityMetadata(record, historicalCompat);
  }
}

export function computeChangesSnapshot(previousTagged, currentTagged) {
  const prevEntries = new Map();
  for (const repo of previousTagged?.repositories ?? []) {
    if (repo?.fullName && repo?.manifest?.id) {
      prevEntries.set(repo.fullName.toLowerCase(), repo);
    }
  }

  const currEntries = new Map();
  for (const repo of currentTagged?.repositories ?? []) {
    if (repo?.fullName && repo?.manifest?.id) {
      currEntries.set(repo.fullName.toLowerCase(), repo);
    }
  }

  const added = [];
  const updated = [];
  const removed = [];

  for (const [key, curr] of currEntries.entries()) {
    const prev = prevEntries.get(key);
    const currVersion = curr.latestRelease?.version ?? null;
    if (!prev) {
      added.push({
        id: curr.manifest.id,
        fullName: curr.fullName,
        ...(currVersion ? { version: currVersion } : {}),
      });
      continue;
    }
    const prevVersion = prev.latestRelease?.version ?? null;
    const prevTag = prev.latestRelease?.tag ?? null;
    const currTag = curr.latestRelease?.tag ?? null;
    if (prevVersion !== currVersion || prevTag !== currTag || prev.manifestSha256 !== curr.manifestSha256) {
      updated.push({
        id: curr.manifest.id,
        fullName: curr.fullName,
        previousVersion: prevVersion,
        currentVersion: currVersion,
        ...(currTag ? { releaseTag: currTag } : {}),
      });
    }
  }

  for (const [key, prev] of prevEntries.entries()) {
    if (!currEntries.has(key)) {
      const prevVersion = prev.latestRelease?.version ?? null;
      removed.push({
        id: prev.manifest.id,
        fullName: prev.fullName,
        ...(prevVersion ? { previousVersion: prevVersion } : {}),
      });
    }
  }

  const byRepo = (a, b) => a.fullName.localeCompare(b.fullName, 'en');
  added.sort(byRepo);
  updated.sort(byRepo);
  removed.sort(byRepo);

  return {
    schema: 'gakuloader-changes/1',
    generatedAt: currentTagged.generatedAt,
    previousGeneratedAt: previousTagged?.generatedAt ?? null,
    added,
    updated,
    removed,
  };
}

export function orderCandidateBranchesForCommit(nonEphemeralBranches, defaultBranch, tagName) {
  const candidates = normalizeBranchNames(nonEphemeralBranches).filter((b) => b !== defaultBranch);
  const lowerTag = typeof tagName === 'string' ? tagName.trim().toLowerCase() : '';

  const tier = (branch) => {
    const lowerBranch = branch.toLowerCase();
    if (
      lowerTag &&
      lowerTag.startsWith(lowerBranch) &&
      ['-', '/', '.'].includes(lowerTag[lowerBranch.length])
    ) {
      return 0;
    }
    if (INTEGRATION_BRANCH_NAMES.has(lowerBranch)) {
      return 2;
    }
    return 1;
  };

  return [...candidates].sort((a, b) => {
    const ta = tier(a);
    const tb = tier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0 && a.length !== b.length) return b.length - a.length;
    return a.localeCompare(b, 'en');
  });
}

async function fetchBranchContainingCommitWithBudget(compareCommit, repo, sha, candidateBranches, tagName, budget) {
  const ordered = orderCandidateBranchesForCommit(candidateBranches, null, tagName);
  for (const branch of ordered) {
    if (budget && budget.remaining <= 0) break;
    if (budget) budget.remaining -= 1;
    let data = null;
    try {
      data = await compareCommit(repo, branch, sha);
    } catch {
      data = null;
    }
    if (data?.status === 'behind' || data?.status === 'identical') {
      return branch;
    }
  }
  return null;
}

export function extractGitHubFullName(url) {
  if (typeof url !== 'string') return null;
  const match = GITHUB_REPO_URL_RE.exec(url.trim());
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}

function extractRepoFullName(url) {
  const gh = extractGitHubFullName(url);
  if (gh) return gh;
  if (typeof url !== 'string') return null;
  const giteeMatch = GITEE_REPO_URL_RE.exec(url.trim());
  if (giteeMatch) return `${giteeMatch[1]}/${giteeMatch[2]}`;
  return null;
}

export function resolveIconRawUrl(iconPathOrUrl, repoFullName, defaultBranch = 'main', repoUrlHint = '') {
  if (typeof iconPathOrUrl !== 'string') return null;
  const trimmed = iconPathOrUrl.trim();
  if (!trimmed) return null;
  if (/^https:\/\//i.test(trimmed)) {
    return isValidHttpsUrl(trimmed) ? trimmed : null;
  }
  if (!repoFullName || !isSafeRelativePath(trimmed)) return null;
  const effBranch = typeof defaultBranch === 'string' && defaultBranch.trim() ? defaultBranch.trim() : 'main';
  let host = '';
  try {
    host = repoUrlHint ? new URL(repoUrlHint).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  if (host === 'gitee.com') {
    return `https://gitee.com/${repoFullName}/raw/${effBranch}/${trimmed}`;
  }
  return `https://raw.githubusercontent.com/${repoFullName}/${effBranch}/${trimmed}`;
}

export function encodeSafeIconDataUrl(url, buf, contentType) {
  if (!isValidHttpsUrl(url) || !buf) return null;
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (buffer.length === 0 || buffer.length > MAX_ICON_BYTES) return null;

  const rawMime = typeof contentType === 'string'
    ? contentType.split(';')[0].trim().toLowerCase()
    : '';
  let extMime = '';
  try {
    const ext = path.posix.extname(new URL(url).pathname).toLowerCase();
    extMime = EXT_TO_ICON_MIME[ext] ?? '';
  } catch {
    return null;
  }

  let mime = '';
  if (ALLOWED_ICON_MIMES.has(rawMime)) {
    mime = rawMime;
  } else if (!rawMime || rawMime === 'application/octet-stream' || rawMime === 'text/plain') {
    mime = extMime;
  } else {
    return null;
  }

  if (!ALLOWED_ICON_MIMES.has(mime)) return null;

  if (mime === 'image/svg+xml') {
    const text = buffer.toString('utf8');
    if (DANGEROUS_SVG_RE.test(text)) return null;
  }

  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function stripInlineMarkdown(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractReadmeSummary(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return null;
  const lines = markdown.split(/\r?\n/);
  let inCodeFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !line) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^\|/.test(line)) continue;
    if (/^>/.test(line)) continue;
    if (/^<(?:\s*\/?\s*(?:div|p|img|a|br|picture|source|h[1-6]|center|table|details|summary|!--))/i.test(line)) continue;
    if (/^(?:\[!\[|!\[)/.test(line)) continue;
    // Skip language switcher rows like "**简体中文** | [English](README.en.md)"
    if (line.includes('|') && /\[[^\]]+\]\([^)]*README[^)]*\)/i.test(line)) continue;

    const cleaned = stripInlineMarkdown(line);
    if (!cleaned || cleaned.length < 4) continue;
    if (cleaned.length <= MAX_README_SUMMARY_LEN) return cleaned;
    return `${cleaned.slice(0, MAX_README_SUMMARY_LEN - 1).trimEnd()}…`;
  }
  return null;
}

export function parseModDirectoryReadme(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const results = [];
  const seen = new Set();
  let currentSection = '';
  const linkRe = /\[([^\]]+)\]\((https:\/\/github\.com\/[^)\s]+)\)/gi;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const h3Match = /^###\s+(.+)$/.exec(line);
    if (h3Match) {
      currentSection = stripInlineMarkdown(h3Match[1]);
      continue;
    }
    if (/^##\s+/.test(line)) {
      currentSection = '';
      continue;
    }
    if (!line.startsWith('|') || !line.includes('github.com/')) continue;

    const cells = line
      .split('|')
      .map((c) => c.trim())
      .filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
    if (cells.length < 2) continue;
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;

    const updatedRaw = cells.length >= 4 ? cells[cells.length - 1] : '';
    if (updatedRaw.includes('已失效')) continue;
    const updatedDate = /^\d{4}-\d{2}-\d{2}$/.test(updatedRaw) ? updatedRaw : undefined;

    const projectCell = cells[0];
    const descriptionCell = stripInlineMarkdown(cells[1] ?? '');

    const links = [];
    linkRe.lastIndex = 0;
    let m;
    while ((m = linkRe.exec(projectCell)) !== null) {
      const fullName = extractGitHubFullName(m[2]);
      if (!fullName) continue;
      links.push({
        label: stripInlineMarkdown(m[1]),
        fullName,
        repositoryUrl: `https://github.com/${fullName}`,
        owner: fullName.split('/')[0],
        repoName: fullName.split('/')[1],
      });
    }
    if (links.length === 0) continue;

    const mentionsGakuLoader = /gakuloader/i.test(line);
    const hasNegativeHint = NEGATIVE_GAKULOADER_RE.test(line);
    const hasGakuLoaderHint = mentionsGakuLoader && !hasNegativeHint;
    const primary = links[0];

    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      const repoLower = link.repoName.toLowerCase();
      if (EXCLUDED_MOD_DIRECTORY_REPOS.has(repoLower)) continue;
      const isKnownPlugin = KNOWN_GAKULOADER_PLUGINS.has(repoLower);
      if (!hasGakuLoaderHint && !isKnownPlugin) continue;

      const key = link.fullName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const isForkLink = i > 0;
      const relationHint = isForkLink
        ? 'fork'
        : links.length > 1
          ? 'upstream'
          : (hasGakuLoaderHint ? 'plugin' : 'related');

      const displayName = isForkLink
        ? `${primary.label} (${link.label})`
        : link.label;

      const modDirectory = {
        name: displayName || link.repoName,
        ...(descriptionCell ? { description: descriptionCell } : {}),
        ...(currentSection ? { section: currentSection } : {}),
        relationHint,
        ...(updatedDate ? { updatedDate } : {}),
        hasGakuLoaderHint,
      };

      const entry = {
        fullName: link.fullName,
        repositoryUrl: link.repositoryUrl,
        ...(isForkLink ? {
          upstream: {
            repository: primary.repositoryUrl,
            relationship: 'fork',
            authors: [primary.owner],
          },
        } : {}),
        modDirectory,
      };
      results.push(entry);
    }
  }

  return results;
}

function stripReleaseRecordForBundle(record) {
  if (!record || typeof record !== 'object') return record;
  if (!('releaseNotes' in record) && !('body' in record)) return record;
  const copy = { ...record };
  delete copy.releaseNotes;
  delete copy.body;
  return copy;
}

function stripChannelForBundle(ch) {
  if (!ch || typeof ch !== 'object') return ch;
  return {
    ...ch,
    latestStable: stripReleaseRecordForBundle(ch.latestStable),
    latestPrerelease: stripReleaseRecordForBundle(ch.latestPrerelease),
  };
}

function makeEmptyFeeds(generatedAt) {
  return {
    official: { schema: 'gakuloader-registry/1', feed: 'official', updatedAt: generatedAt, packages: [] },
    curated: { schema: 'gakuloader-registry/1', feed: 'curated', updatedAt: generatedAt, packages: [] },
    withdrawn: { schema: 'gakuloader-registry/1', feed: 'withdrawn', updatedAt: generatedAt, entries: [] },
    compatibility: { schema: 'gakuloader-compatibility/1', updatedAt: generatedAt, entries: [] },
  };
}

function lookupCaseInsensitive(mapObj, key) {
  if (!mapObj || typeof mapObj !== 'object' || !key) return undefined;
  if (Object.prototype.hasOwnProperty.call(mapObj, key)) return mapObj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(mapObj)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function createOfflineProvider(fixtureData) {
  const compareCommit = async (repo, branch, sha) => {
    const map = lookupCaseInsensitive(fixtureData.commitCompare, repo.full_name);
    if (!map) return null;
    return map[`${branch}...${sha}`] ?? map[`${branch}...${sha.toLowerCase()}`] ?? null;
  };

  return {
    generatedAt: fixtureData.generatedAt ?? new Date().toISOString(),
    async searchByTopic(topic) {
      return fixtureData.reposByTopic?.[topic] ?? [];
    },
    async fetchManifestRaw(repo) {
      const entry = lookupCaseInsensitive(fixtureData.manifests, repo.full_name);
      if (entry === undefined || entry === null) return null;
      return typeof entry === 'string' ? entry : JSON.stringify(entry);
    },
    async fetchReleases(repo) {
      return lookupCaseInsensitive(fixtureData.releases, repo.full_name) ?? [];
    },
    async fetchBranches(repo) {
      return lookupCaseInsensitive(fixtureData.branches, repo.full_name) ?? [];
    },
    async fetchBranchForCommit(repo, sha) {
      const map = lookupCaseInsensitive(fixtureData.commitBranches, repo.full_name);
      if (!map) return null;
      return map[sha] ?? map[sha.toLowerCase()] ?? null;
    },
    async fetchBranchContainingCommit(repo, sha, candidateBranches, tagName, budget) {
      return fetchBranchContainingCommitWithBudget(compareCommit, repo, sha, candidateBranches, tagName, budget);
    },
    async fetchText(url) {
      return fixtureData.textAssets?.[url] ?? null;
    },
    async fetchBinary(url) {
      const raw = fixtureData.binaryAssets?.[url];
      if (raw === undefined || raw === null) return null;
      if (Buffer.isBuffer(raw)) return raw;
      if (raw instanceof Uint8Array) return Buffer.from(raw);
      if (typeof raw === 'string') {
        if (raw.trimStart().startsWith('<')) return Buffer.from(raw, 'utf8');
        return Buffer.from(raw, 'base64');
      }
      return null;
    },
    async fetchArchive(url, maxBytes = MAX_RELEASE_ARCHIVE_BYTES) {
      const raw = fixtureData.binaryAssets?.[url];
      if (raw === undefined || raw === null) return null;
      const buf = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof Uint8Array
          ? Buffer.from(raw)
          : typeof raw === 'string'
            ? Buffer.from(raw, 'base64')
            : null;
      if (!buf || buf.length > maxBytes) return null;
      return buf;
    },
    async fetchOwnerProfile(login) {
      return fixtureData.owners?.[login] ?? null;
    },
    async fetchModDirectoryReadme() {
      return fixtureData.modDirectoryReadme ?? null;
    },
    async fetchRepoMeta(fullName) {
      return lookupCaseInsensitive(fixtureData.repoMeta, fullName) ?? null;
    },
    async fetchReadmeRaw(repo) {
      return lookupCaseInsensitive(fixtureData.readmes, repo.full_name) ?? null;
    },
  };
}

function createGitHubProvider(token) {
  const apiHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'GakuLoader-Registry-Crawler/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    apiHeaders.Authorization = `Bearer ${token}`;
  }

  async function fetchJson(url, extraHeaders = {}) {
    const res = await fetch(url, { headers: { ...apiHeaders, ...extraHeaders } });
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 200)}`);
    }
    return res.json();
  }

  const compareCommit = async (repo, branch, sha) => {
    const url = `https://api.github.com/repos/${repo.full_name}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(sha)}`;
    return fetchJson(url);
  };

  return {
    generatedAt: new Date().toISOString(),
    async searchByTopic(topic) {
      const items = [];
      for (let page = 1; page <= 5; page++) {
        const q = encodeURIComponent(`topic:${topic} archived:false`);
        const url = `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=100&page=${page}`;
        const data = await fetchJson(url);
        const batch = Array.isArray(data?.items) ? data.items : [];
        items.push(...batch);
        if (batch.length < 100) break;
      }
      return items;
    },
    async fetchManifestRaw(repo) {
      const apiUrl = `https://api.github.com/repos/${repo.full_name}/contents/gakuloader-plugin.json?ref=${encodeURIComponent(repo.default_branch)}`;
      const res = await fetch(apiUrl, {
        headers: {
          ...apiHeaders,
          Accept: 'application/vnd.github.raw+json',
        },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`GitHub contents ${res.status} for ${repo.full_name}`);
      }
      return res.text();
    },
    async fetchReleases(repo) {
      const url = `https://api.github.com/repos/${repo.full_name}/releases?per_page=30`;
      const data = await fetchJson(url);
      return Array.isArray(data) ? data : [];
    },
    async fetchBranches(repo) {
      const url = `https://api.github.com/repos/${repo.full_name}/branches?per_page=100`;
      const data = await fetchJson(url);
      return Array.isArray(data) ? data.map((b) => b?.name).filter(Boolean) : [];
    },
    async fetchBranchForCommit(repo, sha) {
      if (!sha) return null;
      const url = `https://api.github.com/repos/${repo.full_name}/commits/${encodeURIComponent(sha)}/branches-where-head`;
      const data = await fetchJson(url);
      return Array.isArray(data) ? data.map((b) => b?.name).filter(Boolean) : [];
    },
    async fetchBranchContainingCommit(repo, sha, candidateBranches, tagName, budget) {
      return fetchBranchContainingCommitWithBudget(compareCommit, repo, sha, candidateBranches, tagName, budget);
    },
    async fetchText(url) {
      const parsed = new URL(url);
      const headers = parsed.hostname === 'api.github.com' ? apiHeaders : { 'User-Agent': 'GakuLoader-Registry-Crawler/1.0' };
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      return res.text();
    },
    async fetchBinary(url) {
      if (!isValidHttpsUrl(url)) return null;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'GakuLoader-Registry-Crawler/1.0' },
          signal: AbortSignal.timeout(ICON_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (ct && !ALLOWED_ICON_MIMES.has(ct) && ct !== 'application/octet-stream' && ct !== 'text/plain') {
          return null;
        }
        const contentLength = Number(res.headers.get('content-length') || '');
        if (Number.isFinite(contentLength) && contentLength > MAX_ICON_BYTES) {
          return null;
        }
        return Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
    },
    async fetchArchive(url, maxBytes = MAX_RELEASE_ARCHIVE_BYTES) {
      if (!isValidHttpsUrl(url)) return null;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'GakuLoader-Registry-Crawler/1.0' },
          signal: AbortSignal.timeout(ARCHIVE_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const contentLength = Number(res.headers.get('content-length') || '');
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          return null;
        }
        if (!res.body) {
          const buf = Buffer.from(await res.arrayBuffer());
          return buf.length <= maxBytes ? buf : null;
        }
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => {});
              return null;
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        return Buffer.concat(chunks, total);
      } catch {
        return null;
      }
    },
    async fetchOwnerProfile(login) {
      if (!login) return null;
      const data = await fetchJson(`https://api.github.com/users/${encodeURIComponent(login)}`);
      if (!data) return null;
      return {
        login: data.login || login,
        ...(data.name ? { displayName: data.name } : {}),
        ...(data.avatar_url ? { avatarUrl: data.avatar_url } : {}),
        ...(data.html_url ? { profileUrl: data.html_url } : {}),
      };
    },
    async fetchModDirectoryReadme() {
      const res = await fetch(MOD_DIRECTORY_README_URL, {
        headers: { 'User-Agent': 'GakuLoader-Registry-Crawler/1.0' },
      });
      if (!res.ok) return null;
      return res.text();
    },
    async fetchRepoMeta(fullName) {
      if (!fullName) return null;
      return fetchJson(`https://api.github.com/repos/${fullName}`);
    },
    async fetchReadmeRaw(repo) {
      const ref = repo.default_branch || 'main';
      const apiUrl = `https://api.github.com/repos/${repo.full_name}/contents/README.md?ref=${encodeURIComponent(ref)}`;
      const res = await fetch(apiUrl, {
        headers: {
          ...apiHeaders,
          Accept: 'application/vnd.github.raw+json',
        },
      });
      if (!res.ok) return null;
      return res.text();
    },
  };
}

async function resolveOwnerProfile(provider, ownerCache, repo) {
  const ownerLogin = repo.owner?.login || repo.full_name.split('/')[0];
  if (!ownerLogin) return null;
  const cacheKey = ownerLogin.toLowerCase();
  if (!ownerCache.has(cacheKey)) {
    let fetched = null;
    if (typeof provider.fetchOwnerProfile === 'function') {
      try {
        fetched = await provider.fetchOwnerProfile(ownerLogin);
      } catch {
        fetched = null;
      }
    }
    ownerCache.set(cacheKey, fetched || {
      login: ownerLogin,
      ...(repo.owner?.avatar_url ? { avatarUrl: repo.owner.avatar_url } : {}),
      ...(repo.owner?.html_url ? { profileUrl: repo.owner.html_url } : { profileUrl: `https://github.com/${ownerLogin}` }),
    });
  }
  return ownerCache.get(cacheKey);
}

async function fetchAndClassifyRepoReleases({
  provider,
  repo,
  manifest,
  defaultBranch,
  withdrawnEntries,
}) {
  const releases = await provider.fetchReleases(repo);

  let rawBranches = [];
  if (typeof provider.fetchBranches === 'function') {
    try {
      rawBranches = await provider.fetchBranches(repo);
    } catch {
      rawBranches = [];
    }
  }
  const nonEphemeralBranches = normalizeBranchNames(rawBranches).filter((b) => !isEphemeralBranch(b));

  const explicitRules = Array.isArray(manifest?.release?.channels) ? manifest.release.channels : [];
  const commitBranches = {};
  let shaLookups = 0;
  const compareBudget = { remaining: MAX_COMPARE_LOOKUPS_PER_REPO };
  if (typeof provider.fetchBranchForCommit === 'function') {
    for (const rel of releases) {
      if (!rel || rel.draft) continue;
      const target = typeof rel.target_commitish === 'string' ? rel.target_commitish.trim() : '';
      if (!COMMIT_SHA_RE.test(target)) continue;
      const shaKey = target.toLowerCase();
      if (commitBranches[shaKey] !== undefined) continue;
      const alreadyMatchedByTagOnly = explicitRules.some(
        (r) => typeof r?.tagPattern === 'string' && !r.branch && globToRegExp(r.tagPattern).test(rel.tag_name)
      );
      if (alreadyMatchedByTagOnly) continue;
      if (shaLookups >= MAX_SHA_LOOKUPS_PER_REPO) break;
      shaLookups += 1;
      try {
        const hit = await provider.fetchBranchForCommit(repo, target);
        let resolved = normalizeBranchNames(hit).filter((b) => !isEphemeralBranch(b));
        if (
          resolved.length === 0 &&
          nonEphemeralBranches.length > 0 &&
          compareBudget.remaining > 0 &&
          typeof provider.fetchBranchContainingCommit === 'function'
        ) {
          const candidateBranches = orderCandidateBranchesForCommit(
            nonEphemeralBranches,
            defaultBranch,
            rel.tag_name
          );
          if (candidateBranches.length > 0) {
            const containingBranch = await provider.fetchBranchContainingCommit(
              repo,
              target,
              candidateBranches,
              rel.tag_name,
              compareBudget
            );
            if (containingBranch) {
              resolved = [containingBranch];
            }
          }
        }
        commitBranches[shaKey] = resolved;
        commitBranches[target] = resolved;
      } catch {
        commitBranches[shaKey] = [];
      }
    }
  }

  const classified = classifyReleasesIntoChannels({
    releases,
    manifest,
    defaultBranch,
    branches: nonEphemeralBranches,
    commitBranches,
    withdrawnEntries,
  });

  const checksumCache = new Map();
  const archiveCache = new Map();
  const headRecords = new Set();
  if (classified.latestRelease) headRecords.add(classified.latestRelease);
  if (classified.latestPrerelease) headRecords.add(classified.latestPrerelease);
  for (const ch of classified.channels) {
    if (ch.latestStable) headRecords.add(ch.latestStable);
    if (ch.latestPrerelease) headRecords.add(ch.latestPrerelease);
  }
  for (const rec of headRecords) {
    await enrichReleaseChecksum(rec, provider.fetchText, checksumCache);
  }
  const archiveRecords = new Set(headRecords);
  for (const rec of classified.releases) {
    if (rec && !rec.withdrawn && rec.downloadUrl) archiveRecords.add(rec);
  }
  for (const rec of archiveRecords) {
    await enrichReleaseArchive(rec, { provider, manifest, repo, archiveCache });
  }

  const hasPublishedRelease = classified.releases.some((r) => !r.withdrawn && Boolean(r.downloadUrl));

  return {
    ...classified,
    hasPublishedRelease,
  };
}

export async function runCrawl({
  provider,
  topics = DISCOVERY_TOPICS,
  previousTagged = null,
  withdrawnEntries = [],
  official = null,
  curated = null,
  withdrawn = null,
  compatibility = null,
  logger = console,
}) {
  const repoMap = new Map();
  const prevAddedAt = new Map();
  for (const prevRepo of previousTagged?.repositories ?? []) {
    if (prevRepo?.fullName && prevRepo?.addedAt) {
      prevAddedAt.set(prevRepo.fullName.toLowerCase(), prevRepo.addedAt);
    }
  }
  const ownerCache = new Map();

  for (const topic of topics) {
    const found = await provider.searchByTopic(topic);
    for (const repo of found) {
      if (!repo || repo.disabled || repo.archived || !repo.full_name) continue;
      const key = repo.full_name.toLowerCase();
      const existing = repoMap.get(key);
      if (!existing) {
        repoMap.set(key, {
          repo,
          matchedTopics: new Set([topic]),
        });
      } else {
        existing.matchedTopics.add(topic);
      }
    }
  }

  const repositories = [];
  const skipped = [];

  for (const { repo, matchedTopics } of repoMap.values()) {
    const rawManifest = await provider.fetchManifestRaw(repo);
    if (rawManifest === null) {
      skipped.push({ fullName: repo.full_name, reason: 'missing gakuloader-plugin.json' });
      continue;
    }

    let manifest;
    try {
      manifest = JSON.parse(rawManifest);
    } catch (err) {
      skipped.push({ fullName: repo.full_name, reason: `invalid JSON (${err.message})` });
      continue;
    }

    const manifestErrors = validatePluginManifest(manifest, `${repo.full_name}/gakuloader-plugin.json`);
    if (manifestErrors.length > 0) {
      skipped.push({ fullName: repo.full_name, reason: manifestErrors.join('; ') });
      continue;
    }

    const manifestSha256 = crypto.createHash('sha256').update(rawManifest, 'utf8').digest('hex');
    const defaultBranch = repo.default_branch || 'main';
    const classified = await fetchAndClassifyRepoReleases({
      provider,
      repo,
      manifest,
      defaultBranch,
      withdrawnEntries,
    });

    const { latestRelease, latestPrerelease } = classified;

    const repoTopics = Array.isArray(repo.topics) && repo.topics.length > 0
      ? [...new Set(repo.topics.filter((t) => topics.includes(t)).concat([...matchedTopics]))]
      : [...matchedTopics];
    repoTopics.sort();

    const ownerProfile = await resolveOwnerProfile(provider, ownerCache, repo);
    const addedAt = prevAddedAt.get(repo.full_name.toLowerCase()) || provider.generatedAt;

    repositories.push({
      fullName: repo.full_name,
      repositoryUrl: repo.html_url || `https://github.com/${repo.full_name}`,
      defaultBranch,
      topics: repoTopics,
      stars: Number.isInteger(repo.stargazers_count) ? repo.stargazers_count : 0,
      pushedAt: repo.pushed_at || provider.generatedAt,
      addedAt,
      ...(ownerProfile ? { owner: ownerProfile } : {}),
      manifestSha256,
      manifest,
      branches: classified.branches,
      defaultChannel: classified.defaultChannel,
      channels: classified.channels,
      releases: classified.releases,
      latestRelease,
      ...(latestPrerelease ? { latestPrerelease } : {}),
    });
  }

  repositories.sort((a, b) => a.fullName.localeCompare(b.fullName, 'en'));

  const tagged = {
    schema: 'gakuloader-tagged/1',
    generatedAt: provider.generatedAt,
    topics: [...topics],
    repositories,
  };
  const changes = computeChangesSnapshot(previousTagged, tagged);

  const taggedErrors = validateTaggedSnapshot(tagged, 'tagged.json');
  const changesErrors = validateChangesSnapshot(changes, 'changes.json');
  if (taggedErrors.length > 0 || changesErrors.length > 0) {
    throw new Error([...taggedErrors, ...changesErrors].join('\n'));
  }

  const taggedKeys = new Set(repositories.map((r) => r.fullName.toLowerCase()));

  // Pre-crawl Mod-Directory GakuLoader candidates
  const discoveredByCanonical = new Map();
  const discoveredIdsByRepo = new Map();
  const discoveredIconCandidates = [];
  let modDirectoryReadme = null;
  if (typeof provider.fetchModDirectoryReadme === 'function') {
    try {
      modDirectoryReadme = await provider.fetchModDirectoryReadme();
    } catch {
      modDirectoryReadme = null;
    }
  }
  const candidates = parseModDirectoryReadme(modDirectoryReadme).slice(0, MAX_DISCOVERED_REPOS);
  for (const candidate of candidates) {
    const requestedKey = candidate.fullName.toLowerCase();
    if (taggedKeys.has(requestedKey)) continue;

    let repoMeta = null;
    if (typeof provider.fetchRepoMeta === 'function') {
      try {
        repoMeta = await provider.fetchRepoMeta(candidate.fullName);
      } catch {
        repoMeta = null;
      }
    }
    if (!repoMeta || repoMeta.disabled || repoMeta.archived || !repoMeta.full_name) {
      continue;
    }

    const canonicalFullName = repoMeta.full_name;
    const canonicalKey = canonicalFullName.toLowerCase();
    if (taggedKeys.has(canonicalKey)) continue;

    const isCanonicalCandidate = requestedKey === canonicalKey;
    const existing = discoveredByCanonical.get(canonicalKey);
    if (existing) {
      if (isCanonicalCandidate && !existing.isCanonicalCandidate) {
        existing.entry.modDirectory = candidate.modDirectory;
        if (candidate.upstream) {
          existing.entry.upstream = candidate.upstream;
        } else {
          delete existing.entry.upstream;
        }
        existing.isCanonicalCandidate = true;
      }
      continue;
    }

    const canonicalRepo = {
      ...repoMeta,
      full_name: canonicalFullName,
      default_branch: repoMeta.default_branch || 'main',
    };

    let hasPluginManifest = false;
    let effectiveManifest = { release: { provider: 'github-releases' } };
    if (typeof provider.fetchManifestRaw === 'function') {
      try {
        const rawManifest = await provider.fetchManifestRaw(canonicalRepo);
        if (rawManifest !== null) {
          const parsed = JSON.parse(rawManifest);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            hasPluginManifest = true;
            if (validatePluginManifest(parsed, `${canonicalFullName}/gakuloader-plugin.json`).length === 0) {
              effectiveManifest = parsed;
            }
          }
        }
      } catch {
        hasPluginManifest = false;
      }
    }

    if (effectiveManifest.id) {
      discoveredIdsByRepo.set(canonicalKey, effectiveManifest.id);
    }

    if (effectiveManifest.icon) {
      discoveredIconCandidates.push({
        icon: effectiveManifest.icon,
        repoFullName: canonicalFullName,
        defaultBranch: canonicalRepo.default_branch,
        repoUrlHint: canonicalRepo.html_url || '',
      });
    }
    if (effectiveManifest.iconDark) {
      discoveredIconCandidates.push({
        icon: effectiveManifest.iconDark,
        repoFullName: canonicalFullName,
        defaultBranch: canonicalRepo.default_branch,
        repoUrlHint: canonicalRepo.html_url || '',
      });
    }

    let summaryFromReadme = null;
    if (typeof provider.fetchReadmeRaw === 'function') {
      try {
        const rawReadme = await provider.fetchReadmeRaw(canonicalRepo);
        summaryFromReadme = extractReadmeSummary(rawReadme);
      } catch {
        summaryFromReadme = null;
      }
    }

    const classified = await fetchAndClassifyRepoReleases({
      provider,
      repo: canonicalRepo,
      manifest: effectiveManifest,
      defaultBranch: canonicalRepo.default_branch,
      withdrawnEntries,
    });

    const ownerProfile = await resolveOwnerProfile(provider, ownerCache, canonicalRepo);
    const description =
      typeof canonicalRepo.description === 'string' && canonicalRepo.description.trim()
        ? canonicalRepo.description.trim()
        : null;

    const entry = {
      fullName: canonicalFullName,
      repositoryUrl: canonicalRepo.html_url || `https://github.com/${canonicalFullName}`,
      defaultBranch: canonicalRepo.default_branch,
      description,
      summaryFromReadme,
      stars: Number.isInteger(canonicalRepo.stargazers_count) ? canonicalRepo.stargazers_count : 0,
      pushedAt: canonicalRepo.pushed_at || provider.generatedAt,
      branches: classified.branches,
      defaultChannel: classified.defaultChannel,
      hasPluginManifest,
      hasPublishedRelease: classified.hasPublishedRelease,
      ...(ownerProfile ? { owner: ownerProfile } : {}),
      ...(candidate.upstream ? { upstream: candidate.upstream } : {}),
      modDirectory: candidate.modDirectory,
      channels: classified.channels.map(stripChannelForBundle),
      releases: classified.releases.map(stripReleaseRecordForBundle),
    };

    discoveredByCanonical.set(canonicalKey, { entry, isCanonicalCandidate });
  }

  const discoveredRepos = [...discoveredByCanonical.values()]
    .map((v) => v.entry)
    .sort((a, b) => a.fullName.localeCompare(b.fullName, 'en'));

  const discovered = {
    schema: 'gakuloader-discovered/1',
    generatedAt: provider.generatedAt,
    sourceUrl: MOD_DIRECTORY_REPO_URL,
    repositories: discoveredRepos,
  };

  // Pre-hydrate official/curated GitHub repos not already in tagged.json
  const emptyFeeds = makeEmptyFeeds(provider.generatedAt);
  const officialFeed = official ?? emptyFeeds.official;
  const curatedFeed = curated ?? emptyFeeds.curated;
  const withdrawnFeed = withdrawn ?? emptyFeeds.withdrawn;
  const compatibilityFeed = compatibility ?? emptyFeeds.compatibility;

  const curatedHydratedRepos = {};
  const curatedPkgByRepo = new Map();
  const hydratePackages = [
    ...(Array.isArray(officialFeed?.packages) ? officialFeed.packages : []),
    ...(Array.isArray(curatedFeed?.packages) ? curatedFeed.packages : []),
  ];
  for (const pkg of hydratePackages) {
    const fullName = extractGitHubFullName(pkg?.repository);
    if (!fullName) continue;
    const key = fullName.toLowerCase();
    if (taggedKeys.has(key) || Object.prototype.hasOwnProperty.call(curatedHydratedRepos, key)) continue;

    const defaultBranch = pkg.defaultBranch || 'main';
    const syntheticRepo = {
      full_name: fullName,
      default_branch: defaultBranch,
    };
    const syntheticManifest = {
      id: pkg.id,
      compatibility: pkg.compatibility,
      release: pkg.release ?? { provider: 'github-releases' },
      install: pkg.install,
    };
    try {
      const classified = await fetchAndClassifyRepoReleases({
        provider,
        repo: syntheticRepo,
        manifest: syntheticManifest,
        defaultBranch,
        withdrawnEntries,
      });
      curatedPkgByRepo.set(key, { id: pkg.id, repoFullName: fullName });
      curatedHydratedRepos[key] = {
        branches: classified.branches,
        defaultChannel: classified.defaultChannel,
        hasPublishedRelease: classified.hasPublishedRelease,
        channels: classified.channels.map(stripChannelForBundle),
        releases: classified.releases.map(stripReleaseRecordForBundle),
      };
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`  [warn] failed to hydrate ${fullName}: ${err.message}`);
      }
    }
  }

  const taggedForBundle = {
    ...tagged,
    repositories: tagged.repositories.map((repo) => ({
      ...repo,
      channels: repo.channels.map(stripChannelForBundle),
      releases: repo.releases.map(stripReleaseRecordForBundle),
      latestRelease: stripReleaseRecordForBundle(repo.latestRelease),
      ...(repo.latestPrerelease !== undefined
        ? { latestPrerelease: stripReleaseRecordForBundle(repo.latestPrerelease) }
        : {}),
    })),
  };

  const iconUrls = new Set();
  const addIconCandidate = (iconValue, repoFullName, defaultBranch, repoUrlHint) => {
    const resolved = resolveIconRawUrl(iconValue, repoFullName, defaultBranch, repoUrlHint);
    if (resolved) iconUrls.add(resolved);
  };

  for (const pkg of [
    ...(Array.isArray(officialFeed?.packages) ? officialFeed.packages : []),
    ...(Array.isArray(curatedFeed?.packages) ? curatedFeed.packages : []),
  ]) {
    const repoFullName = extractRepoFullName(pkg?.repository);
    const defaultBranch = pkg?.defaultBranch || 'main';
    const repoUrlHint = pkg?.repository || '';
    addIconCandidate(pkg?.icon, repoFullName, defaultBranch, repoUrlHint);
    addIconCandidate(pkg?.iconDark, repoFullName, defaultBranch, repoUrlHint);
  }
  for (const repo of tagged.repositories) {
    const repoUrlHint = repo.repositoryUrl || repo.manifest?.links?.repository || '';
    const repoFullName = repo.fullName || extractRepoFullName(repoUrlHint);
    const defaultBranch = repo.defaultBranch || repo.manifest?.defaultBranch || 'main';
    addIconCandidate(repo.manifest?.icon, repoFullName, defaultBranch, repoUrlHint);
    addIconCandidate(repo.manifest?.iconDark, repoFullName, defaultBranch, repoUrlHint);
  }
  for (const cand of discoveredIconCandidates) {
    addIconCandidate(cand.icon, cand.repoFullName, cand.defaultBranch, cand.repoUrlHint);
  }

  const icons = {};
  if (typeof provider.fetchBinary === 'function' && iconUrls.size > 0) {
    const sortedUrls = [...iconUrls].sort((a, b) => a.localeCompare(b, 'en'));
    for (const url of sortedUrls) {
      try {
        const buf = await provider.fetchBinary(url);
        if (!buf) continue;
        const dataUrl = encodeSafeIconDataUrl(url, buf);
        if (dataUrl) {
          icons[url] = dataUrl;
        }
      } catch {
        // Non-fatal: skip failed/rejected icons silently.
      }
    }
  }

  const dllHashMap = new Map();
  const addDllHashRecord = (rec, { id, repoFullName }) => {
    if (!rec || rec.withdrawn || !rec.downloadUrl) return;
    const hash = typeof rec.entryDllSha256 === 'string' ? rec.entryDllSha256.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return;
    if (!rec.entryDllName || !isSafePureDllFilename(rec.entryDllName)) return;
    if (!rec.assetName || !repoFullName || !rec.tag || !rec.version || !rec.channel) return;
    if (dllHashMap.has(hash)) return;
    dllHashMap.set(hash, {
      ...(id ? { id } : {}),
      repoFullName,
      channel: rec.channel,
      tag: rec.tag,
      version: rec.version,
      assetName: rec.assetName,
      dllName: rec.entryDllName,
    });
  };
  const collectDllHashes = (group, meta) => {
    for (const rec of group?.releases ?? []) addDllHashRecord(rec, meta);
    for (const ch of group?.channels ?? []) {
      addDllHashRecord(ch?.latestStable, meta);
      addDllHashRecord(ch?.latestPrerelease, meta);
    }
  };
  for (const repo of taggedForBundle.repositories) {
    collectDllHashes(repo, { id: repo.manifest?.id, repoFullName: repo.fullName });
  }
  for (const [key, entry] of Object.entries(curatedHydratedRepos)) {
    const meta = curatedPkgByRepo.get(key);
    if (!meta) continue;
    collectDllHashes(entry, meta);
  }
  for (const repo of discovered.repositories) {
    const id = discoveredIdsByRepo.get(repo.fullName.toLowerCase());
    collectDllHashes(repo, { id, repoFullName: repo.fullName });
  }
  const dllHashes = {};
  for (const key of [...dllHashMap.keys()].sort((a, b) => a.localeCompare(b, 'en'))) {
    dllHashes[key] = dllHashMap.get(key);
  }

  const bundle = {
    schema: 'gakuloader-bundle/1',
    generatedAt: provider.generatedAt,
    official: officialFeed,
    curated: curatedFeed,
    withdrawn: withdrawnFeed,
    compatibility: compatibilityFeed,
    tagged: taggedForBundle,
    discovered,
    curatedHydrated: {
      repositories: curatedHydratedRepos,
    },
    icons,
    dllHashes,
  };

  const bundleErrors = validateBundleSnapshot(bundle, 'bundle.json');
  if (bundleErrors.length > 0) {
    throw new Error(bundleErrors.join('\n'));
  }

  if (logger && typeof logger.log === 'function') {
    logger.log(
      `Crawled ${repoMap.size} repos -> ${repositories.length} valid, ${skipped.length} skipped, ` +
      `${discoveredRepos.length} discovered, ${Object.keys(curatedHydratedRepos).length} curated hydrated, ` +
      `${Object.keys(icons).length} icons, ${Object.keys(dllHashes).length} dllHashes`
    );
  }

  return { tagged, changes, bundle, skipped };
}

function parseArgs(argv) {
  const opts = {
    offline: false,
    fixtures: null,
    outDir: process.cwd(),
    previousTagged: null,
    withdrawn: null,
    registryDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--fixtures') {
      opts.fixtures = argv[++i];
    } else if (arg === '--out-dir') {
      opts.outDir = argv[++i];
    } else if (arg === '--previous-tagged') {
      opts.previousTagged = argv[++i];
    } else if (arg === '--withdrawn') {
      opts.withdrawn = argv[++i];
    } else if (arg === '--registry-dir') {
      opts.registryDir = argv[++i];
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function readOptionalJsonFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let provider;
  let fixtureData = null;
  if (opts.offline) {
    if (!opts.fixtures) {
      throw new Error('--offline requires --fixtures <path-to-json>');
    }
    fixtureData = JSON.parse(fs.readFileSync(path.resolve(opts.fixtures), 'utf8'));
    provider = createOfflineProvider(fixtureData);
  } else {
    provider = createGitHubProvider(process.env.GITHUB_TOKEN || '');
  }

  let previousTagged = null;
  if (opts.previousTagged && fs.existsSync(opts.previousTagged)) {
    previousTagged = JSON.parse(fs.readFileSync(path.resolve(opts.previousTagged), 'utf8'));
  }

  const shouldLoadRegistryDir = Boolean(opts.registryDir) || !opts.offline;
  const registryDir = opts.registryDir ? path.resolve(opts.registryDir) : REPO_ROOT;

  const official = fixtureData?.official ?? (shouldLoadRegistryDir ? readOptionalJsonFile(path.join(registryDir, 'official.json')) : null);
  const curated = fixtureData?.curated ?? (shouldLoadRegistryDir ? readOptionalJsonFile(path.join(registryDir, 'curated.json')) : null);
  const withdrawn = fixtureData?.withdrawn ?? (shouldLoadRegistryDir ? readOptionalJsonFile(path.join(registryDir, 'withdrawn.json')) : null);
  const compatibility = fixtureData?.compatibility ?? (shouldLoadRegistryDir ? readOptionalJsonFile(path.join(registryDir, 'compatibility.json')) : null);

  let withdrawnEntries = [];
  if (opts.withdrawn) {
    const withdrawnData = readOptionalJsonFile(path.resolve(opts.withdrawn));
    withdrawnEntries = Array.isArray(withdrawnData?.entries) ? withdrawnData.entries : [];
  } else if (Array.isArray(withdrawn?.entries)) {
    withdrawnEntries = withdrawn.entries;
  }

  const { tagged, changes, bundle, skipped } = await runCrawl({
    provider,
    previousTagged,
    withdrawnEntries,
    official,
    curated,
    withdrawn,
    compatibility,
  });
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'tagged.json'), JSON.stringify(tagged, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'changes.json'), JSON.stringify(changes, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'bundle.json'), JSON.stringify(bundle, null, 2) + '\n', 'utf8');

  if (skipped.length > 0) {
    for (const s of skipped) {
      console.log(`  [skipped] ${s.fullName}: ${s.reason}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}
