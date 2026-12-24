#!/usr/bin/env node
// Fails when a package can no longer be installed as a git dependency (HOW_TO_INTEGRATE.md › Install from GitHub).
// It packs every workspace of plugins/ as Yarn does for a git dependency (`prepack` included) and reads the archive:
// every file its package.json points at, the licence, the configuration schema and the migrations are there; no
// source and no test; no `workspace:` range left. It also checks that the playbook names every package an adopter
// has to list, with the gcp-core commit this repository pins.
// Usage: yarn check:pack (from the root, after `yarn install`). No network, no secret.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const problems = [];

// Declarations are emitted once per checkout: a stamp left by an earlier run would pack stale ones.
fs.rmSync(path.join(root, 'dist-types', '.prepack-stamp'), { force: true });
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-check-'));
/** Every relative path a manifest tells a consumer to load. */
function entryPoints(value) {
  if (typeof value === 'string') return [value.replace(/^\.\//, '')];
  // `exports` also carries Backstage's role marker (`"backstage": "@backstage/FrontendPlugin"`), not a file.
  return Object.entries(value ?? {}).flatMap(([key, v]) =>
    key === 'backstage' ? [] : entryPoints(v),
  );
}

const packages = [];
for (const dir of fs.readdirSync(path.join(root, 'plugins')).sort()) {
  const manifestPath = path.join(root, 'plugins', dir, 'package.json');
  if (!fs.existsSync(manifestPath)) continue;
  const source = fs.readFileSync(manifestPath, 'utf8');
  const { name } = JSON.parse(source);
  packages.push(name);
  const fail = message => problems.push(`${name}: ${message}`);
  const archive = path.join(out, `${dir}.tgz`);
  try {
    // The `yarn` that Yarn puts on the PATH of its scripts.
    execFileSync('yarn', ['workspace', name, 'pack', '--out', archive], {
      cwd: root,
      stdio: 'inherit',
    });
  } catch {
    fail('yarn pack failed (errors above)');
    continue;
  } finally {
    // A failed prepack leaves the rewritten manifest behind.
    fs.writeFileSync(manifestPath, source);
  }

  const tar = args => execFileSync('tar', args, { encoding: 'utf8' });
  const files = new Set(
    tar(['-tzf', archive])
      .split('\n')
      .filter(Boolean)
      .map(f => f.replace(/^package\//, '')),
  );
  const packed = JSON.parse(tar(['-xOzf', archive, 'package/package.json']));
  for (const entry of entryPoints([
    packed.main,
    packed.module,
    packed.types,
    packed.exports,
  ])) {
    if (!files.has(entry))
      fail(`package.json points at ${entry}, which is not packed`);
    if (entry.startsWith('src/'))
      fail(`package.json points at the source ${entry}: check publishConfig`);
  }
  for (const file of ['LICENSE', 'NOTICE']) {
    if (!files.has(file)) fail(`${file} is not packed`);
  }
  if (packed.configSchema && !files.has(packed.configSchema))
    fail(`${packed.configSchema} is not packed`);
  const migrations = path.join(root, 'plugins', dir, 'migrations');
  if (fs.existsSync(migrations)) {
    for (const file of fs.readdirSync(migrations)) {
      if (!files.has(`migrations/${file}`))
        fail(`migrations/${file} is not packed`);
    }
  }
  for (const file of files) {
    if (/\.test\.|(^|\/)__\w+__\/|^src\//.test(file))
      fail(`${file} must not be packed`);
  }
  for (const [dep, range] of Object.entries({
    ...packed.dependencies,
    ...packed.peerDependencies,
  })) {
    if (range.startsWith('workspace:')) fail(`${dep} keeps the range ${range}`);
  }
}
fs.rmSync(out, { recursive: true, force: true });

// An adopter lists these in `resolutions`: the packages do not exist on npm yet.
const playbook = read('HOW_TO_INTEGRATE.md');
for (const name of packages) {
  if (!playbook.includes(`#workspace=${name}&commit=`)) {
    problems.push(`HOW_TO_INTEGRATE.md gives no git line for ${name}`);
  }
}
const { resolutions } = JSON.parse(read('package.json'));
for (const [name, spec] of Object.entries(resolutions)) {
  if (name.startsWith('@gcp-backstage/') && !playbook.includes(spec)) {
    problems.push(
      `HOW_TO_INTEGRATE.md does not give the pinned line of ${name} (as in package.json › resolutions)`,
    );
  }
}

const pinned = new Set(
  Object.values(resolutions).flatMap(
    spec => /backstage-gcp-core\.git#.*commit=(\w+)/.exec(spec)?.[1] ?? [],
  ),
);
for (const [line, commit] of playbook.matchAll(
  /backstage-gcp-core\.git#[^"]*commit=(\w+)/g,
)) {
  if (!pinned.has(commit))
    problems.push(`HOW_TO_INTEGRATE.md pins another gcp-core commit: ${line}`);
}

if (problems.length) {
  console.error(
    `pack-check: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`,
  );
  process.exit(1);
}
console.log(`pack-check: ${packages.length} packages installable`);
