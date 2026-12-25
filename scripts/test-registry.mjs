#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  MAX_RELEASE_ARCHIVE_BYTES,
  MAX_ZIP_ENTRY_BYTES,
  classifyReleasesIntoChannels,
  compareReleaseRecords,
  computeChangesSnapshot,
  encodeSafeIconDataUrl,
  extractReadmeSummary,
  extractZipEntriesForHashing,
  isEphemeralBranch,
  isPrereleaseTagHeuristic,
  isWithdrawnRelease,
  normalizeTagToSemVer,
  orderCandidateBranchesForCommit,
  parseModDirectoryReadme,
  parseSha256Sums,
  runCrawl,
  selectReleaseAsset,
} from './crawl-github-tags.mjs';
import {
  VALID_PERMISSIONS,
  validateBundleSnapshot,
  validateChangesSnapshot,
  validateCompatibilityFeed,
  validatePluginManifest,
  validateRegistryCrossChecks,
  validateRegistryFeed,
  validateTaggedSnapshot,
  validateWithdrawnFeed,
} from './validate-registry.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeValidPluginManifest(overrides = {}) {
  return {
    schema: 'gakuloader-plugin/1',
    id: 'sample.plugin',
    kind: 'plugin',
    systemPlugin: false,
    name: 'Sample Plugin',
    summary: 'A sample plugin for testing.',
    authors: ['Tester'],
    license: 'MIT',
    links: {
      repository: 'https://github.com/example/sample-plugin',
    },
    compatibility: {
      minLoaderVersion: '>=1.1.0',
      abiVersion: 1,
    },
    dependencies: [],
    conflicts: [],
    release: {
      provider: 'github-releases',
      assetPattern: 'SamplePlugin-*-win-x64.zip',
    },
    install: {
      layout: 'plugins-root',
      entryDll: 'SamplePlugin.dll',
      auxiliaryDlls: [],
      preservePaths: [],
    },
    ...overrides,
  };
}

test('live repository official.json, curated.json, and withdrawn.json pass validation', () => {
  const official = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'official.json'), 'utf8'));
  const curated = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'curated.json'), 'utf8'));
  const withdrawn = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'withdrawn.json'), 'utf8'));
  const compatibility = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'compatibility.json'), 'utf8'));

  assert.deepEqual(validateRegistryFeed(official, 'official', 'official.json'), []);
  assert.deepEqual(validateRegistryFeed(curated, 'curated', 'curated.json'), []);
  assert.deepEqual(validateWithdrawnFeed(withdrawn, 'withdrawn.json'), []);
  assert.deepEqual(validateCompatibilityFeed(compatibility, 'compatibility.json'), []);
  assert.deepEqual(validateRegistryCrossChecks(official, curated, withdrawn), []);

  const cliRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/validate-registry.mjs'), '--dir', REPO_ROOT], {
    encoding: 'utf8',
  });
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
});

test('standalone plugin, system-plugin, and loader manifests validate cleanly', () => {
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({
    release: {
      provider: 'gitee-releases',
      assetPattern: 'SamplePlugin-*-win-x64.zip',
      checksumAsset: 'SHA256SUMS.txt',
    },
    links: {
      repository: 'https://gitee.com/example/sample-plugin',
    },
  })), []);
  assert.ok(validatePluginManifest(makeValidPluginManifest({
    release: {
      provider: 'unknown-provider',
      assetPattern: 'SamplePlugin-*-win-x64.zip',
    },
  })).some((e) => e.includes('release.provider')));

  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({ maintainers: [] })), []);
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({ maintainers: ['crested-ezios'] })), []);
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({
    version: '0.2.0+gaku1',
    icon: 'assets/icon-light.svg',
    iconDark: 'assets/icon-dark.svg',
    localizedReadmes: {
      'zh-CN': 'README.md',
      en: 'README.en.md',
      ja: 'docs/README.ja.md',
      default: 'README.md',
    },
    distributionChannel: 'author',
    defaultBranch: 'main',
    updatedAt: '2026-12-01T14:00:00Z',
    upstream: {
      repository: 'https://github.com/example/upstream-plugin',
      relationship: 'fork',
      authors: ['upstream-author'],
      baseVersion: '0.2.0',
    },
  })), []);

  const sysPlugin = makeValidPluginManifest({
    id: 'gaku.market',
    kind: 'system-plugin',
    systemPlugin: true,
    install: {
      layout: 'plugins-root',
      entryDll: 'GakuMarket.dll',
      auxiliaryDlls: [],
      preservePaths: [],
    },
  });
  assert.deepEqual(validatePluginManifest(sysPlugin), []);

  const component = makeValidPluginManifest({
    id: 'sample.component',
    kind: 'component',
    systemPlugin: false,
    install: {
      layout: 'plugins-root',
      entryDll: 'SampleComponent.dll',
      auxiliaryDlls: [],
      preservePaths: [],
    },
  });
  assert.deepEqual(validatePluginManifest(component), []);

  const loader = makeValidPluginManifest({
    id: 'gakuloader.core',
    kind: 'loader',
    systemPlugin: false,
    install: {
      layout: 'game-root-allowlist',
      allowlist: [
        'version.dll',
        'WebView2Loader.dll',
        'LICENSES/*',
        'GakuLoader/tools/GakuUpdater.exe',
      ],
    },
  });
  assert.deepEqual(validatePluginManifest(loader), []);
});

test('manifest validation rejects invalid schemas, IDs, URLs, traversal, and SemVer errors', () => {
  const badCases = [
    ['wrong schema', { schema: 'gakuloader-plugin/2' }],
    ['uppercase id', { id: 'BadId' }],
    ['invalid kind', { kind: 'companion' }],
    ['systemPlugin mismatch', { kind: 'system-plugin', systemPlugin: false }],
    ['non-https repo', { links: { repository: 'http://github.com/example/plugin' } }],
    ['file url', { links: { repository: 'file:///C:/plugin' } }],
    ['path traversal in entryDll', { install: { layout: 'plugins-root', entryDll: '../Evil.dll' } }],
    ['subdir in entryDll', { install: { layout: 'plugins-root', entryDll: 'sub/Evil.dll' } }],
    ['non-dll entryDll', { install: { layout: 'plugins-root', entryDll: 'Plugin.exe' } }],
    ['reserved Windows device name', { install: { layout: 'plugins-root', entryDll: 'CON.dll' } }],
    ['auxiliaryDlls traversal', { install: { layout: 'plugins-root', entryDll: 'A.dll', auxiliaryDlls: ['..\\B.dll'] } }],
    ['auxiliaryDlls duplicates entryDll', { install: { layout: 'plugins-root', entryDll: 'A.dll', auxiliaryDlls: ['a.dll'] } }],
    ['preservePaths traversal', { install: { layout: 'plugins-root', entryDll: 'A.dll', preservePaths: ['../../secret'] } }],
    ['icon traversal', { icon: '../outside.png' }],
    ['iconDark traversal', { iconDark: '../outside-dark.png' }],
    ['localizedReadmes traversal', { localizedReadmes: { 'zh-CN': '../README.md' } }],
    ['localizedReadmes url', { localizedReadmes: { en: 'https://example.com/README.md' } }],
    ['bad minLoaderVersion', { compatibility: { abiVersion: 1, minLoaderVersion: 'not-semver' } }],
    ['self dependency', { dependencies: [{ id: 'sample.plugin', versionRange: '>=1.0.0', kind: 'required' }] }],
    ['bad dependency kind', { dependencies: [{ id: 'other.plugin', versionRange: '>=1.0.0', kind: 'peer' }] }],
    ['loader allowlist traversal', { kind: 'loader', install: { layout: 'game-root-allowlist', allowlist: ['../version.dll'] } }],
    ['non-array maintainers', { maintainers: 'crested-ezios' }],
    ['empty string in maintainers', { maintainers: [''] }],
    ['invalid distributionChannel', { distributionChannel: 'official' }],
    ['upstream non-https repo', { upstream: { repository: 'http://github.com/a/b', relationship: 'fork' } }],
    ['upstream invalid relationship', { upstream: { repository: 'https://github.com/a/b', relationship: 'bad relation!' } }],
  ];

  for (const [label, overrides] of badCases) {
    const errs = validatePluginManifest(makeValidPluginManifest(overrides), label);
    assert.ok(errs.length > 0, `Expected validation failure for case: ${label}`);
  }
});

test('registry cross-checks and withdrawn validation catch conflicts and bad withdrawn entries', () => {
  const official = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'official.json'), 'utf8'));
  const curated = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'curated.json'), 'utf8'));
  const withdrawn = {
    schema: 'gakuloader-registry/1',
    feed: 'withdrawn',
    updatedAt: '2026-12-01T14:00:00Z',
    entries: [
      {
        id: 'gakumotion',
        severity: 'high',
        reason: 'Test withdrawal check',
        affectedVersions: '*',
        replacementId: 'gakumotion.v2',
        withdrawnAt: '2026-12-01T14:00:00Z',
      },
    ],
  };

  assert.deepEqual(validateWithdrawnFeed(withdrawn), []);
  const crossErrors = validateRegistryCrossChecks(official, curated, withdrawn);
  assert.ok(crossErrors.some((e) => e.includes('gakumotion')));

  const badOfficial = structuredClone(official);
  badOfficial.packages[0].id = 'Invalid Id';
  const officialErrors = validateRegistryFeed(badOfficial, 'official', 'bad-official.json');
  assert.ok(officialErrors.some((e) => e.includes('invalid')));

  const badWithdrawn = {
    schema: 'gakuloader-registry/1',
    feed: 'withdrawn',
    updatedAt: '2026-12-01T14:00:00Z',
    entries: [
      {
        id: 'bad.plugin',
        severity: 'unknown',
        reason: '',
        withdrawnAt: 'invalid-date',
        replacementId: 'bad.plugin',
      },
    ],
  };
  const withdrawnErrors = validateWithdrawnFeed(badWithdrawn, 'bad-withdrawn.json');
  assert.ok(withdrawnErrors.length >= 4);
});

test('CLI validate-registry returns non-zero exit code for invalid standalone manifest', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-reg-test-'));
  try {
    const badManifestPath = path.join(tmpDir, 'bad-plugin.json');
    fs.writeFileSync(badManifestPath, JSON.stringify(makeValidPluginManifest({ id: 'INVALID_ID' })), 'utf8');

    const res = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/validate-registry.mjs'), '--manifests', badManifestPath],
      { encoding: 'utf8' }
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Validation failed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('offline crawler produces valid tagged.json and changes.json with diffing and release extraction', () => {
  assert.equal(normalizeTagToSemVer('v0.2.0-beta.1'), '0.2.0-beta.1');
  assert.equal(normalizeTagToSemVer('1.1.0'), '1.1.0');
  assert.equal(normalizeTagToSemVer('nightly'), null);

  assert.equal(
    parseSha256Sums(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Other.zip\n' +
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *GakuSample-v1.0.0-win-x64.zip\n',
      'GakuSample-v1.0.0-win-x64.zip'
    ),
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-crawl-test-'));
  try {
    const prevTaggedPath = path.join(tmpDir, 'prev-tagged.json');
    const previousTagged = {
      schema: 'gakuloader-tagged/1',
      generatedAt: '2026-11-30T00:00:00Z',
      topics: ['gakumas', 'gakumas-plugin', 'gakuloader-plugin'],
      repositories: [
        {
          fullName: 'example/sample-plugin',
          repositoryUrl: 'https://github.com/example/sample-plugin',
          defaultBranch: 'main',
          topics: ['gakuloader-plugin'],
          stars: 10,
          pushedAt: '2026-11-29T12:00:00Z',
          manifestSha256: '0'.repeat(64),
          manifest: makeValidPluginManifest(),
          latestRelease: {
            tag: 'v1.0.0',
            version: '1.0.0',
            prerelease: false,
            publishedAt: '2026-11-29T12:00:00Z',
            assetName: 'SamplePlugin-v1.0.0-win-x64.zip',
            downloadUrl: 'https://github.com/example/sample-plugin/releases/download/v1.0.0/SamplePlugin-v1.0.0-win-x64.zip',
            sizeBytes: 1234,
            sha256: '1'.repeat(64),
          },
        },
        {
          fullName: 'example/removed-plugin',
          repositoryUrl: 'https://github.com/example/removed-plugin',
          defaultBranch: 'main',
          topics: ['gakumas-plugin'],
          stars: 5,
          pushedAt: '2026-11-20T12:00:00Z',
          manifestSha256: '2'.repeat(64),
          manifest: makeValidPluginManifest({ id: 'removed.plugin', name: 'Removed Plugin' }),
          latestRelease: null,
        },
      ],
    };
    fs.writeFileSync(prevTaggedPath, JSON.stringify(previousTagged, null, 2), 'utf8');

    const fixturePath = path.join(tmpDir, 'fixture.json');
    const fixture = {
      generatedAt: '2026-12-01T14:00:00Z',
      reposByTopic: {
        gakumas: [
          {
            full_name: 'example/no-manifest',
            html_url: 'https://github.com/example/no-manifest',
            default_branch: 'main',
            topics: ['gakumas'],
            stargazers_count: 20,
            pushed_at: '2026-12-01T01:00:00Z',
            archived: false,
            disabled: false,
          },
          {
            full_name: 'example/sample-plugin',
            html_url: 'https://github.com/example/sample-plugin',
            default_branch: 'main',
            topics: ['gakumas', 'gakuloader-plugin'],
            stargazers_count: 15,
            pushed_at: '2026-12-01T10:00:00Z',
            archived: false,
            disabled: false,
          },
        ],
        'gakumas-plugin': [
          {
            full_name: 'example/invalid-manifest',
            html_url: 'https://github.com/example/invalid-manifest',
            default_branch: 'main',
            topics: ['gakumas-plugin'],
            stargazers_count: 3,
            pushed_at: '2026-12-01T02:00:00Z',
            archived: false,
            disabled: false,
          },
          {
            full_name: 'example/unreleased-plugin',
            html_url: 'https://github.com/example/unreleased-plugin',
            default_branch: 'main',
            topics: ['gakumas-plugin'],
            stargazers_count: 8,
            pushed_at: '2026-12-01T05:00:00Z',
            archived: false,
            disabled: false,
          },
        ],
        'gakuloader-plugin': [
          {
            full_name: 'example/sample-plugin',
            html_url: 'https://github.com/example/sample-plugin',
            default_branch: 'main',
            topics: ['gakumas', 'gakuloader-plugin'],
            stargazers_count: 15,
            pushed_at: '2026-12-01T10:00:00Z',
            archived: false,
            disabled: false,
          },
        ],
      },
      manifests: {
        'example/sample-plugin': makeValidPluginManifest(),
        'example/invalid-manifest': makeValidPluginManifest({ id: 'Invalid_ID' }),
        'example/unreleased-plugin': makeValidPluginManifest({
          id: 'unreleased.plugin',
          name: 'Unreleased Plugin',
          links: { repository: 'https://github.com/example/unreleased-plugin' },
        }),
      },
      releases: {
        'example/sample-plugin': [
          {
            tag_name: 'v1.1.0-rc.1',
            prerelease: true,
            draft: false,
            published_at: '2026-12-01T09:00:00Z',
            assets: [
              {
                name: 'SamplePlugin-v1.1.0-rc.1-win-x64.zip',
                browser_download_url: 'https://github.com/example/sample-plugin/releases/download/v1.1.0-rc.1/SamplePlugin-v1.1.0-rc.1-win-x64.zip',
                size: 4096,
                digest: 'sha256:' + 'c'.repeat(64),
              },
            ],
          },
          {
            tag_name: 'v1.0.1',
            prerelease: false,
            draft: false,
            published_at: '2026-12-01T08:00:00Z',
            assets: [
              {
                name: 'SamplePlugin-v1.0.1-win-x64.zip',
                browser_download_url: 'https://github.com/example/sample-plugin/releases/download/v1.0.1/SamplePlugin-v1.0.1-win-x64.zip',
                size: 2048,
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url: 'https://github.com/example/sample-plugin/releases/download/v1.0.1/SHA256SUMS.txt',
                size: 120,
              },
            ],
          },
        ],
        'example/unreleased-plugin': [],
      },
      textAssets: {
        'https://github.com/example/sample-plugin/releases/download/v1.0.1/SHA256SUMS.txt':
          `${'d'.repeat(64)}  SamplePlugin-v1.0.1-win-x64.zip\n`,
      },
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    const outDir = path.join(tmpDir, 'dist-out');
    const crawlRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/crawl-github-tags.mjs'),
        '--offline',
        '--fixtures',
        fixturePath,
        '--previous-tagged',
        prevTaggedPath,
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(crawlRes.status, 0, crawlRes.stderr || crawlRes.stdout);

    const tagged = JSON.parse(fs.readFileSync(path.join(outDir, 'tagged.json'), 'utf8'));
    const changes = JSON.parse(fs.readFileSync(path.join(outDir, 'changes.json'), 'utf8'));

    assert.deepEqual(validateTaggedSnapshot(tagged), []);
    assert.deepEqual(validateChangesSnapshot(changes), []);

    assert.equal(tagged.repositories.length, 2);
    const sampleRepo = tagged.repositories.find((r) => r.fullName === 'example/sample-plugin');
    const unreleasedRepo = tagged.repositories.find((r) => r.fullName === 'example/unreleased-plugin');
    assert.ok(sampleRepo);
    assert.ok(unreleasedRepo);
    assert.deepEqual(sampleRepo.topics, ['gakuloader-plugin', 'gakumas']);
    assert.equal(sampleRepo.latestRelease.version, '1.0.1');
    assert.equal(sampleRepo.latestRelease.sha256, 'd'.repeat(64));
    assert.equal(sampleRepo.latestPrerelease.version, '1.1.0-rc.1');
    assert.equal(sampleRepo.latestPrerelease.sha256, 'c'.repeat(64));
    assert.equal(sampleRepo.addedAt, '2026-12-01T14:00:00Z');
    assert.equal(sampleRepo.owner.login, 'example');
    assert.equal(unreleasedRepo.latestRelease, null);

    assert.deepEqual(changes.added, [{ id: 'unreleased.plugin', fullName: 'example/unreleased-plugin' }]);
    assert.deepEqual(changes.updated, [
      {
        id: 'sample.plugin',
        fullName: 'example/sample-plugin',
        previousVersion: '1.0.0',
        currentVersion: '1.0.1',
        releaseTag: 'v1.0.1',
      },
    ]);
    assert.deepEqual(changes.removed, [{ id: 'removed.plugin', fullName: 'example/removed-plugin' }]);

    const validateDistRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/validate-registry.mjs'), '--dist-dir', outDir],
      { encoding: 'utf8' }
    );
    assert.equal(validateDistRes.status, 0, validateDistRes.stderr || validateDistRes.stdout);

    const directDiff = computeChangesSnapshot(tagged, tagged);
    assert.deepEqual(directDiff.added, []);
    assert.deepEqual(directDiff.updated, []);
    assert.deepEqual(directDiff.removed, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release.defaultChannel, array assetPattern, and release.channels[] validation', () => {
  // Legacy manifest without channels / defaultChannel still passes.
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest()), []);

  // Optional assetPattern omitted (heuristic mode) passes.
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({
    release: { provider: 'github-releases' },
  })), []);

  // Valid multi-channel manifest with array patterns and localized labels.
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({
    release: {
      provider: 'github-releases',
      defaultChannel: 'main',
      assetPattern: ['SamplePlugin-*-win-x64.zip', 'SamplePlugin-*.zip'],
      prereleaseAssetPattern: ['SamplePlugin-*-beta-*.zip', 'SamplePlugin-*-win-x64.zip'],
      channels: [
        {
          id: 'main',
          branch: 'main',
          label: 'Stable',
          labels: { 'zh-CN': '稳定版', en: 'Stable', ja: '安定版' },
          includePrerelease: false,
          hidden: false,
          archived: false,
        },
        {
          id: 'release/2.0',
          branch: '2.0',
          tagPattern: 'v2.*',
          includePrerelease: true,
          assetPattern: ['SamplePlugin-v2-*.zip', 'SamplePlugin-minimal-*.zip'],
        },
        {
          id: 'legacy-1.0',
          tagPattern: 'v1.?',
          archived: true,
          hidden: true,
        },
      ],
    },
  })), []);

  const invalidCases = [
    ['bad defaultChannel chars', { release: { provider: 'github-releases', defaultChannel: 'bad channel!' } }],
    ['empty assetPattern array', { release: { provider: 'github-releases', assetPattern: [] } }],
    ['unsafe assetPattern in array', { release: { provider: 'github-releases', assetPattern: ['ok.zip', '../evil.zip'] } }],
    ['empty prereleaseAssetPattern array', { release: { provider: 'github-releases', prereleaseAssetPattern: [] } }],
    ['channels not array', { release: { provider: 'github-releases', channels: {} } }],
    ['channel missing id', { release: { provider: 'github-releases', channels: [{ branch: 'beta' }] } }],
    ['channel bad id', { release: { provider: 'github-releases', channels: [{ id: '-bad' }] } }],
    ['duplicate channel ids', { release: { provider: 'github-releases', channels: [{ id: 'beta' }, { id: 'Beta' }] } }],
    ['empty channel branch', { release: { provider: 'github-releases', channels: [{ id: 'beta', branch: '' }] } }],
    ['empty channel label', { release: { provider: 'github-releases', channels: [{ id: 'beta', label: ' ' }] } }],
    ['bad channel labels map', { release: { provider: 'github-releases', channels: [{ id: 'beta', labels: { en: '' } }] } }],
    ['unsafe tagPattern', { release: { provider: 'github-releases', channels: [{ id: 'beta', tagPattern: 'v1.[0-9]' }] } }],
    ['traversal tagPattern', { release: { provider: 'github-releases', channels: [{ id: 'beta', tagPattern: 'v1..2' }] } }],
    ['non-boolean includePrerelease', { release: { provider: 'github-releases', channels: [{ id: 'beta', includePrerelease: 'yes' }] } }],
    ['empty channel assetPattern array', { release: { provider: 'github-releases', channels: [{ id: 'beta', assetPattern: [] }] } }],
    ['non-boolean hidden', { release: { provider: 'github-releases', channels: [{ id: 'beta', hidden: 1 }] } }],
    ['non-boolean archived', { release: { provider: 'github-releases', channels: [{ id: 'beta', archived: 'true' }] } }],
  ];

  for (const [label, overrides] of invalidCases) {
    const errs = validatePluginManifest(makeValidPluginManifest(overrides), label);
    assert.ok(errs.length > 0, `Expected validation failure for: ${label}`);
  }
});

test('multi-branch helpers: ephemeral branches, prerelease heuristics, withdrawn detection, and sorting', () => {
  for (const b of ['pr/v0.9.95', 'wip/ui', 'docs/readme', 'doc/api', 'feature/x', 'feat/y', 'fix/z', 'hotfix/1', 'codex/a', 'review/b', 'backup/c', 'backup-old', 'temp/d', 'tmp/e', 'chore/f', 'test/g']) {
    assert.equal(isEphemeralBranch(b), true, `Expected ephemeral: ${b}`);
  }
  for (const b of ['main', 'beta', '1.0', '2.0', 'dev', 'release/1.0']) {
    assert.equal(isEphemeralBranch(b), false, `Expected non-ephemeral: ${b}`);
  }

  for (const tag of ['v0.2.0-rc.5', 'v0.2.0-rc5', 'beta-20261224-8cc8ad0', 'v1.0.0-alpha.1', 'v0.9.94-wip', 'v1.2.3-pre.1', 'v1.2.3-preview', 'v1.2.3-nightly', 'v1.2.3-canary.2', 'v1.2.3-test']) {
    assert.equal(isPrereleaseTagHeuristic(tag), true, `Expected prerelease: ${tag}`);
  }
  for (const tag of ['v0.2.0', 'v1.0.0+gaku1', 'fork-v5.0.13', 'v1.0.0-latest', 'v1.0.0-contest']) {
    assert.equal(isPrereleaseTagHeuristic(tag), false, `Expected stable: ${tag}`);
  }

  assert.equal(isWithdrawnRelease({ name: '[已撤回] v0.2.0-rc.4', tag_name: 'v0.2.0-rc.4' }), true);
  assert.equal(isWithdrawnRelease({ name: '[已撤回 / Withdrawn] GakuMotion v0.2.0-rc.4', tag_name: 'v0.2.0-rc.4' }), true);
  assert.equal(isWithdrawnRelease({ name: '[Withdrawn: broken] v0.2.0', tag_name: 'v0.2.0' }), true);
  assert.equal(isWithdrawnRelease({ name: '[WITHDRAWN] Broken build', tag_name: 'v0.2.0' }), true);
  assert.equal(isWithdrawnRelease({ name: '[Yanked] Old build', tag_name: 'v0.1.0' }), true);
  assert.equal(isWithdrawnRelease({ name: 'Normal release', tag_name: 'v0.2.0' }), false);
  assert.equal(
    isWithdrawnRelease(
      { name: 'Normal title', tag_name: 'v0.2.0-rc.4' },
      [{ id: 'gakumotion', affectedVersions: '=0.2.0-rc.4', reason: 'Critical crash' }],
      'gakumotion'
    ),
    true
  );
  assert.equal(
    isWithdrawnRelease(
      { name: 'Normal title', tag_name: 'v0.2.0' },
      [{ id: 'gakumotion', affectedVersions: '=0.2.0-rc.4', reason: 'Critical crash' }],
      'gakumotion'
    ),
    false
  );
  assert.equal(
    isWithdrawnRelease(
      { name: 'Normal title', tag_name: 'v2.0.0' },
      [{ id: 'gakumotion', affectedVersions: '^1.0.0', reason: 'Old major' }],
      'gakumotion'
    ),
    false
  );

  // SemVer sorting (ignoring +build) and non-SemVer fallback.
  const sortedSemver = [
    { tag: 'v0.2.0-rc.5', version: '0.2.0-rc.5', publishedAt: '2026-12-20T00:00:00Z' },
    { tag: 'v0.2.0', version: '0.2.0', publishedAt: '2026-12-19T00:00:00Z' },
    { tag: 'v0.2.0-rc.10', version: '0.2.0-rc.10', publishedAt: '2026-12-18T00:00:00Z' },
    { tag: 'v0.2.0+build.2', version: '0.2.0+build.2', publishedAt: '2026-12-21T00:00:00Z' },
  ].sort(compareReleaseRecords);
  assert.deepEqual(sortedSemver.map((r) => r.tag), ['v0.2.0+build.2', 'v0.2.0', 'v0.2.0-rc.10', 'v0.2.0-rc.5']);

  const sortedNonSemver = [
    { tag: 'beta-20261223-aaaaaaa', version: 'beta-20261223-aaaaaaa', publishedAt: '2026-12-23T10:00:00Z' },
    { tag: 'beta-20261224-8cc8ad0', version: 'beta-20261224-8cc8ad0', publishedAt: '2026-12-24T10:00:00Z' },
  ].sort(compareReleaseRecords);
  assert.deepEqual(sortedNonSemver.map((r) => r.tag), ['beta-20261224-8cc8ad0', 'beta-20261223-aaaaaaa']);
});

test('GakuMotion, GakuStage, GakuActors, and GakuLTM multi-branch & heuristic asset scenarios', async () => {
  const betaSha = '8cc8ad0'.padEnd(40, 'a');
  const stageSha = '1234567'.padEnd(40, 'b');

  // 1. GakuMotion scenario
  const gmManifest = makeValidPluginManifest({
    id: 'gakumotion',
    name: 'GakuMotion',
    release: {
      provider: 'github-releases',
      assetPattern: 'GakuMotion-*-win-x64.zip',
    },
  });
  const gmClassified = classifyReleasesIntoChannels({
    manifest: gmManifest,
    defaultBranch: 'main',
    branches: ['main', 'beta', 'feat/camera-v2'],
    commitBranches: { [betaSha]: ['beta'] },
    releases: [
      {
        tag_name: 'v0.2.0',
        name: 'GakuMotion v0.2.0',
        prerelease: false,
        draft: false,
        target_commitish: 'main',
        published_at: '2026-12-20T00:00:00Z',
        assets: [
          {
            name: 'GakuMotion-v0.2.0-win-x64.zip',
            browser_download_url: 'https://github.com/example/GakuMotion/releases/download/v0.2.0/GakuMotion-v0.2.0-win-x64.zip',
            size: 1000,
          },
        ],
      },
      {
        tag_name: 'v0.2.0-rc.5',
        name: 'GakuMotion v0.2.0-rc.5',
        prerelease: false, // mislabeled!
        draft: false,
        target_commitish: 'main',
        published_at: '2026-12-21T00:00:00Z',
        assets: [
          {
            name: 'GakuMotion-v0.2.0-rc.5-win-x64.zip',
            browser_download_url: 'https://github.com/example/GakuMotion/releases/download/v0.2.0-rc.5/GakuMotion-v0.2.0-rc.5-win-x64.zip',
            size: 1001,
          },
        ],
      },
      {
        tag_name: 'v0.2.0-rc.4',
        name: '[已撤回] GakuMotion v0.2.0-rc.4',
        prerelease: true,
        draft: false,
        target_commitish: 'main',
        published_at: '2026-12-19T00:00:00Z',
        assets: [], // no zip
      },
      {
        tag_name: 'beta-20261224-8cc8ad0',
        name: 'Beta build 8cc8ad0',
        prerelease: true,
        draft: false,
        target_commitish: betaSha,
        published_at: '2026-12-24T00:00:00Z',
        assets: [
          {
            name: 'GakuMotion-beta-20261224-8cc8ad0-win-x64.zip',
            browser_download_url: 'https://github.com/example/GakuMotion/releases/download/beta-20261224-8cc8ad0/GakuMotion-beta-20261224-8cc8ad0-win-x64.zip',
            size: 1002,
          },
        ],
      },
    ],
  });
  assert.deepEqual(gmClassified.branches, ['main', 'beta']);
  assert.equal(gmClassified.defaultChannel, 'main');
  assert.equal(gmClassified.latestRelease.tag, 'v0.2.0');
  assert.equal(gmClassified.latestPrerelease.tag, 'v0.2.0-rc.5');
  assert.equal(gmClassified.latestPrerelease.effectivePrerelease, true);
  assert.equal(gmClassified.latestPrerelease.prerelease, false);
  const gmBeta = gmClassified.channels.find((c) => c.id === 'beta');
  assert.ok(gmBeta);
  assert.equal(gmBeta.defaultIncludePrerelease, true);
  assert.equal(gmBeta.latestPrerelease.tag, 'beta-20261224-8cc8ad0');
  assert.equal(gmBeta.latestPrerelease.version, 'beta-20261224-8cc8ad0');
  const gmRc4 = gmClassified.releases.find((r) => r.tag === 'v0.2.0-rc.4');
  assert.ok(gmRc4);
  assert.equal(gmRc4.withdrawn, true);
  assert.equal(gmRc4.downloadUrl, undefined);

  // 2. GakuStage scenario (1.0 + 2.0 branches, minimal zip heuristic, SHA target_commitish)
  const gsManifest = makeValidPluginManifest({
    id: 'gakustage',
    name: 'GakuStage',
    release: { provider: 'github-releases' },
  });
  const gsClassified = classifyReleasesIntoChannels({
    manifest: gsManifest,
    defaultBranch: '2.0',
    branches: ['1.0', '2.0'],
    commitBranches: { [stageSha]: '2.0' },
    releases: [
      {
        tag_name: 'v2.1.1',
        prerelease: false,
        draft: false,
        target_commitish: stageSha,
        published_at: '2026-12-22T00:00:00Z',
        assets: [
          {
            name: 'GakuStage-v2.1.1-all-in-one.zip',
            browser_download_url: 'https://github.com/example/GakuStage/releases/download/v2.1.1/GakuStage-v2.1.1-all-in-one.zip',
            size: 5000,
          },
          {
            name: 'GakuStage-v2.1.1-minimal.zip',
            browser_download_url: 'https://github.com/example/GakuStage/releases/download/v2.1.1/GakuStage-v2.1.1-minimal.zip',
            size: 2000,
          },
        ],
      },
      {
        tag_name: 'v1.9.0',
        prerelease: false,
        draft: false,
        target_commitish: '1.0',
        published_at: '2026-12-10T00:00:00Z',
        assets: [
          {
            name: 'GakuStage-v1.9.0-win-x64.zip',
            browser_download_url: 'https://github.com/example/GakuStage/releases/download/v1.9.0/GakuStage-v1.9.0-win-x64.zip',
            size: 1500,
          },
        ],
      },
    ],
  });
  assert.equal(gsClassified.latestRelease.tag, 'v2.1.1');
  assert.equal(gsClassified.latestRelease.assetName, 'GakuStage-v2.1.1-minimal.zip');
  assert.equal(gsClassified.latestRelease.assetKind, 'zip');
  assert.equal(gsClassified.latestRelease.heuristicAsset, true);
  assert.equal(gsClassified.channels.find((c) => c.id === '1.0').latestStable.tag, 'v1.9.0');

  // 3. GakuActors scenario (plugin vs desktop zip heuristic)
  const actorsSelected = selectReleaseAsset(
    {
      tag_name: 'fork-v5.0.13',
      prerelease: false,
      assets: [
        {
          name: 'GakuActors-desktop-v5.0.13.zip',
          browser_download_url: 'https://github.com/example/GakuActors/releases/download/fork-v5.0.13/GakuActors-desktop-v5.0.13.zip',
          size: 9000,
        },
        {
          name: 'GakuActors-plugin-v5.0.13.zip',
          browser_download_url: 'https://github.com/example/GakuActors/releases/download/fork-v5.0.13/GakuActors-plugin-v5.0.13.zip',
          size: 3000,
        },
        {
          name: 'GakuActors-plugin-v5.0.13.zip.sha256',
          browser_download_url: 'https://github.com/example/GakuActors/releases/download/fork-v5.0.13/GakuActors-plugin-v5.0.13.zip.sha256',
          size: 65,
        },
      ],
    },
    makeValidPluginManifest({ id: 'gakuactors', release: { provider: 'github-releases' } })
  );
  assert.ok(actorsSelected);
  assert.equal(actorsSelected.asset.name, 'GakuActors-plugin-v5.0.13.zip');
  assert.equal(actorsSelected.assetKind, 'zip');
  assert.equal(actorsSelected.heuristicAsset, true);
  assert.equal(actorsSelected.checksumAsset.name, 'GakuActors-plugin-v5.0.13.zip.sha256');

  // 4. GakuLTM scenario (*-wip mislabeled, pr/v0.9.95 filtered, source.zip excluded, Win64.zip selected, .dll fallback)
  const ltmManifest = makeValidPluginManifest({
    id: 'gakultm',
    name: 'GakuLTM',
    release: { provider: 'github-releases' },
    install: { layout: 'plugins-root', entryDll: 'GakuLTM.dll', auxiliaryDlls: [], preservePaths: [] },
  });
  const ltmClassified = classifyReleasesIntoChannels({
    manifest: ltmManifest,
    defaultBranch: 'main',
    branches: ['main', 'pr/v0.9.95'],
    releases: [
      {
        tag_name: 'v0.9.95-pr',
        prerelease: true,
        draft: false,
        target_commitish: 'pr/v0.9.95',
        published_at: '2026-12-24T00:00:00Z',
        assets: [
          {
            name: 'GakuLTM-v0.9.95-Win64.zip',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.95-pr/GakuLTM-v0.9.95-Win64.zip',
            size: 1200,
          },
        ],
      },
      {
        tag_name: 'v0.9.94-wip',
        prerelease: false, // mislabeled!
        draft: false,
        target_commitish: 'main',
        published_at: '2026-12-23T00:00:00Z',
        assets: [
          {
            name: 'GakuLTM-source.zip',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.94-wip/GakuLTM-source.zip',
            size: 500,
          },
          {
            name: 'GakuLTM-v0.9.94-Win64.zip',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.94-wip/GakuLTM-v0.9.94-Win64.zip',
            size: 1234,
          },
        ],
      },
      {
        tag_name: 'v0.9.93',
        prerelease: false,
        draft: false,
        target_commitish: 'main',
        published_at: '2026-12-22T00:00:00Z',
        assets: [
          {
            name: 'source.zip',
            browser_download_url: 'https://github.com/example/GakuLTM/archive/refs/tags/v0.9.93.zip',
            size: 100,
          },
          {
            name: 'openxr_loader.dll',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.93/openxr_loader.dll',
            size: 200,
          },
          {
            name: 'WebView2Loader.dll',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.93/WebView2Loader.dll',
            size: 200,
          },
          {
            name: 'GakuLTM-CleanLegacy.dll',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.93/GakuLTM-CleanLegacy.dll',
            size: 200,
          },
          {
            name: 'GakuLTM.dll',
            browser_download_url: 'https://github.com/example/GakuLTM/releases/download/v0.9.93/GakuLTM.dll',
            size: 888,
          },
        ],
      },
    ],
  });
  assert.deepEqual(ltmClassified.branches, ['main']);
  assert.equal(ltmClassified.channels.length, 1);
  assert.equal(ltmClassified.latestPrerelease.tag, 'v0.9.94-wip');
  assert.equal(ltmClassified.latestPrerelease.assetName, 'GakuLTM-v0.9.94-Win64.zip');
  assert.equal(ltmClassified.latestPrerelease.effectivePrerelease, true);
  assert.equal(ltmClassified.latestRelease.tag, 'v0.9.93');
  assert.equal(ltmClassified.latestRelease.assetName, 'GakuLTM.dll');
  assert.equal(ltmClassified.latestRelease.assetKind, 'dll');
  assert.equal(ltmClassified.latestRelease.heuristicAsset, true);

  // Validate full tagged.json via runCrawl including sidecar .sha256 lookup
  const sidecarHash = 'e'.repeat(64);
  const { tagged } = await runCrawl({
    logger: null,
    provider: {
      generatedAt: '2026-12-25T00:00:00Z',
      async searchByTopic(topic) {
        if (topic !== 'gakuloader-plugin') return [];
        return [
          {
            full_name: 'example/GakuActors',
            html_url: 'https://github.com/example/GakuActors',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 42,
            pushed_at: '2026-12-24T00:00:00Z',
          },
        ];
      },
      async fetchManifestRaw() {
        return JSON.stringify(makeValidPluginManifest({
          id: 'gakuactors',
          name: 'GakuActors',
          links: { repository: 'https://github.com/example/GakuActors' },
          release: {
            provider: 'github-releases',
            assetPattern: ['GakuActors-plugin-*.zip'],
            channels: [{ id: 'main', branch: 'main', label: 'Main' }],
          },
        }));
      },
      async fetchBranches() {
        return ['main', 'docs/guide'];
      },
      async fetchBranchForCommit() {
        return null;
      },
      async fetchReleases() {
        return [
          {
            tag_name: 'fork-v5.0.13',
            prerelease: false,
            draft: false,
            target_commitish: 'main',
            published_at: '2026-12-24T00:00:00Z',
            assets: [
              {
                name: 'GakuActors-plugin-v5.0.13.zip',
                browser_download_url: 'https://github.com/example/GakuActors/releases/download/fork-v5.0.13/GakuActors-plugin-v5.0.13.zip',
                size: 3000,
              },
              {
                name: 'GakuActors-plugin-v5.0.13.zip.sha256',
                browser_download_url: 'https://github.com/example/GakuActors/releases/download/fork-v5.0.13/GakuActors-plugin-v5.0.13.zip.sha256',
                size: 65,
              },
            ],
          },
        ];
      },
      async fetchText(url) {
        if (url.endsWith('.sha256')) return `${sidecarHash}\n`;
        return null;
      },
    },
  });
  assert.deepEqual(validateTaggedSnapshot(tagged), []);
  const repoEntry = tagged.repositories[0];
  assert.deepEqual(repoEntry.branches, ['main']);
  assert.equal(repoEntry.defaultChannel, 'main');
  assert.equal(repoEntry.latestRelease.version, 'fork-v5.0.13');
  assert.equal(repoEntry.latestRelease.sha256, sidecarHash);
  assert.equal(repoEntry.channels[0].source, 'explicit');
  assert.equal(repoEntry.channels[0].label, 'Main');
});

test('regression: bilingual withdrawn title with DLL and SHA compare fallback to non-HEAD branch', async () => {
  const betaSha = '8cc8ad004f4d217e0aa69141d6106e80811b2dfc';

  // Verify candidate ordering: tag-prefix match first, other non-integration second, integration last.
  assert.deepEqual(
    orderCandidateBranchesForCommit(['main', 'dev', 'staging', '2.0', 'beta', '1.0'], 'main', 'beta-20261224-8cc8ad0'),
    ['beta', '1.0', '2.0', 'dev', 'staging']
  );

  // Offline CLI exercise with fixtureData.commitCompare and withdrawn bilingual title + DLL present.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-reg-regression-'));
  try {
    const fixturePath = path.join(tmpDir, 'fixture.json');
    const fixture = {
      generatedAt: '2026-12-25T05:00:00Z',
      reposByTopic: {
        'gakuloader-plugin': [
          {
            full_name: 'crested-ezios/GakuMotion',
            html_url: 'https://github.com/crested-ezios/GakuMotion',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 100,
            pushed_at: '2026-12-24T12:00:00Z',
          },
        ],
      },
      manifests: {
        'crested-ezios/GakuMotion': makeValidPluginManifest({
          id: 'gakumotion',
          name: 'GakuMotion',
          links: { repository: 'https://github.com/crested-ezios/GakuMotion' },
          release: {
            provider: 'github-releases',
            assetPattern: 'GakuMotion-*-win-x64.zip',
          },
          install: {
            layout: 'plugins-root',
            entryDll: 'GakuMotion.dll',
            auxiliaryDlls: [],
            preservePaths: [],
          },
        }),
      },
      branches: {
        'crested-ezios/GakuMotion': ['main', 'dev', 'beta'],
      },
      commitBranches: {
        'crested-ezios/GakuMotion': {
          [betaSha]: [],
        },
      },
      commitCompare: {
        'crested-ezios/GakuMotion': {
          [`beta...${betaSha}`]: { status: 'behind' },
          [`dev...${betaSha}`]: { status: 'behind' },
        },
      },
      releases: {
        'crested-ezios/GakuMotion': [
          {
            tag_name: 'v0.2.0',
            name: 'GakuMotion v0.2.0',
            prerelease: false,
            draft: false,
            target_commitish: 'main',
            published_at: '2026-12-20T00:00:00Z',
            assets: [
              {
                name: 'GakuMotion-v0.2.0-win-x64.zip',
                browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/v0.2.0/GakuMotion-v0.2.0-win-x64.zip',
                size: 10000,
              },
            ],
          },
          {
            tag_name: 'v0.2.0-rc.4',
            name: '[已撤回 / Withdrawn] GakuMotion v0.2.0-rc.4',
            prerelease: true,
            draft: false,
            target_commitish: 'main',
            published_at: '2026-12-19T00:00:00Z',
            assets: [
              {
                name: 'GakuMotion.dll',
                browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/v0.2.0-rc.4/GakuMotion.dll',
                size: 5000,
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/v0.2.0-rc.4/SHA256SUMS.txt',
                size: 90,
              },
            ],
          },
          {
            tag_name: 'beta-20261224-8cc8ad0',
            name: 'GakuMotion beta-20261224-8cc8ad0',
            prerelease: true,
            draft: false,
            target_commitish: betaSha,
            published_at: '2026-12-24T10:00:00Z',
            assets: [
              {
                name: 'GakuMotion-beta-20261224-8cc8ad0-win-x64.zip',
                browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/beta-20261224-8cc8ad0/GakuMotion-beta-20261224-8cc8ad0-win-x64.zip',
                size: 12000,
              },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    const outDir = path.join(tmpDir, 'dist-out');
    const crawlRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/crawl-github-tags.mjs'),
        '--offline',
        '--fixtures',
        fixturePath,
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(crawlRes.status, 0, crawlRes.stderr || crawlRes.stdout);

    const tagged = JSON.parse(fs.readFileSync(path.join(outDir, 'tagged.json'), 'utf8'));
    assert.deepEqual(validateTaggedSnapshot(tagged), []);

    const gm = tagged.repositories[0];
    const rc4 = gm.releases.find((r) => r.tag === 'v0.2.0-rc.4');
    assert.ok(rc4);
    assert.equal(rc4.withdrawn, true);
    assert.equal(rc4.downloadUrl, undefined);
    assert.equal(rc4.assetName, undefined);
    assert.equal(rc4.assetKind, undefined);
    assert.equal(rc4.heuristicAsset, undefined);

    const betaRel = gm.releases.find((r) => r.tag === 'beta-20261224-8cc8ad0');
    assert.ok(betaRel);
    assert.equal(betaRel.channel, 'beta');

    assert.deepEqual(gm.channels.map((c) => c.id), ['main', 'beta']);
    const mainCh = gm.channels.find((c) => c.id === 'main');
    const betaCh = gm.channels.find((c) => c.id === 'beta');
    assert.equal(mainCh.latestStable.tag, 'v0.2.0');
    assert.equal(mainCh.latestPrerelease, null);
    assert.equal(betaCh.latestStable, null);
    assert.equal(betaCh.latestPrerelease.tag, 'beta-20261224-8cc8ad0');
    assert.equal(gm.latestRelease.tag, 'v0.2.0');
    assert.equal(gm.latestPrerelease.tag, 'beta-20261224-8cc8ad0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Verify per-repo compare budget (max 8 calls) and SHA caching.
  const compareCalls = [];
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  await runCrawl({
    logger: null,
    provider: {
      generatedAt: '2026-12-25T05:00:00Z',
      async searchByTopic(topic) {
        if (topic !== 'gakuloader-plugin') return [];
        return [{
          full_name: 'example/budget',
          html_url: 'https://github.com/example/budget',
          default_branch: 'main',
          topics: ['gakuloader-plugin'],
        }];
      },
      async fetchManifestRaw() {
        return JSON.stringify(makeValidPluginManifest({
          id: 'example.budget',
          links: { repository: 'https://github.com/example/budget' },
        }));
      },
      async fetchBranches() {
        return ['main', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9', 'b10'];
      },
      async fetchBranchForCommit() {
        return [];
      },
      async fetchBranchContainingCommit(_repo, sha, candidates, _tag, budget) {
        for (const b of candidates) {
          if (budget.remaining <= 0) break;
          budget.remaining -= 1;
          compareCalls.push(`${b}...${sha}`);
        }
        return null;
      },
      async fetchReleases() {
        return [
          {
            tag_name: 'v1.0.0',
            target_commitish: sha1,
            published_at: '2026-12-20T00:00:00Z',
            assets: [],
          },
          {
            tag_name: 'v1.0.1',
            target_commitish: sha1, // duplicate SHA should be cached
            published_at: '2026-12-21T00:00:00Z',
            assets: [],
          },
          {
            tag_name: 'v1.0.2',
            target_commitish: sha2,
            published_at: '2026-12-22T00:00:00Z',
            assets: [],
          },
        ];
      },
    },
  });
  assert.equal(compareCalls.length, 8);
  assert.ok(compareCalls.every((c) => c.endsWith(sha1)));
});

test('bundle.json: Mod-Directory parsing, renamed repo dedup, non-SemVer sort, empty dev branch, and curatedHydrated', async () => {
  // 1. Mod-Directory parsing picks GakuStage/GakuSMM/GakuSRM/fork and excludes unrelated/meta/negative/defunct rows.
  const sampleModDir = [
    '# Gaku-Mod-Tools 模组目录',
    '',
    '### 加载器、插件框架与基础设施',
    '| 项目 | 定位与关系 | 详情 | 最新更新时间 |',
    '| :--- | :--- | :--- | :--- |',
    '| [GakuLoader-API](https://github.com/Gaku-Mod-Tools/GakuLoader-API) | 从 `GakuLoader` 提取的 ABI 头文件契约仓库。 | — | 2026-12-18 |',
    '| [GakuLoader-Registry](https://github.com/Gaku-Mod-Tools/GakuLoader-Registry) | `GakuLoader` 插件市场注册表。 | — | 2026-12-24 |',
    '| [GakuLocalifyReHost](https://github.com/crested-ezios/GakuLocalifyReHost) | 标准 `GakuLoader` ABI v1 宿主插件。（依赖 `GakuLoader`） | — | 2026-12-10 |',
    '',
    '### 摄影、舞台与演出',
    '| 项目 | 定位与关系 | 详情 | 最新更新时间 |',
    '| :--- | :--- | :--- | :--- |',
    '| [GakuMotion](https://github.com/crested-ezios/GakuMotion) / [54yq Fork](https://github.com/54yq/GakuMotion) | 基于 GakuLoader 的演出扩展。 | [详情页](projects/gakumotion.md) | 2026-12-23 |',
    '| [GakuStage](https://github.com/54yq/GakuStage) | 基于 GakuLoader 的 3D Live 舞台宿主插件。（依赖 `GakuLoader`） | — | 2026-12-23 |',
    '| [GakuSMM](https://github.com/yunjiansky-a11y/GakuSMM) | 基于 GakuLoader 的场景模型管理插件。（依赖 `GakuLoader`） | — | 2026-12-22 |',
    '| [GakuSRM](https://github.com/yunjiansky-a11y/GakuSRM) | `GakuSMM` 后继升级版场景资源管理插件。（依赖 `GakuLoader`） | — | 2026-12-22 |',
    '| [gakumas-core](https://github.com/AL-1Skiedo/gakumas-core) | 独立转换管线。（独立上游，不依赖 `GakuLoader`） | — | 2026-12-19 |',
    '| [Gakumas-PMX-Export](https://github.com/mr-quinn33/Gakumas-PMX-Export) | 基于 GakuLoader 的导出工程。（仓库已失效） | — | 已失效 |',
    '',
    '### 自动化与辅助脚本',
    '| 项目 | 定位与关系 | 详情 | 最新更新时间 |',
    '| :--- | :--- | :--- | :--- |',
    '| [MaaGakumasu](https://github.com/SuperWaterGod/MaaGakumasu) | 基于 MaaFramework 的自动化助手。 | — | 2026-12-23 |',
    '| [GkmasObjectManager](https://github.com/AllenHeartcore/GkmasObjectManager) | 资源库 CLI/GUI 工具。 | — | 2026-12-21 |',
    '| [Gakumas_Helper](https://github.com/Kirinigh/Gakumas_Helper) | 培育辅助脚本。 | — | 2026-12-24 |',
    '| [kotones-auto-assistant](https://github.com/XcantloadX/kotones-auto-assistant) | 自动日常脚本。 | — | 2026-12-14 |',
    '| [hiro-gakumas-hero](https://github.com/matto49/hiro-gakumas-hero) | LLM 打牌框架。 | — | 2026-12-21 |',
    '| [gkms-meta-dec](https://github.com/chinosk6/gkms-meta-dec) | 元数据解密工具。 | — | 2025-04-26 |',
    '| [Gakumas_mod](https://github.com/dhlrunner/Gakumas_mod) | 逆向辅助工具。 | — | 2025-03-19 |',
    '| [GakumasAssetExplorer](https://github.com/shun-god/GakumasAssetExplorer) | 资源浏览导出工具。 | — | 2026-12-23 |',
  ].join('\n');

  const parsed = parseModDirectoryReadme(sampleModDir);
  const parsedNames = parsed.map((p) => p.fullName);
  assert.ok(parsedNames.includes('54yq/GakuStage'));
  assert.ok(parsedNames.includes('yunjiansky-a11y/GakuSMM'));
  assert.ok(parsedNames.includes('yunjiansky-a11y/GakuSRM'));
  assert.ok(parsedNames.includes('54yq/GakuMotion'));
  assert.ok(parsedNames.includes('crested-ezios/GakuLocalifyReHost'));
  for (const excluded of [
    'SuperWaterGod/MaaGakumasu',
    'AllenHeartcore/GkmasObjectManager',
    'Kirinigh/Gakumas_Helper',
    'XcantloadX/kotones-auto-assistant',
    'matto49/hiro-gakumas-hero',
    'chinosk6/gkms-meta-dec',
    'dhlrunner/Gakumas_mod',
    'shun-god/GakumasAssetExplorer',
    'AL-1Skiedo/gakumas-core',
    'Gaku-Mod-Tools/GakuLoader-API',
    'Gaku-Mod-Tools/GakuLoader-Registry',
    'mr-quinn33/Gakumas-PMX-Export',
  ]) {
    assert.ok(!parsedNames.includes(excluded), `Should exclude ${excluded}`);
  }
  const forkEntry = parsed.find((p) => p.fullName === '54yq/GakuMotion');
  assert.deepEqual(forkEntry.upstream, {
    repository: 'https://github.com/crested-ezios/GakuMotion',
    relationship: 'fork',
    authors: ['crested-ezios'],
  });
  assert.equal(forkEntry.modDirectory.section, '摄影、舞台与演出');
  assert.equal(forkEntry.modDirectory.updatedDate, '2026-12-23');
  assert.equal(forkEntry.modDirectory.hasGakuLoaderHint, true);

  // 2. README summary extraction skips badges/headings/HTML/language switcher.
  assert.equal(
    extractReadmeSummary([
      '**简体中文** | [English](README.en.md)',
      '',
      '# GakuStage',
      '[![CI](https://example.com/badge.svg)](https://example.com)',
      '<div align="center">logo</div>',
      '> quote line',
      'A **3D Live** stage plugin for [GakuLoader](https://github.com/Gaku-Mod-Tools/GakuLoader).',
      'Second line ignored.',
    ].join('\n')),
    'A 3D Live stage plugin for GakuLoader.'
  );

  // 3. Non-SemVer tag sorting (54yq/GakuMotion: fork-v5.0.13 vs fork-v4.6.21-web).
  const v5 = { tag: 'fork-v5.0.13', version: 'fork-v5.0.13', publishedAt: '2026-12-16T00:00:00Z' };
  const v4 = { tag: 'fork-v4.6.21-web', version: 'fork-v4.6.21-web', publishedAt: '2026-12-04T00:00:00Z' };
  assert.deepEqual([v4, v5].sort(compareReleaseRecords).map((r) => r.tag), ['fork-v5.0.13', 'fork-v4.6.21-web']);
  assert.deepEqual([v5, v4].sort(compareReleaseRecords).map((r) => r.tag), ['fork-v5.0.13', 'fork-v4.6.21-web']);

  // 4. Empty auto-derived dev branch is omitted from channels[], while explicit empty channel is kept.
  const emptyAuto = classifyReleasesIntoChannels({
    manifest: makeValidPluginManifest({ id: 'gakumotion', release: { provider: 'github-releases' } }),
    defaultBranch: 'main',
    branches: ['main', 'dev', 'beta'],
    releases: [
      {
        tag_name: 'v0.2.0',
        target_commitish: 'main',
        published_at: '2026-12-20T00:00:00Z',
        assets: [
          {
            name: 'GakuMotion-v0.2.0-win-x64.zip',
            browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/v0.2.0/GakuMotion-v0.2.0-win-x64.zip',
            size: 1000,
          },
        ],
      },
    ],
  });
  assert.deepEqual(emptyAuto.channels.map((c) => c.id), ['main']);

  const explicitEmpty = classifyReleasesIntoChannels({
    manifest: makeValidPluginManifest({
      id: 'sample.explicit',
      release: {
        provider: 'github-releases',
        channels: [
          { id: 'main', branch: 'main' },
          { id: 'nightly', branch: 'nightly' },
        ],
      },
    }),
    defaultBranch: 'main',
    branches: ['main', 'dev', 'nightly'],
    releases: [],
  });
  assert.deepEqual(explicitEmpty.channels.map((c) => c.id), ['main', 'nightly']);

  // 5. Full offline CLI bundle.json run with renamed repo dedup (GakuSMM -> GakuSRM) + curatedHydrated.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-bundle-test-'));
  try {
    const regDir = path.join(tmpDir, 'reg');
    fs.mkdirSync(regDir, { recursive: true });
    const officialFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'official',
      updatedAt: '2026-12-25T00:00:00Z',
      packages: [
        {
          id: 'gakuloader.core',
          kind: 'loader',
          systemPlugin: false,
          name: 'GakuLoader',
          summary: 'Core loader',
          authors: ['crested-ezios'],
          license: 'GPL-3.0-only',
          repository: 'https://github.com/Gaku-Mod-Tools/GakuLoader',
          manifestUrl: 'https://raw.githubusercontent.com/Gaku-Mod-Tools/GakuLoader/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'github-releases', assetPattern: 'GakuLoader-*-win-x64.zip' },
          install: { layout: 'game-root-allowlist', allowlist: ['version.dll'] },
          latest: null,
        },
      ],
    };
    const curatedFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'curated',
      updatedAt: '2026-12-25T00:00:00Z',
      packages: [
        {
          id: 'gakumotion',
          kind: 'plugin',
          systemPlugin: false,
          name: 'GakuMotion',
          summary: 'Motion plugin',
          authors: ['crested-ezios'],
          license: 'MIT',
          repository: 'https://github.com/crested-ezios/GakuMotion',
          manifestUrl: 'https://raw.githubusercontent.com/crested-ezios/GakuMotion/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'github-releases', assetPattern: 'GakuMotion-*-win-x64.zip' },
          install: { layout: 'plugins-root', entryDll: 'GakuMotion.dll' },
          latest: null,
        },
        {
          id: 'gakumas.localify',
          kind: 'plugin',
          systemPlugin: false,
          name: 'gkms-localify-dmm',
          summary: 'Gitee plugin',
          authors: ['chinosk'],
          license: 'GPL-3.0-only',
          repository: 'https://gitee.com/Abstergo_Ezios/gkms-localify-dmm',
          manifestUrl: 'https://gitee.com/Abstergo_Ezios/gkms-localify-dmm/raw/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'gitee-releases', assetPattern: 'GakuLocalify-*-win-x64.zip' },
          install: { layout: 'plugins-root', entryDll: 'GakuLocalify.dll' },
          latest: null,
        },
      ],
    };
    const withdrawnFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'withdrawn',
      updatedAt: '2026-12-25T00:00:00Z',
      entries: [],
    };
    const compatibilityFeed = {
      schema: 'gakuloader-compatibility/1',
      updatedAt: '2026-12-25T00:00:00Z',
      entries: [],
    };
    fs.writeFileSync(path.join(regDir, 'official.json'), JSON.stringify(officialFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'curated.json'), JSON.stringify(curatedFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'withdrawn.json'), JSON.stringify(withdrawnFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'compatibility.json'), JSON.stringify(compatibilityFeed), 'utf8');

    const fixturePath = path.join(tmpDir, 'fixture.json');
    const fixture = {
      generatedAt: '2026-12-25T07:00:00Z',
      modDirectoryReadme: sampleModDir,
      reposByTopic: {
        'gakuloader-plugin': [
          {
            full_name: 'crested-ezios/GakuMotion',
            html_url: 'https://github.com/crested-ezios/GakuMotion',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 50,
            pushed_at: '2026-12-24T00:00:00Z',
          },
        ],
      },
      manifests: {
        'crested-ezios/GakuMotion': makeValidPluginManifest({
          id: 'gakumotion',
          name: 'GakuMotion',
          links: { repository: 'https://github.com/crested-ezios/GakuMotion' },
          release: { provider: 'github-releases', assetPattern: 'GakuMotion-*-win-x64.zip' },
        }),
      },
      repoMeta: {
        'yunjiansky-a11y/GakuSMM': {
          full_name: 'yunjiansky-a11y/GakuSRM', // Redirected/renamed canonical repo!
          html_url: 'https://github.com/yunjiansky-a11y/GakuSRM',
          default_branch: 'main',
          description: 'Scene resource manager',
          stargazers_count: 25,
          pushed_at: '2026-12-22T00:00:00Z',
          owner: { login: 'yunjiansky-a11y', html_url: 'https://github.com/yunjiansky-a11y' },
        },
        'yunjiansky-a11y/GakuSRM': {
          full_name: 'yunjiansky-a11y/GakuSRM',
          html_url: 'https://github.com/yunjiansky-a11y/GakuSRM',
          default_branch: 'main',
          description: 'Scene resource manager',
          stargazers_count: 25,
          pushed_at: '2026-12-22T00:00:00Z',
          owner: { login: 'yunjiansky-a11y', html_url: 'https://github.com/yunjiansky-a11y' },
        },
        '54yq/GakuStage': {
          full_name: '54yq/GakuStage',
          html_url: 'https://github.com/54yq/GakuStage',
          default_branch: 'main',
          description: '3D Live Stage plugin',
          stargazers_count: 40,
          pushed_at: '2026-12-23T00:00:00Z',
          owner: { login: '54yq', html_url: 'https://github.com/54yq' },
        },
        '54yq/GakuMotion': {
          full_name: '54yq/GakuMotion',
          html_url: 'https://github.com/54yq/GakuMotion',
          default_branch: 'main',
          description: 'GakuMotion fork',
          stargazers_count: 12,
          pushed_at: '2026-12-16T00:00:00Z',
          owner: { login: '54yq', html_url: 'https://github.com/54yq' },
        },
      },
      readmes: {
        '54yq/GakuStage': '# GakuStage\n\nLive stage host plugin for GakuLoader.',
      },
      branches: {
        'crested-ezios/GakuMotion': ['main', 'dev'],
        'Gaku-Mod-Tools/GakuLoader': ['main', 'dev'],
        '54yq/GakuStage': ['main'],
        '54yq/GakuMotion': ['main'],
        'yunjiansky-a11y/GakuSRM': ['main'],
      },
      releases: {
        'crested-ezios/GakuMotion': [
          {
            tag_name: 'v0.2.0',
            target_commitish: 'main',
            published_at: '2026-12-20T00:00:00Z',
            body: 'Huge release notes body that should never appear in bundle.json',
            assets: [
              {
                name: 'GakuMotion-v0.2.0-win-x64.zip',
                browser_download_url: 'https://github.com/crested-ezios/GakuMotion/releases/download/v0.2.0/GakuMotion-v0.2.0-win-x64.zip',
                size: 1000,
              },
            ],
          },
        ],
        'Gaku-Mod-Tools/GakuLoader': [
          {
            tag_name: 'v1.3.0',
            target_commitish: 'main',
            published_at: '2026-12-18T00:00:00Z',
            assets: [
              {
                name: 'GakuLoader-v1.3.0-win-x64.zip',
                browser_download_url: 'https://github.com/Gaku-Mod-Tools/GakuLoader/releases/download/v1.3.0/GakuLoader-v1.3.0-win-x64.zip',
                size: 5000,
              },
            ],
          },
        ],
        '54yq/GakuStage': [
          {
            tag_name: 'v2.1.0',
            target_commitish: 'main',
            published_at: '2026-12-23T00:00:00Z',
            assets: [
              {
                name: 'GakuStage-v2.1.0-minimal.zip',
                browser_download_url: 'https://github.com/54yq/GakuStage/releases/download/v2.1.0/GakuStage-v2.1.0-minimal.zip',
                size: 2000,
              },
            ],
          },
        ],
        '54yq/GakuMotion': [
          {
            tag_name: 'fork-v4.6.21-web',
            target_commitish: 'main',
            published_at: '2026-12-04T00:00:00Z',
            assets: [
              {
                name: 'GakuMotion-fork-v4.6.21-web.zip',
                browser_download_url: 'https://github.com/54yq/GakuMotion/releases/download/fork-v4.6.21-web/GakuMotion-fork-v4.6.21-web.zip',
                size: 3000,
              },
            ],
          },
          {
            tag_name: 'fork-v5.0.13',
            target_commitish: 'main',
            published_at: '2026-12-16T00:00:00Z',
            assets: [
              {
                name: 'GakuMotion-fork-v5.0.13.zip',
                browser_download_url: 'https://github.com/54yq/GakuMotion/releases/download/fork-v5.0.13/GakuMotion-fork-v5.0.13.zip',
                size: 3100,
              },
            ],
          },
        ],
        'yunjiansky-a11y/GakuSRM': [],
      },
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    const outDir = path.join(tmpDir, 'dist-out');
    const crawlRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/crawl-github-tags.mjs'),
        '--offline',
        '--fixtures',
        fixturePath,
        '--registry-dir',
        regDir,
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(crawlRes.status, 0, crawlRes.stderr || crawlRes.stdout);

    const bundle = JSON.parse(fs.readFileSync(path.join(outDir, 'bundle.json'), 'utf8'));
    assert.deepEqual(validateBundleSnapshot(bundle), []);
    assert.equal(bundle.schema, 'gakuloader-bundle/1');
    assert.equal(bundle.discovered.schema, 'gakuloader-discovered/1');

    // Renamed GakuSMM -> GakuSRM produces exactly 1 entry with canonical GakuSRM metadata.
    const srmEntries = bundle.discovered.repositories.filter(
      (r) => r.fullName.toLowerCase().includes('gakusmm') || r.fullName.toLowerCase().includes('gakusrm')
    );
    assert.equal(srmEntries.length, 1);
    assert.equal(srmEntries[0].fullName, 'yunjiansky-a11y/GakuSRM');
    assert.equal(srmEntries[0].modDirectory.name, 'GakuSRM');
    assert.equal(srmEntries[0].hasPluginManifest, false);
    assert.equal(srmEntries[0].hasPublishedRelease, false);

    // tagged crested-ezios/GakuMotion is skipped in discovered and curatedHydrated, and empty dev branch omitted.
    assert.ok(!bundle.discovered.repositories.some((r) => r.fullName === 'crested-ezios/GakuMotion'));
    assert.deepEqual(bundle.tagged.repositories[0].channels.map((c) => c.id), ['main']);
    assert.ok(!('releaseNotes' in bundle.tagged.repositories[0].releases[0]));
    assert.ok(!('body' in bundle.tagged.repositories[0].releases[0]));

    // 54yq/GakuMotion picks fork-v5.0.13 over fork-v4.6.21-web by publishedAt.
    const gmFork = bundle.discovered.repositories.find((r) => r.fullName === '54yq/GakuMotion');
    assert.ok(gmFork);
    assert.equal(gmFork.channels[0].latestStable.tag, 'fork-v5.0.13');
    assert.equal(gmFork.upstream.repository, 'https://github.com/crested-ezios/GakuMotion');

    // 54yq/GakuStage has summaryFromReadme and heuristic minimal zip.
    const gakuStage = bundle.discovered.repositories.find((r) => r.fullName === '54yq/GakuStage');
    assert.ok(gakuStage);
    assert.equal(gakuStage.summaryFromReadme, 'Live stage host plugin for GakuLoader.');
    assert.equal(gakuStage.hasPublishedRelease, true);
    assert.equal(gakuStage.channels[0].latestStable.assetName, 'GakuStage-v2.1.0-minimal.zip');

    // curatedHydrated contains GakuLoader (not in tagged), skips GakuMotion (in tagged) and Gitee repo.
    assert.deepEqual(Object.keys(bundle.curatedHydrated.repositories), ['gaku-mod-tools/gakuloader']);
    const hydratedLoader = bundle.curatedHydrated.repositories['gaku-mod-tools/gakuloader'];
    assert.equal(hydratedLoader.hasPublishedRelease, true);
    assert.deepEqual(hydratedLoader.channels.map((c) => c.id), ['main']);
    assert.equal(hydratedLoader.channels[0].latestStable.tag, 'v1.3.0');

    // validate-registry --dist-dir validates bundle.json when present.
    const validateRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/validate-registry.mjs'), '--dist-dir', outDir],
      { encoding: 'utf8' }
    );
    assert.equal(validateRes.status, 0, validateRes.stderr || validateRes.stdout);
    assert.match(validateRes.stdout, /bundle\.json/);

    // Older dist dir without bundle.json still passes --dist-dir validation.
    fs.unlinkSync(path.join(outDir, 'bundle.json'));
    const validateLegacyRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/validate-registry.mjs'), '--dist-dir', outDir],
      { encoding: 'utf8' }
    );
    assert.equal(validateLegacyRes.status, 0, validateLegacyRes.stderr || validateLegacyRes.stdout);

    // Invalid bundle fails validation.
    const badBundle = structuredClone(bundle);
    badBundle.schema = 'wrong/1';
    badBundle.curatedHydrated.repositories['Upper/Case'] = badBundle.curatedHydrated.repositories['gaku-mod-tools/gakuloader'];
    const badErrors = validateBundleSnapshot(badBundle);
    assert.ok(badErrors.some((e) => e.includes('schema')));
    assert.ok(badErrors.some((e) => e.includes('lowercased')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('encodeSafeIconDataUrl enforces size, MIME allowlist, and SVG sanitization', () => {
  const safeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>', 'utf8');
  const svgUrl = encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.svg', safeSvg, 'image/svg+xml; charset=utf-8');
  assert.equal(svgUrl, `data:image/svg+xml;base64,${safeSvg.toString('base64')}`);

  const svgFromExt = encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.svg', safeSvg);
  assert.equal(svgFromExt, `data:image/svg+xml;base64,${safeSvg.toString('base64')}`);

  const svgTextPlain = encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.svg', safeSvg, 'text/plain; charset=utf-8');
  assert.equal(svgTextPlain, `data:image/svg+xml;base64,${safeSvg.toString('base64')}`);

  // Valid PNG (minimal 1x1 header bytes)
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const pngUrl = encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.png', pngBuf, 'image/png');
  assert.equal(pngUrl, `data:image/png;base64,${pngBuf.toString('base64')}`);

  // Dangerous SVGs rejected
  const unsafeSvgs = [
    '<svg><script>alert(1)</script></svg>',
    '<svg><SCRIPT>alert(1)</SCRIPT></svg>',
    '<svg onclick="alert(1)"></svg>',
    '<svg\nonload=alert(1)></svg>',
    '<svg><a href="javascript:alert(1)">x</a></svg>',
    '<svg><a href="JAVASCRIPT :void(0)">x</a></svg>',
    '<svg><foreignObject><div>hi</div></foreignObject></svg>',
    '<svg><foreignobject></foreignobject></svg>',
  ];
  for (const bad of unsafeSvgs) {
    assert.equal(
      encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/bad.svg', Buffer.from(bad, 'utf8'), 'image/svg+xml'),
      null,
      `Expected SVG rejection for: ${bad}`
    );
  }

  // Oversized (>64 KB) and empty buffers rejected; exact 64 KB accepted
  const exact64k = Buffer.alloc(64 * 1024, 0x41);
  assert.ok(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/exact.png', exact64k, 'image/png'));
  const over64k = Buffer.alloc(64 * 1024 + 1, 0x41);
  assert.equal(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/big.png', over64k, 'image/png'), null);
  assert.equal(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/empty.png', Buffer.alloc(0), 'image/png'), null);

  // Unsupported MIME types and non-HTTPS URLs rejected
  assert.equal(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/anim.gif', pngBuf, 'image/gif'), null);
  assert.equal(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.png', pngBuf, 'text/html'), null);
  assert.equal(encodeSafeIconDataUrl('https://raw.githubusercontent.com/a/b/main/icon.bmp', pngBuf), null);
  assert.equal(encodeSafeIconDataUrl('http://raw.githubusercontent.com/a/b/main/icon.png', pngBuf, 'image/png'), null);
});

test('offline bundle.json inlines deduplicated icons, skips unsafe/missing icons, and validates icons schema', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-icons-test-'));
  try {
    const regDir = path.join(tmpDir, 'reg');
    fs.mkdirSync(regDir, { recursive: true });

    const sharedIconRawUrl = 'https://raw.githubusercontent.com/crested-ezios/GakuMotion/main/assets/icon.svg';
    const pngIconUrl = 'https://example.com/shared-icon.png';
    const unsafeSvgUrl = 'https://raw.githubusercontent.com/example/unsafe/main/assets/bad.svg';
    const missingIconUrl = 'https://raw.githubusercontent.com/example/missing/main/assets/missing.png';
    const giteeIconUrl = 'https://gitee.com/Abstergo_Ezios/gkms-localify-dmm/raw/main/assets/icon.png';

    const safeSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const giteePngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);

    const officialFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'official',
      updatedAt: '2026-12-25T00:00:00Z',
      packages: [
        {
          id: 'gaku.shared',
          kind: 'system-plugin',
          systemPlugin: true,
          name: 'GakuShared',
          summary: 'Shares png icon',
          authors: ['tester'],
          license: 'MIT',
          icon: pngIconUrl,
          iconDark: missingIconUrl,
          repository: 'https://github.com/example/shared',
          manifestUrl: 'https://raw.githubusercontent.com/example/shared/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'github-releases', assetPattern: 'GakuShared-*.zip' },
          install: { layout: 'plugins-root', entryDll: 'GakuShared.dll' },
          latest: null,
        },
      ],
    };
    const curatedFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'curated',
      updatedAt: '2026-12-25T00:00:00Z',
      packages: [
        {
          id: 'gakumotion',
          kind: 'plugin',
          systemPlugin: false,
          name: 'GakuMotion',
          summary: 'Motion plugin',
          authors: ['crested-ezios'],
          license: 'MIT',
          icon: 'assets/icon.svg',
          iconDark: pngIconUrl,
          repository: 'https://github.com/crested-ezios/GakuMotion',
          defaultBranch: 'main',
          manifestUrl: 'https://raw.githubusercontent.com/crested-ezios/GakuMotion/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'github-releases', assetPattern: 'GakuMotion-*.zip' },
          install: { layout: 'plugins-root', entryDll: 'GakuMotion.dll' },
          latest: null,
        },
        {
          id: 'gakumas.localify',
          kind: 'plugin',
          systemPlugin: false,
          name: 'gkms-localify-dmm',
          summary: 'Gitee plugin',
          authors: ['chinosk'],
          license: 'GPL-3.0-only',
          icon: 'assets/icon.png',
          repository: 'https://gitee.com/Abstergo_Ezios/gkms-localify-dmm',
          defaultBranch: 'main',
          manifestUrl: 'https://gitee.com/Abstergo_Ezios/gkms-localify-dmm/raw/main/gakuloader-plugin.json',
          compatibility: { abiVersion: 1 },
          release: { provider: 'gitee-releases', assetPattern: 'GakuLocalify-*.zip' },
          install: { layout: 'plugins-root', entryDll: 'GakuLocalify.dll' },
          latest: null,
        },
      ],
    };
    const withdrawnFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'withdrawn',
      updatedAt: '2026-12-25T00:00:00Z',
      entries: [],
    };
    const compatibilityFeed = {
      schema: 'gakuloader-compatibility/1',
      updatedAt: '2026-12-25T00:00:00Z',
      entries: [],
    };
    fs.writeFileSync(path.join(regDir, 'official.json'), JSON.stringify(officialFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'curated.json'), JSON.stringify(curatedFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'withdrawn.json'), JSON.stringify(withdrawnFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'compatibility.json'), JSON.stringify(compatibilityFeed), 'utf8');

    const fixturePath = path.join(tmpDir, 'fixture.json');
    const fixture = {
      generatedAt: '2026-12-25T09:00:00Z',
      modDirectoryReadme: [
        '### 插件',
        '| 项目 | 定位与关系 | 详情 | 最新更新时间 |',
        '| :--- | :--- | :--- | :--- |',
        '| [GakuStage](https://github.com/54yq/GakuStage) | 基于 GakuLoader 的舞台插件。（依赖 `GakuLoader`） | — | 2026-12-23 |',
      ].join('\n'),
      reposByTopic: {
        'gakuloader-plugin': [
          {
            full_name: 'crested-ezios/GakuMotion',
            html_url: 'https://github.com/crested-ezios/GakuMotion',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 50,
            pushed_at: '2026-12-24T00:00:00Z',
          },
          {
            full_name: 'example/unsafe',
            html_url: 'https://github.com/example/unsafe',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 1,
            pushed_at: '2026-12-24T00:00:00Z',
          },
        ],
      },
      repoMeta: {
        '54yq/GakuStage': {
          full_name: '54yq/GakuStage',
          html_url: 'https://github.com/54yq/GakuStage',
          default_branch: 'main',
          description: 'Stage plugin',
          stargazers_count: 40,
          pushed_at: '2026-12-23T00:00:00Z',
          owner: { login: '54yq', html_url: 'https://github.com/54yq' },
        },
      },
      manifests: {
        'crested-ezios/GakuMotion': makeValidPluginManifest({
          id: 'gakumotion',
          name: 'GakuMotion',
          icon: 'assets/icon.svg',
          iconDark: pngIconUrl,
          links: { repository: 'https://github.com/crested-ezios/GakuMotion' },
        }),
        'example/unsafe': makeValidPluginManifest({
          id: 'example.unsafe',
          name: 'Unsafe',
          icon: 'assets/bad.svg',
          links: { repository: 'https://github.com/example/unsafe' },
        }),
        '54yq/GakuStage': makeValidPluginManifest({
          id: 'gakustage',
          name: 'GakuStage',
          icon: 'assets/stage.svg',
          links: { repository: 'https://github.com/54yq/GakuStage' },
        }),
      },
      releases: {},
      binaryAssets: {
        [sharedIconRawUrl]: safeSvg,
        [pngIconUrl]: pngBuf.toString('base64'),
        [unsafeSvgUrl]: '<svg><script>alert(1)</script></svg>',
        [giteeIconUrl]: giteePngBuf.toString('base64'),
        'https://raw.githubusercontent.com/54yq/GakuStage/main/assets/stage.svg': safeSvg,
      },
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    const outDir = path.join(tmpDir, 'dist-out');
    const crawlRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/crawl-github-tags.mjs'),
        '--offline',
        '--fixtures',
        fixturePath,
        '--registry-dir',
        regDir,
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(crawlRes.status, 0, crawlRes.stderr || crawlRes.stdout);

    const bundle = JSON.parse(fs.readFileSync(path.join(outDir, 'bundle.json'), 'utf8'));
    assert.deepEqual(validateBundleSnapshot(bundle), []);

    const keys = Object.keys(bundle.icons);
    assert.deepEqual(keys, [
      pngIconUrl,
      giteeIconUrl,
      'https://raw.githubusercontent.com/54yq/GakuStage/main/assets/stage.svg',
      sharedIconRawUrl,
    ].sort((a, b) => a.localeCompare(b, 'en')));
    assert.equal(bundle.icons[sharedIconRawUrl], `data:image/svg+xml;base64,${Buffer.from(safeSvg, 'utf8').toString('base64')}`);
    assert.equal(bundle.icons[pngIconUrl], `data:image/png;base64,${pngBuf.toString('base64')}`);
    assert.equal(bundle.icons[giteeIconUrl], `data:image/png;base64,${giteePngBuf.toString('base64')}`);
    assert.equal(bundle.icons[unsafeSvgUrl], undefined);
    assert.equal(bundle.icons[missingIconUrl], undefined);

    // Schema rejects invalid bundle.icons keys and values
    const badIconsType = structuredClone(bundle);
    badIconsType.icons = [];
    assert.ok(validateBundleSnapshot(badIconsType).some((e) => e.includes('icons must be an object')));

    const badIconKey = structuredClone(bundle);
    badIconKey.icons = { 'http://example.com/icon.png': bundle.icons[pngIconUrl] };
    assert.ok(validateBundleSnapshot(badIconKey).some((e) => e.includes('https://')));

    const badIconValue = structuredClone(bundle);
    badIconValue.icons = { [pngIconUrl]: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' };
    assert.ok(validateBundleSnapshot(badIconValue).some((e) => e.includes('base64 image data URL')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const method = entry.method ?? 0;
    const compressedBuf = method === 8 ? zlib.deflateRawSync(dataBuf) : dataBuf;
    const reportedUncompressed = entry.uncompressedSizeOverride ?? dataBuf.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(reportedUncompressed, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressedBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(0, 16);
    cdHeader.writeUInt32LE(compressedBuf.length, 20);
    cdHeader.writeUInt32LE(reportedUncompressed, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('manifest.permissions validation allows controlled unique allowlist and rejects invalid entries', () => {
  assert.deepEqual(validatePluginManifest(makeValidPluginManifest({ permissions: [] })), []);
  assert.deepEqual(
    validatePluginManifest(makeValidPluginManifest({ permissions: [...VALID_PERMISSIONS] })),
    []
  );
  assert.deepEqual(
    validatePluginManifest(makeValidPluginManifest({ permissions: ['network', 'game-hooks', 'rendering'] })),
    []
  );

  const badPermissions = [
    ['non-array', 'network'],
    ['unknown permission', ['network', 'admin']],
    ['duplicate permission', ['network', 'network']],
    ['non-string item', ['network', 123]],
  ];
  for (const [label, permissions] of badPermissions) {
    const errs = validatePluginManifest(makeValidPluginManifest({ permissions }), label);
    assert.ok(errs.some((e) => e.includes('permissions')), `Expected permissions error for: ${label}`);
  }
});

test('withdrawn.json expiresAt, forceDisable, and minSafeVersion validation', () => {
  const validWithdrawn = {
    schema: 'gakuloader-registry/1',
    feed: 'withdrawn',
    updatedAt: '2026-12-25T10:00:00Z',
    expiresAt: '2027-01-25T10:00:00Z',
    entries: [
      {
        id: 'bad.plugin',
        severity: 'critical',
        reason: 'Remote crash vulnerability',
        withdrawnAt: '2026-12-25T09:00:00Z',
        affectedVersions: '<1.2.0',
        forceDisable: true,
        minSafeVersion: '1.2.0',
      },
      {
        id: 'old.plugin',
        severity: 'deprecated',
        reason: 'Deprecated',
        withdrawnAt: '2026-12-25T09:00:00Z',
        forceDisable: false,
      },
    ],
  };
  assert.deepEqual(validateWithdrawnFeed(validWithdrawn), []);

  const invalidWithdrawn = {
    schema: 'gakuloader-registry/1',
    feed: 'withdrawn',
    updatedAt: '2026-12-25T10:00:00Z',
    expiresAt: 'not-a-timestamp',
    entries: [
      {
        id: 'bad.plugin',
        severity: 'critical',
        reason: 'Broken',
        withdrawnAt: '2026-12-25T09:00:00Z',
        forceDisable: 'yes',
        minSafeVersion: '>=1.2.0',
      },
    ],
  };
  const errs = validateWithdrawnFeed(invalidWithdrawn);
  assert.ok(errs.some((e) => e.includes('expiresAt')));
  assert.ok(errs.some((e) => e.includes('forceDisable')));
  assert.ok(errs.some((e) => e.includes('minSafeVersion')));
});

test('extractZipEntriesForHashing supports STORE, DEFLATE, historical manifest, fallback matching, and bomb guard', () => {
  const dllBytes = Buffer.from('MZ-SAMPLE-PLUGIN-BINARY-CONTENT-STORE');
  const expectedDllHash = crypto.createHash('sha256').update(dllBytes).digest('hex');
  const historicalManifest = {
    schema: 'gakuloader-plugin/1',
    id: 'sample.plugin',
    compatibility: {
      minLoaderVersion: '>=1.0.0',
      abiVersion: 1,
    },
    install: {
      layout: 'plugins-root',
      entryDll: 'SamplePlugin.dll',
    },
  };

  // STORE entry + root gakuloader-plugin.json
  const storeZip = makeTestZip([
    { name: 'gakuloader-plugin.json', data: JSON.stringify(historicalManifest), method: 0 },
    { name: 'SamplePlugin.dll', data: dllBytes, method: 0 },
  ]);
  const storeResult = extractZipEntriesForHashing(storeZip, { entryDll: 'sampleplugin.dll' });
  assert.equal(storeResult.dll.name, 'SamplePlugin.dll');
  assert.equal(storeResult.dll.sha256, expectedDllHash);
  assert.equal(storeResult.manifest.compatibility.minLoaderVersion, '>=1.0.0');
  assert.equal(storeResult.manifest.compatibility.abiVersion, 1);

  // DEFLATE nested entry + compressed manifest
  const deflateDllBytes = Buffer.from('MZ-DEFLATE-SAMPLE-PLUGIN-BINARY-CONTENT'.repeat(10));
  const expectedDeflateHash = crypto.createHash('sha256').update(deflateDllBytes).digest('hex');
  const deflateZip = makeTestZip([
    { name: 'gakuloader-plugin.json', data: JSON.stringify(historicalManifest), method: 8 },
    { name: 'plugins/SamplePlugin.dll', data: deflateDllBytes, method: 8 },
  ]);
  const deflateResult = extractZipEntriesForHashing(deflateZip, { entryDll: 'SamplePlugin.dll' });
  assert.equal(deflateResult.dll.name, 'SamplePlugin.dll');
  assert.equal(deflateResult.dll.path, 'plugins/SamplePlugin.dll');
  assert.equal(deflateResult.dll.sha256, expectedDeflateHash);
  assert.equal(deflateResult.manifest.compatibility.abiVersion, 1);

  // Fallback without entryDll picks single non-loader DLL
  const singleZip = makeTestZip([
    { name: 'WebView2Loader.dll', data: Buffer.from('loader'), method: 0 },
    { name: 'OnlyPlugin.dll', data: dllBytes, method: 8 },
  ]);
  const singleResult = extractZipEntriesForHashing(singleZip);
  assert.equal(singleResult.dll.name, 'OnlyPlugin.dll');
  assert.equal(singleResult.dll.sha256, expectedDllHash);

  // Fallback with multiple DLLs picks repo-name-matching DLL
  const multiZip = makeTestZip([
    { name: 'Helper.dll', data: Buffer.from('helper'), method: 0 },
    { name: 'GakuStage.dll', data: dllBytes, method: 0 },
  ]);
  const multiResult = extractZipEntriesForHashing(multiZip, { repoName: 'gakustage' });
  assert.equal(multiResult.dll.name, 'GakuStage.dll');
  assert.equal(multiResult.dll.sha256, expectedDllHash);

  // Zip bomb guard: central directory claiming > 32 MB is rejected
  const claimedHugeZip = makeTestZip([
    {
      name: 'Bomb.dll',
      data: Buffer.from('tiny'),
      method: 8,
      uncompressedSizeOverride: MAX_ZIP_ENTRY_BYTES + 1,
    },
  ]);
  assert.equal(extractZipEntriesForHashing(claimedHugeZip, { entryDll: 'Bomb.dll' }).dll, null);

  // Corrupted/oversized actual DEFLATE output (> 32 MB) even when CD lies is aborted safely
  const realHugeZip = makeTestZip([
    {
      name: 'RealBomb.dll',
      data: Buffer.alloc(MAX_ZIP_ENTRY_BYTES + 64, 0x41),
      method: 8,
      uncompressedSizeOverride: 16,
    },
  ]);
  assert.equal(extractZipEntriesForHashing(realHugeZip, { entryDll: 'RealBomb.dll' }).dll, null);
});

test('offline bundle.json emits sorted dllHashes, historical compatibility, direct DLL hash, skips >30MB, and validates negative cases', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaku-dllhash-test-'));
  try {
    const regDir = path.join(tmpDir, 'reg');
    fs.mkdirSync(regDir, { recursive: true });

    const zipDllBytes = Buffer.from('MZ-ZIP-PLUGIN-V1.0.0');
    const zipDllHash = crypto.createHash('sha256').update(zipDllBytes).digest('hex');
    const directDllBytes = Buffer.from('MZ-DIRECT-PLUGIN-V1.0.0');
    const directDllHash = crypto.createHash('sha256').update(directDllBytes).digest('hex');

    const v1Zip = makeTestZip([
      {
        name: 'gakuloader-plugin.json',
        data: JSON.stringify({
          schema: 'gakuloader-plugin/1',
          id: 'zip.plugin',
          compatibility: { minLoaderVersion: '>=1.0.0', abiVersion: 1 },
          install: { layout: 'plugins-root', entryDll: 'ZipPlugin.dll' },
        }),
        method: 8,
      },
      { name: 'ZipPlugin.dll', data: zipDllBytes, method: 8 },
    ]);

    const officialFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'official',
      updatedAt: '2026-12-25T10:00:00Z',
      packages: [],
    };
    const curatedFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'curated',
      updatedAt: '2026-12-25T10:00:00Z',
      packages: [],
    };
    const withdrawnFeed = {
      schema: 'gakuloader-registry/1',
      feed: 'withdrawn',
      updatedAt: '2026-12-25T10:00:00Z',
      expiresAt: '2027-01-25T10:00:00Z',
      entries: [
        {
          id: 'zip.plugin',
          severity: 'high',
          reason: 'Bad v0.9.0 build',
          withdrawnAt: '2026-12-24T00:00:00Z',
          affectedVersions: '=0.9.0',
          forceDisable: true,
          minSafeVersion: '1.0.0',
        },
      ],
    };
    const compatibilityFeed = {
      schema: 'gakuloader-compatibility/1',
      updatedAt: '2026-12-25T10:00:00Z',
      entries: [],
    };
    fs.writeFileSync(path.join(regDir, 'official.json'), JSON.stringify(officialFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'curated.json'), JSON.stringify(curatedFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'withdrawn.json'), JSON.stringify(withdrawnFeed), 'utf8');
    fs.writeFileSync(path.join(regDir, 'compatibility.json'), JSON.stringify(compatibilityFeed), 'utf8');

    const v1ZipUrl = 'https://github.com/example/zip-plugin/releases/download/v1.0.0/ZipPlugin-v1.0.0.zip';
    const hugeZipUrl = 'https://github.com/example/zip-plugin/releases/download/v2.0.0/ZipPlugin-v2.0.0.zip';
    const withdrawnUrl = 'https://github.com/example/zip-plugin/releases/download/v0.9.0/ZipPlugin-v0.9.0.zip';
    const directUrl = 'https://github.com/example/dll-plugin/releases/download/v1.0.0/DllPlugin.dll';

    const fixturePath = path.join(tmpDir, 'fixture.json');
    const fixture = {
      generatedAt: '2026-12-25T12:00:00Z',
      reposByTopic: {
        'gakuloader-plugin': [
          {
            full_name: 'example/zip-plugin',
            html_url: 'https://github.com/example/zip-plugin',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 10,
            pushed_at: '2026-12-25T00:00:00Z',
          },
          {
            full_name: 'example/dll-plugin',
            html_url: 'https://github.com/example/dll-plugin',
            default_branch: 'main',
            topics: ['gakuloader-plugin'],
            stargazers_count: 5,
            pushed_at: '2026-12-25T00:00:00Z',
          },
        ],
      },
      manifests: {
        'example/zip-plugin': makeValidPluginManifest({
          id: 'zip.plugin',
          name: 'Zip Plugin',
          permissions: ['network', 'rendering'],
          compatibility: { minLoaderVersion: '>=1.2.0', abiVersion: 2 },
          links: { repository: 'https://github.com/example/zip-plugin' },
          release: { provider: 'github-releases', assetPattern: 'ZipPlugin-*.zip' },
          install: { layout: 'plugins-root', entryDll: 'ZipPlugin.dll' },
        }),
        'example/dll-plugin': makeValidPluginManifest({
          id: 'dll.plugin',
          name: 'DLL Plugin',
          compatibility: { minLoaderVersion: '>=1.1.0', abiVersion: 1 },
          links: { repository: 'https://github.com/example/dll-plugin' },
          release: { provider: 'github-releases', assetPattern: 'DllPlugin.dll' },
          install: { layout: 'plugins-root', entryDll: 'DllPlugin.dll' },
        }),
      },
      releases: {
        'example/zip-plugin': [
          {
            tag_name: 'v2.0.0',
            target_commitish: 'main',
            published_at: '2026-12-25T10:00:00Z',
            assets: [
              {
                name: 'ZipPlugin-v2.0.0.zip',
                browser_download_url: hugeZipUrl,
                size: MAX_RELEASE_ARCHIVE_BYTES + 1,
              },
            ],
          },
          {
            tag_name: 'v1.0.0',
            target_commitish: 'main',
            published_at: '2026-12-20T10:00:00Z',
            assets: [
              {
                name: 'ZipPlugin-v1.0.0.zip',
                browser_download_url: v1ZipUrl,
                size: v1Zip.length,
              },
            ],
          },
          {
            tag_name: 'v0.9.0',
            target_commitish: 'main',
            published_at: '2026-12-10T10:00:00Z',
            assets: [
              {
                name: 'ZipPlugin-v0.9.0.zip',
                browser_download_url: withdrawnUrl,
                size: v1Zip.length,
              },
            ],
          },
        ],
        'example/dll-plugin': [
          {
            tag_name: 'v1.0.0',
            target_commitish: 'main',
            published_at: '2026-12-22T10:00:00Z',
            assets: [
              {
                name: 'DllPlugin.dll',
                browser_download_url: directUrl,
                size: directDllBytes.length,
              },
            ],
          },
        ],
      },
      binaryAssets: {
        [v1ZipUrl]: v1Zip.toString('base64'),
        [hugeZipUrl]: v1Zip.toString('base64'),
        [withdrawnUrl]: v1Zip.toString('base64'),
        [directUrl]: directDllBytes.toString('base64'),
      },
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    const outDir = path.join(tmpDir, 'dist-out');
    const crawlRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/crawl-github-tags.mjs'),
        '--offline',
        '--fixtures',
        fixturePath,
        '--registry-dir',
        regDir,
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(crawlRes.status, 0, crawlRes.stderr || crawlRes.stdout);

    const bundle = JSON.parse(fs.readFileSync(path.join(outDir, 'bundle.json'), 'utf8'));
    assert.deepEqual(validateBundleSnapshot(bundle), []);

    // Verify per-release compatibility & oversize skip
    const zipRepo = bundle.tagged.repositories.find((r) => r.fullName === 'example/zip-plugin');
    const v2Rel = zipRepo.releases.find((r) => r.tag === 'v2.0.0');
    const v1Rel = zipRepo.releases.find((r) => r.tag === 'v1.0.0');
    const v09Rel = zipRepo.releases.find((r) => r.tag === 'v0.9.0');
    assert.equal(v2Rel.minLoaderVersion, '>=1.2.0');
    assert.equal(v2Rel.abiVersion, 2);
    assert.equal(v2Rel.entryDllSha256, undefined);
    assert.equal(v1Rel.minLoaderVersion, '>=1.0.0');
    assert.equal(v1Rel.abiVersion, 1);
    assert.equal(v1Rel.entryDllSha256, zipDllHash);
    assert.equal(v1Rel.entryDllName, 'ZipPlugin.dll');
    assert.equal(v09Rel.withdrawn, true);

    // Verify dllHashes sorted deterministically and excludes withdrawn & >30MB skipped releases
    const expectedKeys = [zipDllHash, directDllHash].sort((a, b) => a.localeCompare(b, 'en'));
    assert.deepEqual(Object.keys(bundle.dllHashes), expectedKeys);
    assert.deepEqual(bundle.dllHashes[zipDllHash], {
      id: 'zip.plugin',
      repoFullName: 'example/zip-plugin',
      channel: 'main',
      tag: 'v1.0.0',
      version: '1.0.0',
      assetName: 'ZipPlugin-v1.0.0.zip',
      dllName: 'ZipPlugin.dll',
    });
    assert.deepEqual(bundle.dllHashes[directDllHash], {
      id: 'dll.plugin',
      repoFullName: 'example/dll-plugin',
      channel: 'main',
      tag: 'v1.0.0',
      version: '1.0.0',
      assetName: 'DllPlugin.dll',
      dllName: 'DllPlugin.dll',
    });

    // Negative cases for bundle.dllHashes & release compatibility/hash fields
    const badType = structuredClone(bundle);
    badType.dllHashes = [];
    assert.ok(validateBundleSnapshot(badType).some((e) => e.includes('dllHashes must be an object')));

    const badUpperKey = structuredClone(bundle);
    badUpperKey.dllHashes = { ['A'.repeat(64)]: bundle.dllHashes[zipDllHash] };
    assert.ok(validateBundleSnapshot(badUpperKey).some((e) => e.includes('lowercase 64-char hex')));

    const badEntry = structuredClone(bundle);
    badEntry.dllHashes = {
      ['b'.repeat(64)]: {
        id: 'INVALID ID',
        repoFullName: 'no-slash',
        channel: 'bad channel',
        tag: '',
        version: '',
        assetName: '../bad.zip',
        dllName: 'sub/bad.dll',
      },
    };
    const entryErrs = validateBundleSnapshot(badEntry);
    assert.ok(entryErrs.some((e) => e.includes('id "INVALID ID" is invalid')));
    assert.ok(entryErrs.some((e) => e.includes('repoFullName')));
    assert.ok(entryErrs.some((e) => e.includes('channel')));
    assert.ok(entryErrs.some((e) => e.includes('tag')));
    assert.ok(entryErrs.some((e) => e.includes('version')));
    assert.ok(entryErrs.some((e) => e.includes('assetName')));
    assert.ok(entryErrs.some((e) => e.includes('dllName')));

    const badReleaseMeta = structuredClone(bundle);
    const badRel = badReleaseMeta.tagged.repositories[0].releases[0];
    badRel.minLoaderVersion = 'not-a-range';
    badRel.abiVersion = 0;
    badRel.entryDllSha256 = 'short';
    badRel.entryDllName = 'not-a-dll.exe';
    const relErrs = validateBundleSnapshot(badReleaseMeta);
    assert.ok(relErrs.some((e) => e.includes('minLoaderVersion')));
    assert.ok(relErrs.some((e) => e.includes('abiVersion')));
    assert.ok(relErrs.some((e) => e.includes('entryDllSha256')));
    assert.ok(relErrs.some((e) => e.includes('entryDllName')));

    const badWithdrawnBundle = structuredClone(bundle);
    badWithdrawnBundle.withdrawn.expiresAt = 'invalid-date';
    badWithdrawnBundle.withdrawn.entries[0].forceDisable = 'nope';
    badWithdrawnBundle.withdrawn.entries[0].minSafeVersion = '>=1.0.0';
    const wErrs = validateBundleSnapshot(badWithdrawnBundle);
    assert.ok(wErrs.some((e) => e.includes('expiresAt')));
    assert.ok(wErrs.some((e) => e.includes('forceDisable')));
    assert.ok(wErrs.some((e) => e.includes('minSafeVersion')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
