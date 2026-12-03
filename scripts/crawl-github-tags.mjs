#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isValidSemVer,
  validateChangesSnapshot,
  validatePluginManifest,
  validateTaggedSnapshot,
} from './validate-registry.mjs';

export const DISCOVERY_TOPICS = ['gakumas', 'gakumas-plugin', 'gakuloader-plugin'];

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

function extractDigestSha256(asset) {
  if (!asset || typeof asset.digest !== 'string') return null;
  const match = /^sha256:([0-9a-fA-F]{64})$/i.exec(asset.digest.trim());
  return match ? match[1].toLowerCase() : null;
}

async function resolveReleaseRecord(release, manifest, fetchText) {
  if (!release || release.draft) return null;
  const version = normalizeTagToSemVer(release.tag_name);
  if (!version) return null;

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const patternStr = release.prerelease
    ? (manifest.release?.prereleaseAssetPattern ?? manifest.release?.assetPattern)
    : manifest.release?.assetPattern;
  if (!patternStr) return null;

  const pattern = globToRegExp(patternStr);
  const matchingAssets = assets.filter((a) => a && typeof a.name === 'string' && pattern.test(a.name));
  const prefersStandalone = !/all-in-one/i.test(patternStr);
  const matchedAsset =
    (prefersStandalone ? matchingAssets.find((a) => !/all-in-one/i.test(a.name)) : null) ??
    matchingAssets[0] ??
    null;
  if (!matchedAsset) return null;

  const checksumName = manifest.release?.checksumAsset ?? 'SHA256SUMS.txt';
  const signatureName = manifest.release?.signatureAsset ?? 'SHA256SUMS.sig';
  const checksumAsset = assets.find((a) => a && a.name === checksumName) ?? null;
  const signatureAsset = assets.find((a) => a && a.name === signatureName) ?? null;

  let sha256 = extractDigestSha256(matchedAsset);
  if (!sha256 && checksumAsset?.browser_download_url && fetchText) {
    try {
      const sumsText = await fetchText(checksumAsset.browser_download_url);
      if (sumsText) {
        sha256 = parseSha256Sums(sumsText, matchedAsset.name);
      }
    } catch {
      // Non-fatal: release record remains valid without sha256 when checksum asset is unreachable.
    }
  }

  return {
    tag: release.tag_name,
    version,
    prerelease: Boolean(release.prerelease),
    publishedAt: release.published_at || release.created_at,
    assetName: matchedAsset.name,
    downloadUrl: matchedAsset.browser_download_url,
    sizeBytes: Number.isInteger(matchedAsset.size) ? matchedAsset.size : 0,
    ...(sha256 ? { sha256 } : {}),
    ...(checksumAsset?.browser_download_url ? { checksumAssetUrl: checksumAsset.browser_download_url } : {}),
    ...(signatureAsset?.browser_download_url ? { signatureAssetUrl: signatureAsset.browser_download_url } : {}),
  };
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

function createOfflineProvider(fixtureData) {
  return {
    generatedAt: fixtureData.generatedAt ?? new Date().toISOString(),
    async searchByTopic(topic) {
      return fixtureData.reposByTopic?.[topic] ?? [];
    },
    async fetchManifestRaw(repo) {
      const entry = fixtureData.manifests?.[repo.full_name];
      if (entry === undefined || entry === null) return null;
      return typeof entry === 'string' ? entry : JSON.stringify(entry);
    },
    async fetchReleases(repo) {
      return fixtureData.releases?.[repo.full_name] ?? [];
    },
    async fetchText(url) {
      return fixtureData.textAssets?.[url] ?? null;
    },
    async fetchOwnerProfile(login) {
      return fixtureData.owners?.[login] ?? null;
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
      const url = `https://api.github.com/repos/${repo.full_name}/releases?per_page=10`;
      const data = await fetchJson(url);
      return Array.isArray(data) ? data : [];
    },
    async fetchText(url) {
      const parsed = new URL(url);
      const headers = parsed.hostname === 'api.github.com' ? apiHeaders : { 'User-Agent': 'GakuLoader-Registry-Crawler/1.0' };
      const res = await fetch(url, { headers });
      if (!res.ok) return null;
      return res.text();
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
  };
}

export async function runCrawl({ provider, topics = DISCOVERY_TOPICS, previousTagged = null, logger = console }) {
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
    const releases = await provider.fetchReleases(repo);

    let latestRelease = null;
    let latestPrerelease = null;
    for (const rel of releases) {
      if (!rel || rel.draft) continue;
      if (!rel.prerelease && !latestRelease) {
        latestRelease = await resolveReleaseRecord(rel, manifest, provider.fetchText);
      } else if (rel.prerelease && !latestPrerelease) {
        latestPrerelease = await resolveReleaseRecord(rel, manifest, provider.fetchText);
      }
      if (latestRelease && latestPrerelease) break;
    }

    const repoTopics = Array.isArray(repo.topics) && repo.topics.length > 0
      ? [...new Set(repo.topics.filter((t) => topics.includes(t)).concat([...matchedTopics]))]
      : [...matchedTopics];
    repoTopics.sort();

    const ownerLogin = repo.owner?.login || repo.full_name.split('/')[0];
    let ownerProfile = null;
    if (ownerLogin) {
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
      ownerProfile = ownerCache.get(cacheKey);
    }

    const addedAt = prevAddedAt.get(repo.full_name.toLowerCase()) || provider.generatedAt;

    repositories.push({
      fullName: repo.full_name,
      repositoryUrl: repo.html_url || `https://github.com/${repo.full_name}`,
      defaultBranch: repo.default_branch || 'main',
      topics: repoTopics,
      stars: Number.isInteger(repo.stargazers_count) ? repo.stargazers_count : 0,
      pushedAt: repo.pushed_at || provider.generatedAt,
      addedAt,
      ...(ownerProfile ? { owner: ownerProfile } : {}),
      manifestSha256,
      manifest,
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

  if (logger && typeof logger.log === 'function') {
    logger.log(`Crawled ${repoMap.size} repos -> ${repositories.length} valid, ${skipped.length} skipped`);
  }

  return { tagged, changes, skipped };
}

function parseArgs(argv) {
  const opts = {
    offline: false,
    fixtures: null,
    outDir: process.cwd(),
    previousTagged: null,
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
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let provider;
  if (opts.offline) {
    if (!opts.fixtures) {
      throw new Error('--offline requires --fixtures <path-to-json>');
    }
    const fixtureData = JSON.parse(fs.readFileSync(path.resolve(opts.fixtures), 'utf8'));
    provider = createOfflineProvider(fixtureData);
  } else {
    provider = createGitHubProvider(process.env.GITHUB_TOKEN || '');
  }

  let previousTagged = null;
  if (opts.previousTagged && fs.existsSync(opts.previousTagged)) {
    previousTagged = JSON.parse(fs.readFileSync(path.resolve(opts.previousTagged), 'utf8'));
  }

  const { tagged, changes, skipped } = await runCrawl({ provider, previousTagged });
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'tagged.json'), JSON.stringify(tagged, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'changes.json'), JSON.stringify(changes, null, 2) + '\n', 'utf8');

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
