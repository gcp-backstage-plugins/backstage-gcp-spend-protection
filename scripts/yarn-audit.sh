#!/usr/bin/env bash
# Dependency audit of the full mode of scripts/local-check.sh: a second opinion next to the weekly Trivy scan of
# harness.yml, run before a release. Needs the registry: when it cannot be reached the step must be INCOMPLETE, never
# OK, so this exits 75 (local-check.sh turns 75 into INCOMPLETE) instead of 1 (a finding).
# Command: https://yarnpkg.com/cli/npm/audit (`--all` every workspace, `--recursive` transitive dependencies,
# `--environment all` devDependencies included, `--severity` minimum severity reported, `--no-deprecations` no
# deprecation notice, which is not an advisory; the command exits non-zero on a finding at or above the severity).
# Scope: suite rule G5 as amended by the operator on 2026-12-09 (backstage-gcp-core #47, docs/DECISIONS.md
# `deps.audit`): advisories of development dependencies and low or moderate advisories count, so every environment
# and every severity from low up. An advisory is fixed with a root resolution, identical in every suite repository,
# when a fixed version exists inside the range its dependents declare; otherwise it is a dated exception below.
# Exit codes: 0 no advisory; 1 an advisory or another failure; 75 the registry could not be reached.
set -uo pipefail

# Accepted risk (operator decision of 2026-12-06, suite rule G5, docs/DECISIONS.md `deps.audit`; 1251785 and 1251786
# added on 2026-12-08, same advisory class): these node-tar advisories are fixed only in tar >= 8, whose stream API
# breaks Backstage's URL reader (@backstage/backend-defaults <= 0.20.0-next.1 requires tar ^7). tar stays on ^7.5.24
# (root `resolutions`); 1251118, fixed in 7.5.24, is never ignored. Remove at the Backstage bump to tar 8.
tar_accepted=(
  1251052 1251100 1251101 1251102 1251103 1251104 1251105 1251106 1251107 1251110
  1251111 1251112 1251113 1251114 1251115 1251116 1251117 1251319 1251320
  1251785 1251786
  1253684 # 1251643 renumbered (GHSA-9239-v992-p74f), already accepted: <= 7.5.24, the last 7.x release; fixed only in 8.0.0
)
# Dated G5 exceptions of 2026-12-09, css-what added on 2026-12-10 (operator decision on backstage-gcp-core #47, docs/DECISIONS.md `deps.audit`):
# no fixed version exists inside the range the dependents declare (Backstage packages and their build and test
# tooling); each is re-checked, and removed, at the next Backstage bump. The ID is the npm advisory ID that
# `yarn npm audit --json` reports. A resolution fixes the others: minimatch 11.0.10 (1251593), prismjs 1.30.0
# (1105770), tar 7.5.24 (1251118); those are never ignored.
g5_accepted=(
  1112030                 # elliptic <= 6.6.1, no fixed version (browserify-sign, create-ecdh: bundler polyfills)
  1250742 1250818         # glob 7, 8, 10, 13: fixed only in glob 14.0.6 (callers declare ^7, ^8, ^10, ^13)
  1244623 1251034         # minimatch 9, 10: fixed only in minimatch 11 (callers declare ^9, ^10)
  1119441                 # uuid 3, 8, 9, 10: fixed only in 11.1.1; callers use v4 only, the flaw is in v3/v5/v6 with buf
  1102256 1112248 1102898 # @octokit/request-error 3, request 6, plugin-paginate-rest 6 (@octokit/rest ^19 of Backstage)
  1250194                 # i18next 22: fixed only in 26.3.4 (@backstage/core-app-api declares ^22.4.15)
  1252497 1252498 1252499 # css-what 6: fixed only in 8.1.0, ESM (css-select 4 declares ^6.0.1: renderkid, svgo; build tooling)
  # Accepted on 2026-12-25 until 2027-01-31 or the next Backstage bump, whichever comes first: domutils 2, fixed only in 4.1.0, an ES module
  # (css-select 4 declares ^2.8.0, htmlparser2 6 declares ^2.5.2: renderkid, svgo; build tooling of the Backstage CLI).
  1254456 1254458 1254459 1254460 1254538
)
ignore=()
for id in "${tar_accepted[@]}" "${g5_accepted[@]}"; do ignore+=(--ignore "$id"); done

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
yarn npm audit --all --recursive --environment all --severity low --no-deprecations "${ignore[@]}" >"$out" 2>&1
rc=$?
cat "$out"
if [ "$rc" = 0 ]; then
  exit 0
fi
# Network errors as Yarn 4 prints them: an unhandled `[RequestError]` with the Node error code, the handled stack
# (`RequestError: read ECONNRESET`, no code line), or YN0035.
if grep -Eq "As \[RequestError\]|RequestError: |code: 'E(CONN[A-Z]*|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH)'|YN0035" "$out"; then
  echo "yarn-audit: the registry could not be reached: audit not done (INCOMPLETE, not OK)" >&2
  exit 75
fi
exit 1
