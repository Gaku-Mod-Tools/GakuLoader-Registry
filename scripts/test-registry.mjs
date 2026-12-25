#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyReleasesIntoChannels,
  compareReleaseRecords,
  computeChangesSnapshot,
  isEphemeralBranch,
  isPrereleaseTagHeuristic,
  isWithdrawnRelease,
  normalizeTagToSemVer,
  orderCandidateBranchesForCommit,
  parseSha256Sums,
  runCrawl,
  selectReleaseAsset,
} from './crawl-github-tags.mjs';
import {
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
