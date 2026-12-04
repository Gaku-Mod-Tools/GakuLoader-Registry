#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeChangesSnapshot,
  normalizeTagToSemVer,
  parseSha256Sums,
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
