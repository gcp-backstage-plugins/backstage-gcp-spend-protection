#!/usr/bin/env node
// `prepack` of every package. It makes a package installable from a git checkout: a Yarn 4 git dependency
// (`git+https://…#workspace=<name>&commit=<sha>`) clones the repository, runs `yarn install`, then `yarn pack` in the
// workspace, which runs this script (https://yarnpkg.com/protocol/git). Same approach as gcp-core (ADR 0004):
//   1. emits the declaration files once per checkout (`tsc` at the root writes `dist-types/`, which
//      `backstage-cli package build` bundles into `dist/index.d.ts`);
//   2. builds the package (`backstage-cli package build`);
//   3. copies the repository's LICENSE and NOTICE into the package (ignored by git), so that the archive carries them;
//   4. applies `publishConfig` (`backstage-cli package prepack`; `postpack` restores package.json).
// Usage: run by Yarn from the package directory. No network, no secret.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkgDir = process.cwd();
const bin = request => require.resolve(request, { paths: [root] });

function run(args, cwd) {
  try {
    execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
  } catch {
    console.error(
      `prepack-git: the build of ${path.basename(
        pkgDir,
      )} failed (errors above). ` +
        `Check that Node matches "engines" of the plugin's package.json and that the commit you pinned passed CI; ` +
        `to reproduce, clone the repository at that commit, then run: yarn install --immutable && yarn tsc && yarn build`,
    );
    process.exit(1);
  }
}

// Yarn does not enforce `engines`: without this, an unsupported Node builds packages that nobody tested.
run([path.join(__dirname, 'check-node-version.cjs')], root);

const stamp = path.join(root, 'dist-types', '.prepack-stamp');
if (!fs.existsSync(stamp)) {
  run([bin('typescript/bin/tsc'), '-p', root], root);
  fs.writeFileSync(stamp, `${new Date().toISOString()}\n`);
}
for (const file of ['LICENSE', 'NOTICE']) {
  fs.copyFileSync(path.join(root, file), path.join(pkgDir, file));
}
const cli = bin('@backstage/cli/bin/backstage-cli');
run([cli, 'package', 'build'], pkgDir);
run([cli, 'package', 'prepack'], pkgDir);
