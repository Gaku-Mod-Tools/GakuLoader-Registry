#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const LOWER_SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const VALID_KINDS = new Set(['plugin', 'system-plugin', 'loader', 'component']);
const VALID_DEP_KINDS = new Set(['required', 'optional', 'conflict']);
const VALID_RELEASE_PROVIDERS = new Set(['github-releases', 'gitee-releases']);
const VALID_WITHDRAWN_SEVERITIES = new Set(['critical', 'high', 'deprecated', 'migrated']);
const VALID_DISTRIBUTION_CHANNELS = new Set(['community', 'author']);
const VALID_REVIEW_STATUSES = new Set(['reviewed', 'unreviewed']);
const VALID_COMPAT_STATUSES = new Set(['compatible', 'conflict']);
export const VALID_PERMISSIONS = new Set([
  'network',
  'game-hooks',
  'file-write',
  'automation',
  'clipboard',
  'process',
  'rendering',
  'audio',
  'input',
  'vr',
]);
const RELATIONSHIP_RE = /^[a-z0-9][a-z0-9-]{0,31}$/i;
const CHANNEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const SAFE_TAG_PATTERN_RE = /^[a-zA-Z0-9*?._/+-]+$/;
const VALID_CHANNEL_SOURCES = new Set(['explicit', 'branch', 'fallback']);
const VALID_ASSET_KINDS = new Set(['zip', 'dll']);
const ICON_DATA_URL_RE = /^data:image\/(?:svg\+xml|png|jpeg|webp|x-icon);base64,[A-Za-z0-9+/=]+$/;

export function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

export function isValidPluginId(id) {
  return typeof id === 'string' && PLUGIN_ID_RE.test(id);
}

export function isValidSemVer(v) {
  return typeof v === 'string' && SEMVER_RE.test(v);
}

export function isValidSemVerRange(range) {
  if (typeof range !== 'string' || range.trim().length === 0) return false;
  const trimmed = range.trim();
  if (trimmed === '*') return true;
  const orBranches = trimmed.split('||');
  for (const branch of orBranches) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    for (const tok of tokens) {
      if (tok === '*') continue;
      const stripped = tok.replace(/^(?:>=|<=|!=|>|<|=|~|\^)/, '');
      if (!isValidSemVer(stripped)) return false;
    }
  }
  return true;
}

export function isValidHttpsUrl(raw) {
  if (!isNonEmptyString(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidIsoTimestamp(raw) {
  return typeof raw === 'string' && ISO_UTC_RE.test(raw) && !Number.isNaN(Date.parse(raw));
}

export function isSafeRelativePath(raw, { allowWildcardSuffix = false } = {}) {
  if (!isNonEmptyString(raw)) return false;
  if (/[\x00-\x1f\\]/.test(raw)) return false;
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return false;
  if (raw.includes('://')) return false;

  const segments = raw.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.length === 0 || seg === '.' || seg === '..') return false;
    if (seg.includes('*')) {
      if (!allowWildcardSuffix || i !== segments.length - 1 || seg !== '*') return false;
    }
    if (seg.includes('?')) return false;
    const stem = seg.split('.')[0];
    if (WINDOWS_RESERVED_RE.test(stem)) return false;
  }
  return true;
}

export function isSafePureDllFilename(raw) {
  if (!isSafeRelativePath(raw)) return false;
  if (raw.includes('/')) return false;
  if (!raw.toLowerCase().endsWith('.dll')) return false;
  if (raw.length < 5) return false;
  return true;
}

export function isSafeAssetFilenameOrPattern(raw) {
  if (!isNonEmptyString(raw)) return false;
  if (/[\x00-\x1f\\/]/.test(raw)) return false;
  if (raw === '.' || raw === '..' || raw.includes('..')) return false;
  const stem = raw.split('.')[0];
  if (WINDOWS_RESERVED_RE.test(stem)) return false;
  return true;
}

function checkLocalizedMap(obj, fieldName, errors, ctx) {
  if (obj === undefined) return;
  if (!isPlainObject(obj)) {
    errors.push(`${ctx}: ${fieldName} must be an object`);
    return;
  }
  for (const [lang, text] of Object.entries(obj)) {
    if (!isNonEmptyString(lang) || !isNonEmptyString(text)) {
      errors.push(`${ctx}: ${fieldName}[${JSON.stringify(lang)}] must have non-empty key and string value`);
    }
  }
}

function checkLocalizedPathMap(obj, fieldName, errors, ctx) {
  if (obj === undefined) return;
  if (!isPlainObject(obj)) {
    errors.push(`${ctx}: ${fieldName} must be an object`);
    return;
  }
  for (const [lang, relPath] of Object.entries(obj)) {
    if (!isNonEmptyString(lang) || !isSafeRelativePath(relPath)) {
      errors.push(`${ctx}: ${fieldName}[${JSON.stringify(lang)}] must map non-empty key to a safe relative path`);
    }
  }
}

function checkStringArray(arr, fieldName, errors, ctx, { requiredNonEmpty = false } = {}) {
  if (arr === undefined) {
    if (requiredNonEmpty) errors.push(`${ctx}: ${fieldName} is required`);
    return;
  }
  if (!Array.isArray(arr)) {
    errors.push(`${ctx}: ${fieldName} must be an array`);
    return;
  }
  if (requiredNonEmpty && arr.length === 0) {
    errors.push(`${ctx}: ${fieldName} must be a non-empty array`);
  }
  for (let i = 0; i < arr.length; i++) {
    if (!isNonEmptyString(arr[i])) {
      errors.push(`${ctx}: ${fieldName}[${i}] must be a non-empty string`);
    }
  }
}

function checkCompatibility(compat, errors, ctx) {
  if (!isPlainObject(compat)) {
    errors.push(`${ctx}: compatibility must be an object`);
    return;
  }
  if (!Number.isInteger(compat.abiVersion) || compat.abiVersion < 1) {
    errors.push(`${ctx}: compatibility.abiVersion must be an integer >= 1`);
  }
  if (compat.minLoaderVersion !== undefined && !isValidSemVerRange(compat.minLoaderVersion)) {
    errors.push(`${ctx}: compatibility.minLoaderVersion "${compat.minLoaderVersion}" is not a valid SemVer or range`);
  }
}

function checkPermissions(permissions, errors, ctx) {
  if (permissions === undefined) return;
  if (!Array.isArray(permissions)) {
    errors.push(`${ctx}: permissions must be an array`);
    return;
  }
  const seen = new Set();
  for (let i = 0; i < permissions.length; i++) {
    const perm = permissions[i];
    if (typeof perm !== 'string' || !VALID_PERMISSIONS.has(perm)) {
      errors.push(`${ctx}: permissions[${i}] "${perm}" must be one of ${[...VALID_PERMISSIONS].join('|')}`);
    } else if (seen.has(perm)) {
      errors.push(`${ctx}: permissions[${i}] "${perm}" is duplicated`);
    } else {
      seen.add(perm);
    }
  }
}

function checkDependencies(deps, selfId, errors, ctx) {
  if (deps === undefined) return;
  if (!Array.isArray(deps)) {
    errors.push(`${ctx}: dependencies must be an array`);
    return;
  }
  for (let i = 0; i < deps.length; i++) {
    const dep = deps[i];
    if (!isPlainObject(dep)) {
      errors.push(`${ctx}: dependencies[${i}] must be an object`);
      continue;
    }
    if (!isValidPluginId(dep.id)) {
      errors.push(`${ctx}: dependencies[${i}].id "${dep.id}" is invalid`);
    } else if (dep.id === selfId) {
      errors.push(`${ctx}: dependencies[${i}].id cannot reference itself ("${selfId}")`);
    }
    if (!isValidSemVerRange(dep.versionRange)) {
      errors.push(`${ctx}: dependencies[${i}].versionRange "${dep.versionRange}" is invalid`);
    }
    if (!VALID_DEP_KINDS.has(dep.kind)) {
      errors.push(`${ctx}: dependencies[${i}].kind "${dep.kind}" must be required|optional|conflict`);
    }
  }
}

function checkConflicts(conflicts, selfId, errors, ctx) {
  if (conflicts === undefined) return;
  if (!Array.isArray(conflicts)) {
    errors.push(`${ctx}: conflicts must be an array`);
    return;
  }
  for (let i = 0; i < conflicts.length; i++) {
    const c = conflicts[i];
    if (typeof c === 'string') {
      if (!isValidPluginId(c)) errors.push(`${ctx}: conflicts[${i}] "${c}" is not a valid plugin id`);
      if (c === selfId) errors.push(`${ctx}: conflicts[${i}] cannot reference itself`);
    } else if (isPlainObject(c)) {
      if (!isValidPluginId(c.id)) errors.push(`${ctx}: conflicts[${i}].id "${c.id}" is invalid`);
      if (c.id === selfId) errors.push(`${ctx}: conflicts[${i}].id cannot reference itself`);
      if (c.versionRange !== undefined && !isValidSemVerRange(c.versionRange)) {
        errors.push(`${ctx}: conflicts[${i}].versionRange "${c.versionRange}" is invalid`);
      }
    } else {
      errors.push(`${ctx}: conflicts[${i}] must be a plugin id string or object`);
    }
  }
}

function checkAssetPatternOrArray(value, fieldName, errors, ctx, { required = false } = {}) {
  if (value === undefined) {
    if (required) errors.push(`${ctx}: ${fieldName} is required`);
    return;
  }
  if (typeof value === 'string') {
    if (!isSafeAssetFilenameOrPattern(value)) {
      errors.push(`${ctx}: ${fieldName} "${value}" is invalid`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      errors.push(`${ctx}: ${fieldName} must be a non-empty array when provided as an array`);
      return;
    }
    for (let i = 0; i < value.length; i++) {
      if (!isSafeAssetFilenameOrPattern(value[i])) {
        errors.push(`${ctx}: ${fieldName}[${i}] "${value[i]}" is invalid`);
      }
    }
    return;
  }
  errors.push(`${ctx}: ${fieldName} must be a safe pattern string or non-empty array of safe pattern strings`);
}

function checkReleaseChannels(channels, errors, ctx) {
  if (channels === undefined) return;
  if (!Array.isArray(channels)) {
    errors.push(`${ctx}: release.channels must be an array`);
    return;
  }
  const seenIds = new Set();
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    const chCtx = `${ctx}: release.channels[${i}]`;
    if (!isPlainObject(ch)) {
      errors.push(`${chCtx} must be an object`);
      continue;
    }
    if (!isNonEmptyString(ch.id) || !CHANNEL_ID_RE.test(ch.id)) {
      errors.push(`${chCtx}.id "${ch.id}" must match ${CHANNEL_ID_RE}`);
    } else {
      const key = ch.id.toLowerCase();
      if (seenIds.has(key)) {
        errors.push(`${chCtx}.id "${ch.id}" is duplicated`);
      } else {
        seenIds.add(key);
      }
    }
    if (ch.branch !== undefined && !isNonEmptyString(ch.branch)) {
      errors.push(`${chCtx}.branch must be a non-empty string`);
    }
    if (ch.label !== undefined && !isNonEmptyString(ch.label)) {
      errors.push(`${chCtx}.label must be a non-empty string`);
    }
    checkLocalizedMap(ch.labels, 'labels', errors, chCtx);
    if (ch.tagPattern !== undefined && (!isNonEmptyString(ch.tagPattern) || !SAFE_TAG_PATTERN_RE.test(ch.tagPattern) || ch.tagPattern.includes('..'))) {
      errors.push(`${chCtx}.tagPattern "${ch.tagPattern}" is not a safe tag pattern`);
    }
    if (ch.includePrerelease !== undefined && typeof ch.includePrerelease !== 'boolean') {
      errors.push(`${chCtx}.includePrerelease must be a boolean`);
    }
    checkAssetPatternOrArray(ch.assetPattern, 'assetPattern', errors, chCtx);
    if (ch.hidden !== undefined && typeof ch.hidden !== 'boolean') {
      errors.push(`${chCtx}.hidden must be a boolean`);
    }
    if (ch.archived !== undefined && typeof ch.archived !== 'boolean') {
      errors.push(`${chCtx}.archived must be a boolean`);
    }
  }
}

function checkReleaseSpec(release, errors, ctx) {
  if (release === undefined) return;
  if (!isPlainObject(release)) {
    errors.push(`${ctx}: release must be an object`);
    return;
  }
  if (!VALID_RELEASE_PROVIDERS.has(release.provider)) {
    errors.push(`${ctx}: release.provider must be "github-releases" or "gitee-releases"`);
  }
  if (release.defaultChannel !== undefined && (!isNonEmptyString(release.defaultChannel) || !CHANNEL_ID_RE.test(release.defaultChannel))) {
    errors.push(`${ctx}: release.defaultChannel "${release.defaultChannel}" must match ${CHANNEL_ID_RE}`);
  }
  checkAssetPatternOrArray(release.assetPattern, 'release.assetPattern', errors, ctx);
  checkAssetPatternOrArray(release.prereleaseAssetPattern, 'release.prereleaseAssetPattern', errors, ctx);
  if (release.checksumAsset !== undefined && !isSafeAssetFilenameOrPattern(release.checksumAsset)) {
    errors.push(`${ctx}: release.checksumAsset "${release.checksumAsset}" is invalid`);
  }
  checkReleaseChannels(release.channels, errors, ctx);
}

function checkUpstream(upstream, errors, ctx) {
  if (upstream === undefined) return;
  if (!isPlainObject(upstream)) {
    errors.push(`${ctx}: upstream must be an object`);
    return;
  }
  if (!isValidHttpsUrl(upstream.repository)) {
    errors.push(`${ctx}: upstream.repository must be a valid https:// URL`);
  }
  if (!isNonEmptyString(upstream.relationship) || !RELATIONSHIP_RE.test(upstream.relationship)) {
    errors.push(`${ctx}: upstream.relationship "${upstream.relationship}" is invalid`);
  }
  if (upstream.authors !== undefined) {
    checkStringArray(upstream.authors, 'upstream.authors', errors, ctx);
  }
  if (upstream.baseVersion !== undefined && !isValidSemVer(upstream.baseVersion)) {
    errors.push(`${ctx}: upstream.baseVersion "${upstream.baseVersion}" is not valid SemVer 2.0.0`);
  }
}

function checkOwnerProfile(owner, errors, ctx) {
  if (owner === undefined) return;
  if (!isPlainObject(owner)) {
    errors.push(`${ctx}: owner must be an object`);
    return;
  }
  if (!isNonEmptyString(owner.login)) {
    errors.push(`${ctx}: owner.login must be a non-empty string`);
  }
  if (owner.displayName !== undefined && typeof owner.displayName !== 'string') {
    errors.push(`${ctx}: owner.displayName must be a string`);
  }
  if (owner.avatarUrl !== undefined && !isValidHttpsUrl(owner.avatarUrl)) {
    errors.push(`${ctx}: owner.avatarUrl must be a valid https:// URL`);
  }
  if (owner.profileUrl !== undefined && !isValidHttpsUrl(owner.profileUrl)) {
    errors.push(`${ctx}: owner.profileUrl must be a valid https:// URL`);
  }
}

function checkInstallSpec(install, kind, errors, ctx) {
  if (!isPlainObject(install)) {
    errors.push(`${ctx}: install must be an object`);
    return;
  }
  if (kind === 'loader') {
    if (install.layout !== 'game-root-allowlist') {
      errors.push(`${ctx}: loader install.layout must be "game-root-allowlist"`);
    }
    if (!Array.isArray(install.allowlist) || install.allowlist.length === 0) {
      errors.push(`${ctx}: loader install.allowlist must be a non-empty array`);
    } else {
      for (let i = 0; i < install.allowlist.length; i++) {
        if (!isSafeRelativePath(install.allowlist[i], { allowWildcardSuffix: true })) {
          errors.push(`${ctx}: install.allowlist[${i}] "${install.allowlist[i]}" is unsafe or invalid`);
        }
      }
    }
    if (install.entryDll !== undefined && !isSafePureDllFilename(install.entryDll)) {
      errors.push(`${ctx}: install.entryDll "${install.entryDll}" must be a pure .dll filename`);
    }
    return;
  }

  if (install.layout !== 'plugins-root') {
    errors.push(`${ctx}: ${kind} install.layout must be "plugins-root"`);
  }
  if (kind === 'component') {
    if (install.entryDll !== undefined && install.entryDll !== '' && !isSafePureDllFilename(install.entryDll)) {
      errors.push(`${ctx}: component install.entryDll "${install.entryDll}" must be a pure .dll filename without path separators`);
    }
  } else if (!isSafePureDllFilename(install.entryDll)) {
    errors.push(`${ctx}: install.entryDll "${install.entryDll}" must be a non-empty pure .dll filename without path separators`);
  }
  if (install.auxiliaryDlls !== undefined) {
    if (!Array.isArray(install.auxiliaryDlls)) {
      errors.push(`${ctx}: install.auxiliaryDlls must be an array`);
    } else {
      for (let i = 0; i < install.auxiliaryDlls.length; i++) {
        const dll = install.auxiliaryDlls[i];
        if (!isSafePureDllFilename(dll)) {
          errors.push(`${ctx}: install.auxiliaryDlls[${i}] "${dll}" must be a pure .dll filename without path separators`);
        } else if (typeof install.entryDll === 'string' && dll.toLowerCase() === install.entryDll.toLowerCase()) {
          errors.push(`${ctx}: install.auxiliaryDlls[${i}] cannot duplicate entryDll "${dll}"`);
        }
      }
    }
  }
  if (install.preservePaths !== undefined) {
    if (!Array.isArray(install.preservePaths)) {
      errors.push(`${ctx}: install.preservePaths must be an array`);
    } else {
      for (let i = 0; i < install.preservePaths.length; i++) {
        if (!isSafeRelativePath(install.preservePaths[i])) {
          errors.push(`${ctx}: install.preservePaths[${i}] "${install.preservePaths[i]}" is unsafe or invalid`);
        }
      }
    }
  }
}

export function validatePluginManifest(manifest, sourceLabel = 'gakuloader-plugin.json') {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return [`${sourceLabel}: manifest root must be a JSON object`];
  }
  if (manifest.schema !== 'gakuloader-plugin/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-plugin/1"`);
  }
  if (!isValidPluginId(manifest.id)) {
    errors.push(`${sourceLabel}: id "${manifest.id}" must match ${PLUGIN_ID_RE}`);
  }
  if (!VALID_KINDS.has(manifest.kind)) {
    errors.push(`${sourceLabel}: kind "${manifest.kind}" must be plugin|system-plugin|loader|component`);
  }
  if (typeof manifest.systemPlugin !== 'boolean') {
    errors.push(`${sourceLabel}: systemPlugin must be a boolean`);
  } else if (manifest.kind === 'system-plugin' && !manifest.systemPlugin) {
    errors.push(`${sourceLabel}: systemPlugin must be true when kind is "system-plugin"`);
  } else if ((manifest.kind === 'plugin' || manifest.kind === 'loader' || manifest.kind === 'component') && manifest.systemPlugin) {
    errors.push(`${sourceLabel}: systemPlugin must be false when kind is "${manifest.kind}"`);
  }
  if (!isNonEmptyString(manifest.name)) {
    errors.push(`${sourceLabel}: name must be a non-empty string`);
  }
  if (!isNonEmptyString(manifest.summary)) {
    errors.push(`${sourceLabel}: summary must be a non-empty string`);
  }
  if (manifest.version !== undefined && !isValidSemVer(manifest.version)) {
    errors.push(`${sourceLabel}: version "${manifest.version}" is not valid SemVer 2.0.0`);
  }
  checkLocalizedMap(manifest.localizedNames, 'localizedNames', errors, sourceLabel);
  checkLocalizedMap(manifest.localizedSummaries, 'localizedSummaries', errors, sourceLabel);
  checkLocalizedPathMap(manifest.localizedReadmes, 'localizedReadmes', errors, sourceLabel);
  checkStringArray(manifest.authors, 'authors', errors, sourceLabel, { requiredNonEmpty: true });
  checkStringArray(manifest.maintainers, 'maintainers', errors, sourceLabel);
  if (!isNonEmptyString(manifest.license)) {
    errors.push(`${sourceLabel}: license must be a non-empty string`);
  }
  checkStringArray(manifest.categories, 'categories', errors, sourceLabel);
  checkStringArray(manifest.tags, 'tags', errors, sourceLabel);

  if (manifest.icon !== undefined) {
    if (!isSafeRelativePath(manifest.icon) && !isValidHttpsUrl(manifest.icon)) {
      errors.push(`${sourceLabel}: icon "${manifest.icon}" must be a safe relative path or https:// URL`);
    }
  }
  if (manifest.iconDark !== undefined) {
    if (!isSafeRelativePath(manifest.iconDark) && !isValidHttpsUrl(manifest.iconDark)) {
      errors.push(`${sourceLabel}: iconDark "${manifest.iconDark}" must be a safe relative path or https:// URL`);
    }
  }

  if (!isPlainObject(manifest.links)) {
    errors.push(`${sourceLabel}: links must be an object`);
  } else {
    if (!isValidHttpsUrl(manifest.links.repository)) {
      errors.push(`${sourceLabel}: links.repository must be a valid https:// URL`);
    }
    for (const optLink of ['issues', 'homepage', 'releases']) {
      if (manifest.links[optLink] !== undefined && !isValidHttpsUrl(manifest.links[optLink])) {
        errors.push(`${sourceLabel}: links.${optLink} must be a valid https:// URL`);
      }
    }
  }

  checkCompatibility(manifest.compatibility, errors, sourceLabel);
  checkPermissions(manifest.permissions, errors, sourceLabel);
  checkDependencies(manifest.dependencies, manifest.id, errors, sourceLabel);
  checkConflicts(manifest.conflicts, manifest.id, errors, sourceLabel);
  checkReleaseSpec(manifest.release, errors, sourceLabel);
  checkInstallSpec(manifest.install, manifest.kind, errors, sourceLabel);
  checkUpstream(manifest.upstream, errors, sourceLabel);
  if (manifest.defaultBranch !== undefined && !isNonEmptyString(manifest.defaultBranch)) {
    errors.push(`${sourceLabel}: defaultBranch must be a non-empty string`);
  }
  if (manifest.updatedAt !== undefined && !isValidIsoTimestamp(manifest.updatedAt)) {
    errors.push(`${sourceLabel}: updatedAt "${manifest.updatedAt}" must be ISO-8601`);
  }
  if (manifest.distributionChannel !== undefined && !VALID_DISTRIBUTION_CHANNELS.has(manifest.distributionChannel)) {
    errors.push(`${sourceLabel}: distributionChannel "${manifest.distributionChannel}" must be community|author`);
  }

  return errors;
}

function validateLatestReleaseRecord(latest, errors, ctx, { requireShaWhenPresent = false, allowMissingAsset = false } = {}) {
  if (latest === undefined || latest === null) return;
  if (!isPlainObject(latest)) {
    errors.push(`${ctx}: latest must be null or an object`);
    return;
  }
  if (!isNonEmptyString(latest.version)) {
    errors.push(`${ctx}: latest.version "${latest.version}" must be a non-empty string`);
  }
  if (!isNonEmptyString(latest.tag)) {
    errors.push(`${ctx}: latest.tag must be a non-empty string`);
  }
  if (latest.prerelease !== undefined && typeof latest.prerelease !== 'boolean') {
    errors.push(`${ctx}: latest.prerelease must be a boolean`);
  }
  if (latest.effectivePrerelease !== undefined && typeof latest.effectivePrerelease !== 'boolean') {
    errors.push(`${ctx}: latest.effectivePrerelease must be a boolean`);
  }
  if (latest.channel !== undefined && (!isNonEmptyString(latest.channel) || !CHANNEL_ID_RE.test(latest.channel))) {
    errors.push(`${ctx}: latest.channel "${latest.channel}" must match ${CHANNEL_ID_RE}`);
  }
  if (latest.targetCommitish !== undefined && latest.targetCommitish !== null && !isNonEmptyString(latest.targetCommitish)) {
    errors.push(`${ctx}: latest.targetCommitish must be a non-empty string`);
  }
  if (latest.withdrawn !== undefined && typeof latest.withdrawn !== 'boolean') {
    errors.push(`${ctx}: latest.withdrawn must be a boolean`);
  }
  if (latest.withdrawnReason !== undefined && !isNonEmptyString(latest.withdrawnReason)) {
    errors.push(`${ctx}: latest.withdrawnReason must be a non-empty string`);
  }
  if (latest.assetKind !== undefined && !VALID_ASSET_KINDS.has(latest.assetKind)) {
    errors.push(`${ctx}: latest.assetKind "${latest.assetKind}" must be "zip" or "dll"`);
  }
  if (latest.heuristicAsset !== undefined && typeof latest.heuristicAsset !== 'boolean') {
    errors.push(`${ctx}: latest.heuristicAsset must be a boolean`);
  }
  if (latest.releaseTitle !== undefined && typeof latest.releaseTitle !== 'string') {
    errors.push(`${ctx}: latest.releaseTitle must be a string`);
  }
  if (!isValidIsoTimestamp(latest.publishedAt)) {
    errors.push(`${ctx}: latest.publishedAt "${latest.publishedAt}" must be ISO-8601`);
  }
  const canOmitAsset = allowMissingAsset && latest.withdrawn === true;
  if (latest.assetName !== undefined && latest.assetName !== null && !isSafeAssetFilenameOrPattern(latest.assetName)) {
    errors.push(`${ctx}: latest.assetName "${latest.assetName}" is invalid`);
  }
  if (latest.downloadUrl !== undefined && latest.downloadUrl !== null) {
    if (!isValidHttpsUrl(latest.downloadUrl)) {
      errors.push(`${ctx}: latest.downloadUrl must be a valid https:// URL`);
    }
  } else if (!canOmitAsset) {
    errors.push(`${ctx}: latest.downloadUrl must be a valid https:// URL`);
  }
  if (latest.sizeBytes !== undefined && (!Number.isInteger(latest.sizeBytes) || latest.sizeBytes < 0)) {
    errors.push(`${ctx}: latest.sizeBytes must be a non-negative integer`);
  }
  if (latest.sha256 !== undefined && latest.sha256 !== null) {
    if (typeof latest.sha256 !== 'string' || !SHA256_RE.test(latest.sha256)) {
      errors.push(`${ctx}: latest.sha256 must be a 64-char hex string`);
    }
  } else if (requireShaWhenPresent && !canOmitAsset) {
    errors.push(`${ctx}: latest.sha256 is required when latest is non-null`);
  }
  for (const urlField of ['checksumAssetUrl', 'checksumUrl']) {
    if (latest[urlField] !== undefined && latest[urlField] !== null && !isValidHttpsUrl(latest[urlField])) {
      errors.push(`${ctx}: latest.${urlField} must be a valid https:// URL`);
    }
  }
  if (latest.minLoaderVersion !== undefined && !isValidSemVerRange(latest.minLoaderVersion)) {
    errors.push(`${ctx}: latest.minLoaderVersion "${latest.minLoaderVersion}" is not a valid SemVer or range`);
  }
  if (latest.abiVersion !== undefined && (!Number.isInteger(latest.abiVersion) || latest.abiVersion < 1)) {
    errors.push(`${ctx}: latest.abiVersion must be an integer >= 1`);
  }
  if (latest.entryDllSha256 !== undefined && latest.entryDllSha256 !== null) {
    if (typeof latest.entryDllSha256 !== 'string' || !SHA256_RE.test(latest.entryDllSha256)) {
      errors.push(`${ctx}: latest.entryDllSha256 must be a 64-char hex string`);
    }
  }
  if (latest.entryDllName !== undefined && latest.entryDllName !== null && !isSafePureDllFilename(latest.entryDllName)) {
    errors.push(`${ctx}: latest.entryDllName "${latest.entryDllName}" must be a pure .dll filename`);
  }
}

export function validateRegistryFeed(data, expectedFeed, sourceLabel = `${expectedFeed}.json`) {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-registry/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-registry/1"`);
  }
  if (data.feed !== expectedFeed) {
    errors.push(`${sourceLabel}: feed must be "${expectedFeed}"`);
  }
  if (!isValidIsoTimestamp(data.updatedAt)) {
    errors.push(`${sourceLabel}: updatedAt must be a valid ISO-8601 timestamp`);
  }
  if (!Array.isArray(data.packages)) {
    errors.push(`${sourceLabel}: packages must be an array`);
    return errors;
  }
  const seenIds = new Set();
  for (let i = 0; i < data.packages.length; i++) {
    const pkg = data.packages[i];
    const ctx = `${sourceLabel}.packages[${i}]`;
    if (!isPlainObject(pkg)) {
      errors.push(`${ctx}: must be an object`);
      continue;
    }
    if (!isValidPluginId(pkg.id)) {
      errors.push(`${ctx}: id "${pkg.id}" is invalid`);
    } else if (seenIds.has(pkg.id)) {
      errors.push(`${ctx}: duplicate package id "${pkg.id}"`);
    } else {
      seenIds.add(pkg.id);
    }
    if (!VALID_KINDS.has(pkg.kind)) {
      errors.push(`${ctx}: kind "${pkg.kind}" is invalid`);
    }
    if (typeof pkg.systemPlugin !== 'boolean') {
      errors.push(`${ctx}: systemPlugin must be a boolean`);
    } else if (pkg.kind === 'system-plugin' && !pkg.systemPlugin) {
      errors.push(`${ctx}: systemPlugin must be true for system-plugin`);
    } else if ((pkg.kind === 'plugin' || pkg.kind === 'loader' || pkg.kind === 'component') && pkg.systemPlugin) {
      errors.push(`${ctx}: systemPlugin must be false for ${pkg.kind}`);
    }
    if (!isNonEmptyString(pkg.name)) errors.push(`${ctx}: name is required`);
    if (!isNonEmptyString(pkg.summary)) errors.push(`${ctx}: summary is required`);
    checkLocalizedMap(pkg.localizedNames, 'localizedNames', errors, ctx);
    checkLocalizedMap(pkg.localizedSummaries, 'localizedSummaries', errors, ctx);
    checkLocalizedPathMap(pkg.localizedReadmes, 'localizedReadmes', errors, ctx);
    checkStringArray(pkg.authors, 'authors', errors, ctx, { requiredNonEmpty: true });
    checkStringArray(pkg.maintainers, 'maintainers', errors, ctx);
    if (!isNonEmptyString(pkg.license)) errors.push(`${ctx}: license is required`);
    checkStringArray(pkg.categories, 'categories', errors, ctx);
    checkStringArray(pkg.tags, 'tags', errors, ctx);
    if (pkg.icon !== undefined) {
      if (!isSafeRelativePath(pkg.icon) && !isValidHttpsUrl(pkg.icon)) {
        errors.push(`${ctx}: icon "${pkg.icon}" must be a safe relative path or https:// URL`);
      }
    }
    if (pkg.iconDark !== undefined) {
      if (!isSafeRelativePath(pkg.iconDark) && !isValidHttpsUrl(pkg.iconDark)) {
        errors.push(`${ctx}: iconDark "${pkg.iconDark}" must be a safe relative path or https:// URL`);
      }
    }
    if (!isValidHttpsUrl(pkg.repository)) errors.push(`${ctx}: repository must be an https:// URL`);
    if (!isValidHttpsUrl(pkg.manifestUrl)) errors.push(`${ctx}: manifestUrl must be an https:// URL`);
    if (expectedFeed === 'curated' && pkg.verifiedAt !== undefined && !isValidIsoTimestamp(pkg.verifiedAt)) {
      errors.push(`${ctx}: verifiedAt must be a valid ISO-8601 timestamp`);
    }
    if (pkg.addedAt !== undefined && !isValidIsoTimestamp(pkg.addedAt)) {
      errors.push(`${ctx}: addedAt must be a valid ISO-8601 timestamp`);
    }
    if (pkg.updatedAt !== undefined && !isValidIsoTimestamp(pkg.updatedAt)) {
      errors.push(`${ctx}: updatedAt must be a valid ISO-8601 timestamp`);
    }
    if (pkg.defaultBranch !== undefined && !isNonEmptyString(pkg.defaultBranch)) {
      errors.push(`${ctx}: defaultBranch must be a non-empty string`);
    }
    if (pkg.distributionChannel !== undefined && !VALID_DISTRIBUTION_CHANNELS.has(pkg.distributionChannel)) {
      errors.push(`${ctx}: distributionChannel "${pkg.distributionChannel}" must be community|author`);
    }
    if (pkg.reviewStatus !== undefined && !VALID_REVIEW_STATUSES.has(pkg.reviewStatus)) {
      errors.push(`${ctx}: reviewStatus "${pkg.reviewStatus}" must be reviewed|unreviewed`);
    }
    checkUpstream(pkg.upstream, errors, ctx);
    checkOwnerProfile(pkg.owner, errors, ctx);
    checkCompatibility(pkg.compatibility, errors, ctx);
    checkDependencies(pkg.dependencies, pkg.id, errors, ctx);
    checkConflicts(pkg.conflicts, pkg.id, errors, ctx);
    checkReleaseSpec(pkg.release, errors, ctx);
    checkInstallSpec(pkg.install, pkg.kind, errors, ctx);
    validateLatestReleaseRecord(pkg.latest, errors, ctx, { requireShaWhenPresent: expectedFeed === 'curated' });
  }
  return errors;
}

export function validateWithdrawnFeed(data, sourceLabel = 'withdrawn.json') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-registry/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-registry/1"`);
  }
  if (data.feed !== 'withdrawn') {
    errors.push(`${sourceLabel}: feed must be "withdrawn"`);
  }
  if (!isValidIsoTimestamp(data.updatedAt)) {
    errors.push(`${sourceLabel}: updatedAt must be a valid ISO-8601 timestamp`);
  }
  if (data.expiresAt !== undefined && !isValidIsoTimestamp(data.expiresAt)) {
    errors.push(`${sourceLabel}: expiresAt must be a valid ISO-8601 timestamp`);
  }
  if (!Array.isArray(data.entries)) {
    errors.push(`${sourceLabel}: entries must be an array`);
    return errors;
  }
  const seenIds = new Set();
  for (let i = 0; i < data.entries.length; i++) {
    const entry = data.entries[i];
    const ctx = `${sourceLabel}.entries[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${ctx}: must be an object`);
      continue;
    }
    if (!isValidPluginId(entry.id)) {
      errors.push(`${ctx}: id "${entry.id}" is invalid`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`${ctx}: duplicate id "${entry.id}"`);
    } else {
      seenIds.add(entry.id);
    }
    if (!VALID_WITHDRAWN_SEVERITIES.has(entry.severity)) {
      errors.push(`${ctx}: severity "${entry.severity}" must be critical|high|deprecated|migrated`);
    }
    if (!isNonEmptyString(entry.reason)) {
      errors.push(`${ctx}: reason must be a non-empty string`);
    }
    checkLocalizedMap(entry.localizedReasons, 'localizedReasons', errors, ctx);
    if (!isValidIsoTimestamp(entry.withdrawnAt)) {
      errors.push(`${ctx}: withdrawnAt must be a valid ISO-8601 timestamp`);
    }
    if (entry.repository !== undefined && !isValidHttpsUrl(entry.repository)) {
      errors.push(`${ctx}: repository must be a valid https:// URL`);
    }
    if (entry.affectedVersions !== undefined && !isValidSemVerRange(entry.affectedVersions)) {
      errors.push(`${ctx}: affectedVersions "${entry.affectedVersions}" is not a valid SemVer range`);
    }
    if (entry.replacementId !== undefined) {
      if (!isValidPluginId(entry.replacementId)) {
        errors.push(`${ctx}: replacementId "${entry.replacementId}" is invalid`);
      } else if (entry.replacementId === entry.id) {
        errors.push(`${ctx}: replacementId cannot equal id "${entry.id}"`);
      }
    }
    if (entry.forceDisable !== undefined && typeof entry.forceDisable !== 'boolean') {
      errors.push(`${ctx}: forceDisable must be a boolean`);
    }
    if (entry.minSafeVersion !== undefined && !isValidSemVer(entry.minSafeVersion)) {
      errors.push(`${ctx}: minSafeVersion "${entry.minSafeVersion}" is not valid SemVer 2.0.0`);
    }
  }
  return errors;
}

export function validateCompatibilityFeed(data, sourceLabel = 'compatibility.json') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-compatibility/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-compatibility/1"`);
  }
  if (!isValidIsoTimestamp(data.updatedAt)) {
    errors.push(`${sourceLabel}: updatedAt must be a valid ISO-8601 timestamp`);
  }
  if (!Array.isArray(data.entries)) {
    errors.push(`${sourceLabel}: entries must be an array`);
    return errors;
  }
  const seenIds = new Set();
  for (let i = 0; i < data.entries.length; i++) {
    const entry = data.entries[i];
    const ctx = `${sourceLabel}.entries[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${ctx}: must be an object`);
      continue;
    }
    if (!isValidPluginId(entry.id)) {
      errors.push(`${ctx}: id "${entry.id}" is invalid`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`${ctx}: duplicate id "${entry.id}"`);
    } else {
      seenIds.add(entry.id);
    }
    if (entry.status !== undefined && !VALID_COMPAT_STATUSES.has(entry.status)) {
      errors.push(`${ctx}: status "${entry.status}" must be compatible|conflict`);
    }
    if (entry.minLoaderVersion !== undefined && !isValidSemVerRange(entry.minLoaderVersion)) {
      errors.push(`${ctx}: minLoaderVersion "${entry.minLoaderVersion}" is not a valid SemVer or range`);
    }
    if (entry.abiVersion !== undefined && (!Number.isInteger(entry.abiVersion) || entry.abiVersion < 1)) {
      errors.push(`${ctx}: abiVersion must be an integer >= 1`);
    }
    checkConflicts(entry.conflicts, entry.id, errors, ctx);
    if (entry.note !== undefined && !isNonEmptyString(entry.note)) {
      errors.push(`${ctx}: note must be a non-empty string`);
    }
    checkLocalizedMap(entry.localizedNotes, 'localizedNotes', errors, ctx);
  }
  return errors;
}

export function validateRegistryCrossChecks(official, curated, withdrawn) {
  const errors = [];
  const officialIds = new Set((official?.packages ?? []).map((p) => p?.id).filter(Boolean));
  const curatedIds = new Set((curated?.packages ?? []).map((p) => p?.id).filter(Boolean));

  for (const id of curatedIds) {
    if (officialIds.has(id)) {
      errors.push(`cross-check: id "${id}" appears in both official.json and curated.json`);
    }
  }

  for (const entry of withdrawn?.entries ?? []) {
    if (!entry || !entry.id) continue;
    const allVersionsWithdrawn = entry.affectedVersions === undefined || entry.affectedVersions.trim() === '*';
    if (allVersionsWithdrawn && (officialIds.has(entry.id) || curatedIds.has(entry.id))) {
      errors.push(`cross-check: withdrawn id "${entry.id}" (affectedVersions=${entry.affectedVersions ?? '*'}) must not remain active in official.json or curated.json`);
    }
  }
  return errors;
}

function validateChannelSummaryList(channels, errors, ctx) {
  if (!Array.isArray(channels)) {
    errors.push(`${ctx}: channels must be an array`);
    return;
  }
  const seenChannels = new Set();
  for (let cIdx = 0; cIdx < channels.length; cIdx++) {
    const ch = channels[cIdx];
    const chCtx = `${ctx}.channels[${cIdx}]`;
    if (!isPlainObject(ch)) {
      errors.push(`${chCtx}: must be an object`);
      continue;
    }
    if (!isNonEmptyString(ch.id) || !CHANNEL_ID_RE.test(ch.id)) {
      errors.push(`${chCtx}: id "${ch.id}" must match ${CHANNEL_ID_RE}`);
    } else if (seenChannels.has(ch.id.toLowerCase())) {
      errors.push(`${chCtx}: duplicate channel id "${ch.id}"`);
    } else {
      seenChannels.add(ch.id.toLowerCase());
    }
    if (ch.branch !== undefined && ch.branch !== null && !isNonEmptyString(ch.branch)) {
      errors.push(`${chCtx}: branch must be null or a non-empty string`);
    }
    if (!VALID_CHANNEL_SOURCES.has(ch.source)) {
      errors.push(`${chCtx}: source "${ch.source}" must be explicit|branch|fallback`);
    }
    if (ch.label !== undefined && !isNonEmptyString(ch.label)) {
      errors.push(`${chCtx}: label must be a non-empty string`);
    }
    checkLocalizedMap(ch.labels, 'labels', errors, chCtx);
    if (ch.defaultIncludePrerelease !== undefined && typeof ch.defaultIncludePrerelease !== 'boolean') {
      errors.push(`${chCtx}: defaultIncludePrerelease must be a boolean`);
    }
    if (ch.hidden !== undefined && typeof ch.hidden !== 'boolean') {
      errors.push(`${chCtx}: hidden must be a boolean`);
    }
    if (ch.archived !== undefined && typeof ch.archived !== 'boolean') {
      errors.push(`${chCtx}: archived must be a boolean`);
    }
    if (ch.latestStable !== undefined) {
      validateLatestReleaseRecord(ch.latestStable, errors, `${chCtx}.latestStable`, { requireShaWhenPresent: false });
    }
    if (ch.latestPrerelease !== undefined) {
      validateLatestReleaseRecord(ch.latestPrerelease, errors, `${chCtx}.latestPrerelease`, { requireShaWhenPresent: false });
    }
  }
}

function validateReleaseList(releases, errors, ctx) {
  if (!Array.isArray(releases)) {
    errors.push(`${ctx}: releases must be an array`);
    return;
  }
  for (let rIdx = 0; rIdx < releases.length; rIdx++) {
    validateLatestReleaseRecord(releases[rIdx], errors, `${ctx}.releases[${rIdx}]`, {
      requireShaWhenPresent: false,
      allowMissingAsset: true,
    });
  }
}

export function validateTaggedSnapshot(data, sourceLabel = 'tagged.json') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-tagged/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-tagged/1"`);
  }
  if (!isValidIsoTimestamp(data.generatedAt)) {
    errors.push(`${sourceLabel}: generatedAt must be a valid ISO-8601 timestamp`);
  }
  checkStringArray(data.topics, 'topics', errors, sourceLabel, { requiredNonEmpty: true });
  if (!Array.isArray(data.repositories)) {
    errors.push(`${sourceLabel}: repositories must be an array`);
    return errors;
  }
  const seenRepos = new Set();
  for (let i = 0; i < data.repositories.length; i++) {
    const repo = data.repositories[i];
    const ctx = `${sourceLabel}.repositories[${i}]`;
    if (!isPlainObject(repo)) {
      errors.push(`${ctx}: must be an object`);
      continue;
    }
    if (!isNonEmptyString(repo.fullName) || !repo.fullName.includes('/')) {
      errors.push(`${ctx}: fullName "${repo.fullName}" must be "owner/repo"`);
    } else if (seenRepos.has(repo.fullName.toLowerCase())) {
      errors.push(`${ctx}: duplicate repository "${repo.fullName}"`);
    } else {
      seenRepos.add(repo.fullName.toLowerCase());
    }
    if (!isValidHttpsUrl(repo.repositoryUrl)) {
      errors.push(`${ctx}: repositoryUrl must be a valid https:// URL`);
    }
    if (!isNonEmptyString(repo.defaultBranch)) {
      errors.push(`${ctx}: defaultBranch is required`);
    }
    checkStringArray(repo.topics, 'topics', errors, ctx, { requiredNonEmpty: true });
    if (!Number.isInteger(repo.stars) || repo.stars < 0) {
      errors.push(`${ctx}: stars must be a non-negative integer`);
    }
    if (!isValidIsoTimestamp(repo.pushedAt)) {
      errors.push(`${ctx}: pushedAt must be a valid ISO-8601 timestamp`);
    }
    if (repo.addedAt !== undefined && !isValidIsoTimestamp(repo.addedAt)) {
      errors.push(`${ctx}: addedAt must be a valid ISO-8601 timestamp`);
    }
    checkOwnerProfile(repo.owner, errors, ctx);
    if (repo.manifestSha256 !== undefined && (typeof repo.manifestSha256 !== 'string' || !SHA256_RE.test(repo.manifestSha256))) {
      errors.push(`${ctx}: manifestSha256 must be a 64-char hex string`);
    }
    errors.push(...validatePluginManifest(repo.manifest, `${ctx}.manifest`));
    if (repo.branches !== undefined) {
      checkStringArray(repo.branches, 'branches', errors, ctx);
    }
    if (repo.defaultChannel !== undefined && (!isNonEmptyString(repo.defaultChannel) || !CHANNEL_ID_RE.test(repo.defaultChannel))) {
      errors.push(`${ctx}: defaultChannel "${repo.defaultChannel}" must match ${CHANNEL_ID_RE}`);
    }
    if (repo.channels !== undefined) {
      validateChannelSummaryList(repo.channels, errors, ctx);
    }
    if (repo.releases !== undefined) {
      validateReleaseList(repo.releases, errors, ctx);
    }
    validateLatestReleaseRecord(repo.latestRelease, errors, ctx, { requireShaWhenPresent: false });
    if (repo.latestPrerelease !== undefined) {
      validateLatestReleaseRecord(repo.latestPrerelease, errors, `${ctx}.latestPrerelease`, { requireShaWhenPresent: false });
    }
  }
  return errors;
}

export function validateDiscoveredSnapshot(data, sourceLabel = 'discovered') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-discovered/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-discovered/1"`);
  }
  if (!isValidIsoTimestamp(data.generatedAt)) {
    errors.push(`${sourceLabel}: generatedAt must be a valid ISO-8601 timestamp`);
  }
  if (data.sourceUrl !== undefined && !isValidHttpsUrl(data.sourceUrl)) {
    errors.push(`${sourceLabel}: sourceUrl must be a valid https:// URL`);
  }
  if (!Array.isArray(data.repositories)) {
    errors.push(`${sourceLabel}: repositories must be an array`);
    return errors;
  }
  const seenRepos = new Set();
  for (let i = 0; i < data.repositories.length; i++) {
    const repo = data.repositories[i];
    const ctx = `${sourceLabel}.repositories[${i}]`;
    if (!isPlainObject(repo)) {
      errors.push(`${ctx}: must be an object`);
      continue;
    }
    if (!isNonEmptyString(repo.fullName) || !repo.fullName.includes('/')) {
      errors.push(`${ctx}: fullName "${repo.fullName}" must be "owner/repo"`);
    } else if (seenRepos.has(repo.fullName.toLowerCase())) {
      errors.push(`${ctx}: duplicate repository "${repo.fullName}"`);
    } else {
      seenRepos.add(repo.fullName.toLowerCase());
    }
    if (!isValidHttpsUrl(repo.repositoryUrl)) {
      errors.push(`${ctx}: repositoryUrl must be a valid https:// URL`);
    }
    if (!isNonEmptyString(repo.defaultBranch)) {
      errors.push(`${ctx}: defaultBranch is required`);
    }
    if (repo.description !== null && repo.description !== undefined && typeof repo.description !== 'string') {
      errors.push(`${ctx}: description must be null or a string`);
    }
    if (repo.summaryFromReadme !== null && repo.summaryFromReadme !== undefined && typeof repo.summaryFromReadme !== 'string') {
      errors.push(`${ctx}: summaryFromReadme must be null or a string`);
    }
    if (!Number.isInteger(repo.stars) || repo.stars < 0) {
      errors.push(`${ctx}: stars must be a non-negative integer`);
    }
    if (!isValidIsoTimestamp(repo.pushedAt)) {
      errors.push(`${ctx}: pushedAt must be a valid ISO-8601 timestamp`);
    }
    checkStringArray(repo.branches, 'branches', errors, ctx);
    if (!isNonEmptyString(repo.defaultChannel) || !CHANNEL_ID_RE.test(repo.defaultChannel)) {
      errors.push(`${ctx}: defaultChannel "${repo.defaultChannel}" must match ${CHANNEL_ID_RE}`);
    }
    if (typeof repo.hasPluginManifest !== 'boolean') {
      errors.push(`${ctx}: hasPluginManifest must be a boolean`);
    }
    if (typeof repo.hasPublishedRelease !== 'boolean') {
      errors.push(`${ctx}: hasPublishedRelease must be a boolean`);
    }
    checkOwnerProfile(repo.owner, errors, ctx);
    checkUpstream(repo.upstream, errors, ctx);
    if (repo.modDirectory !== undefined) {
      if (!isPlainObject(repo.modDirectory)) {
        errors.push(`${ctx}: modDirectory must be an object`);
      } else {
        if (!isNonEmptyString(repo.modDirectory.name)) {
          errors.push(`${ctx}.modDirectory: name must be a non-empty string`);
        }
        if (repo.modDirectory.description !== undefined && typeof repo.modDirectory.description !== 'string') {
          errors.push(`${ctx}.modDirectory: description must be a string`);
        }
        if (repo.modDirectory.section !== undefined && typeof repo.modDirectory.section !== 'string') {
          errors.push(`${ctx}.modDirectory: section must be a string`);
        }
        if (repo.modDirectory.relationHint !== undefined && typeof repo.modDirectory.relationHint !== 'string') {
          errors.push(`${ctx}.modDirectory: relationHint must be a string`);
        }
        if (repo.modDirectory.updatedDate !== undefined && typeof repo.modDirectory.updatedDate !== 'string') {
          errors.push(`${ctx}.modDirectory: updatedDate must be a string`);
        }
        if (repo.modDirectory.hasGakuLoaderHint !== undefined && typeof repo.modDirectory.hasGakuLoaderHint !== 'boolean') {
          errors.push(`${ctx}.modDirectory: hasGakuLoaderHint must be a boolean`);
        }
      }
    }
    validateChannelSummaryList(repo.channels, errors, ctx);
    validateReleaseList(repo.releases, errors, ctx);
  }
  return errors;
}

export function validateBundleSnapshot(data, sourceLabel = 'bundle.json') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-bundle/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-bundle/1"`);
  }
  if (!isValidIsoTimestamp(data.generatedAt)) {
    errors.push(`${sourceLabel}: generatedAt must be a valid ISO-8601 timestamp`);
  }
  if (data.official !== undefined) {
    errors.push(...validateRegistryFeed(data.official, 'official', `${sourceLabel}.official`));
  }
  if (data.curated !== undefined) {
    errors.push(...validateRegistryFeed(data.curated, 'curated', `${sourceLabel}.curated`));
  }
  if (data.withdrawn !== undefined) {
    errors.push(...validateWithdrawnFeed(data.withdrawn, `${sourceLabel}.withdrawn`));
  }
  if (data.compatibility !== undefined) {
    errors.push(...validateCompatibilityFeed(data.compatibility, `${sourceLabel}.compatibility`));
  }
  errors.push(...validateTaggedSnapshot(data.tagged, `${sourceLabel}.tagged`));
  errors.push(...validateDiscoveredSnapshot(data.discovered, `${sourceLabel}.discovered`));

  if (!isPlainObject(data.curatedHydrated) || !isPlainObject(data.curatedHydrated.repositories)) {
    errors.push(`${sourceLabel}: curatedHydrated.repositories must be an object`);
  } else {
    for (const [key, entry] of Object.entries(data.curatedHydrated.repositories)) {
      const ctx = `${sourceLabel}.curatedHydrated.repositories[${JSON.stringify(key)}]`;
      if (!isNonEmptyString(key) || !key.includes('/') || key !== key.toLowerCase()) {
        errors.push(`${ctx}: key must be a lowercased "owner/repo" string`);
      }
      if (!isPlainObject(entry)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      checkStringArray(entry.branches, 'branches', errors, ctx);
      if (!isNonEmptyString(entry.defaultChannel) || !CHANNEL_ID_RE.test(entry.defaultChannel)) {
        errors.push(`${ctx}: defaultChannel "${entry.defaultChannel}" must match ${CHANNEL_ID_RE}`);
      }
      if (typeof entry.hasPublishedRelease !== 'boolean') {
        errors.push(`${ctx}: hasPublishedRelease must be a boolean`);
      }
      validateChannelSummaryList(entry.channels, errors, ctx);
      validateReleaseList(entry.releases, errors, ctx);
    }
  }

  if (data.icons !== undefined) {
    if (!isPlainObject(data.icons)) {
      errors.push(`${sourceLabel}: icons must be an object`);
    } else {
      for (const [iconUrl, dataUrl] of Object.entries(data.icons)) {
        const ctx = `${sourceLabel}.icons[${JSON.stringify(iconUrl)}]`;
        if (!isValidHttpsUrl(iconUrl)) {
          errors.push(`${ctx}: key must be a valid https:// URL`);
        }
        if (typeof dataUrl !== 'string' || !ICON_DATA_URL_RE.test(dataUrl)) {
          errors.push(`${ctx}: value must be a valid base64 image data URL`);
        }
      }
    }
  }

  if (data.dllHashes !== undefined) {
    if (!isPlainObject(data.dllHashes)) {
      errors.push(`${sourceLabel}: dllHashes must be an object`);
    } else {
      for (const [hash, entry] of Object.entries(data.dllHashes)) {
        const ctx = `${sourceLabel}.dllHashes[${JSON.stringify(hash)}]`;
        if (!LOWER_SHA256_RE.test(hash)) {
          errors.push(`${ctx}: key must be a lowercase 64-char hex SHA-256`);
        }
        if (!isPlainObject(entry)) {
          errors.push(`${ctx}: must be an object`);
          continue;
        }
        if (entry.id !== undefined && entry.id !== null && !isValidPluginId(entry.id)) {
          errors.push(`${ctx}: id "${entry.id}" is invalid`);
        }
        if (!isNonEmptyString(entry.repoFullName) || !entry.repoFullName.includes('/')) {
          errors.push(`${ctx}: repoFullName "${entry.repoFullName}" must be "owner/repo"`);
        }
        if (!isNonEmptyString(entry.channel) || !CHANNEL_ID_RE.test(entry.channel)) {
          errors.push(`${ctx}: channel "${entry.channel}" must match ${CHANNEL_ID_RE}`);
        }
        if (!isNonEmptyString(entry.tag)) {
          errors.push(`${ctx}: tag must be a non-empty string`);
        }
        if (!isNonEmptyString(entry.version)) {
          errors.push(`${ctx}: version must be a non-empty string`);
        }
        if (!isSafeAssetFilenameOrPattern(entry.assetName)) {
          errors.push(`${ctx}: assetName "${entry.assetName}" is invalid`);
        }
        if (!isSafePureDllFilename(entry.dllName)) {
          errors.push(`${ctx}: dllName "${entry.dllName}" must be a pure .dll filename`);
        }
      }
    }
  }
  return errors;
}

export function validateChangesSnapshot(data, sourceLabel = 'changes.json') {
  const errors = [];
  if (!isPlainObject(data)) {
    return [`${sourceLabel}: root must be a JSON object`];
  }
  if (data.schema !== 'gakuloader-changes/1') {
    errors.push(`${sourceLabel}: schema must be "gakuloader-changes/1"`);
  }
  if (!isValidIsoTimestamp(data.generatedAt)) {
    errors.push(`${sourceLabel}: generatedAt must be a valid ISO-8601 timestamp`);
  }
  if (data.previousGeneratedAt !== null && !isValidIsoTimestamp(data.previousGeneratedAt)) {
    errors.push(`${sourceLabel}: previousGeneratedAt must be null or a valid ISO-8601 timestamp`);
  }
  for (const key of ['added', 'updated', 'removed']) {
    if (!Array.isArray(data[key])) {
      errors.push(`${sourceLabel}: ${key} must be an array`);
      continue;
    }
    for (let i = 0; i < data[key].length; i++) {
      const item = data[key][i];
      const ctx = `${sourceLabel}.${key}[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      if (!isValidPluginId(item.id)) errors.push(`${ctx}: id "${item.id}" is invalid`);
      if (!isNonEmptyString(item.fullName) || !item.fullName.includes('/')) {
        errors.push(`${ctx}: fullName "${item.fullName}" must be "owner/repo"`);
      }
      if (key === 'updated') {
        if (item.previousVersion !== null && item.previousVersion !== undefined && !isNonEmptyString(item.previousVersion)) {
          errors.push(`${ctx}: previousVersion "${item.previousVersion}" is invalid`);
        }
        if (item.currentVersion !== null && item.currentVersion !== undefined && !isNonEmptyString(item.currentVersion)) {
          errors.push(`${ctx}: currentVersion "${item.currentVersion}" is invalid`);
        }
      }
    }
  }
  return errors;
}

function readJsonFile(filePath, errors) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    errors.push(`${filePath}: failed to read/parse JSON (${err.message})`);
    return null;
  }
}

export function parseCliArgs(argv) {
  const opts = {
    dir: null,
    distDir: null,
    tagged: null,
    changes: null,
    bundle: null,
    manifests: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') {
      opts.dir = argv[++i];
    } else if (arg === '--dist-dir') {
      opts.distDir = argv[++i];
    } else if (arg === '--tagged') {
      opts.tagged = argv[++i];
    } else if (arg === '--changes') {
      opts.changes = argv[++i];
    } else if (arg === '--bundle') {
      opts.bundle = argv[++i];
    } else if (arg === '--manifest') {
      opts.manifests.push(argv[++i]);
    } else if (arg === '--manifests') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.manifests.push(argv[++i]);
      }
    } else if (!arg.startsWith('--')) {
      opts.manifests.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const errors = [];
  const checked = [];

  const hasExplicitTargets = Boolean(
    opts.dir || opts.distDir || opts.tagged || opts.changes || opts.bundle || opts.manifests.length > 0
  );

  if (!hasExplicitTargets || opts.dir) {
    const baseDir = path.resolve(opts.dir ?? process.cwd());
    const officialPath = path.join(baseDir, 'official.json');
    const curatedPath = path.join(baseDir, 'curated.json');
    const withdrawnPath = path.join(baseDir, 'withdrawn.json');

    const official = readJsonFile(officialPath, errors);
    const curated = readJsonFile(curatedPath, errors);
    const withdrawn = readJsonFile(withdrawnPath, errors);

    if (official !== null) {
      errors.push(...validateRegistryFeed(official, 'official', officialPath));
      checked.push(officialPath);
    }
    if (curated !== null) {
      errors.push(...validateRegistryFeed(curated, 'curated', curatedPath));
      checked.push(curatedPath);
    }
    if (withdrawn !== null) {
      errors.push(...validateWithdrawnFeed(withdrawn, withdrawnPath));
      checked.push(withdrawnPath);
    }
    if (official !== null && curated !== null && withdrawn !== null) {
      errors.push(...validateRegistryCrossChecks(official, curated, withdrawn));
    }
    const compatPath = path.join(baseDir, 'compatibility.json');
    if (fs.existsSync(compatPath)) {
      const compat = readJsonFile(compatPath, errors);
      if (compat !== null) {
        errors.push(...validateCompatibilityFeed(compat, compatPath));
        checked.push(compatPath);
      }
    }
  }

  const taggedPath = opts.tagged ?? (opts.distDir ? path.join(path.resolve(opts.distDir), 'tagged.json') : null);
  const changesPath = opts.changes ?? (opts.distDir ? path.join(path.resolve(opts.distDir), 'changes.json') : null);
  const bundlePath = opts.bundle ?? (opts.distDir ? path.join(path.resolve(opts.distDir), 'bundle.json') : null);

  if (taggedPath) {
    const tagged = readJsonFile(taggedPath, errors);
    if (tagged !== null) {
      errors.push(...validateTaggedSnapshot(tagged, taggedPath));
      checked.push(taggedPath);
    }
  }
  if (changesPath) {
    const changes = readJsonFile(changesPath, errors);
    if (changes !== null) {
      errors.push(...validateChangesSnapshot(changes, changesPath));
      checked.push(changesPath);
    }
  }
  if (bundlePath && (opts.bundle || fs.existsSync(bundlePath))) {
    const bundle = readJsonFile(bundlePath, errors);
    if (bundle !== null) {
      errors.push(...validateBundleSnapshot(bundle, bundlePath));
      checked.push(bundlePath);
    }
  }

  for (const manifestPath of opts.manifests) {
    if (!manifestPath) {
      errors.push('Empty manifest path argument');
      continue;
    }
    const resolved = path.resolve(manifestPath);
    const manifest = readJsonFile(resolved, errors);
    if (manifest !== null) {
      errors.push(...validatePluginManifest(manifest, resolved));
      checked.push(resolved);
    }
  }

  if (errors.length > 0) {
    console.error(`Validation failed with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(`Validation passed (${checked.length} file(s) checked, 0 errors):`);
  for (const file of checked) {
    console.log(`  - ${file}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
