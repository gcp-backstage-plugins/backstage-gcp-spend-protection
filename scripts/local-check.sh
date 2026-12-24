#!/usr/bin/env bash
# Local check: runs what CI runs, before every push (Belayline harness, CI-BASELINE.md §3, skill /local-check).
# Usage: scripts/local-check.sh [--quick | --full]
#   --full   (default) every step, as CI runs them
#   --quick  only the steps whose paths changed against the integration branch (LOCAL_CHECK_BASE, otherwise
#            origin/HEAD, origin/main or origin/master); with no base found, every step runs
# Ends with a summary: what ran, what was skipped and why, then "Result: OK | FAILED | INCOMPLETE".
# Exit codes: 0 OK; 1 FAILED (a step failed); 2 INCOMPLETE (a step could not run: missing tool, other host, or no
# step declared; never reported as green); 64 usage error.
# Never pushes, needs no secret; writes nothing outside the repository but the tools' own caches.
#
# The steps live between the "steps" markers, one per CI step, with the CI step's name and command:
#   step "<CI step name>" "<tools>" "<paths>" <<'CMD'
#   <the command, as in the workflow's run:>
#   CMD
# A step that exits 75 (EX_TEMPFAIL) could not do its work (the registry is unreachable): INCOMPLETE, never OK.
# <tools>: commands that must exist (`docker` also needs a running daemon); `os:<uname -s>` (os:Darwin) limits the
#          step to that host, it is skipped elsewhere and the result is INCOMPLETE.
# <paths>: space-separated globs of the files the step checks, used by --quick ("" = the step always runs).
set -uo pipefail

usage() { printf 'usage: %s [--quick | --full]\n' "$0" >&2; exit 64; }
MODE=full
[ $# -le 1 ] || usage
case "${1:-}" in
  "" | --full) ;;
  --quick) MODE=quick ;;
  -h | --help) sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
  *) usage ;;
esac
ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "local-check: not inside a git repository" >&2; exit 64; }
cd "$ROOT" || exit 64

LINES=()
MISSING=()
COUNT=0
FAILED=0
INCOMPLETE=0
NOTE=""
CHANGED=()
if [ "$MODE" = quick ]; then
  BASE="${LOCAL_CHECK_BASE:-}"
  if [ -z "$BASE" ]; then
    for ref in "$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)" origin/main origin/master; do
      if [ -n "$ref" ] && git rev-parse -q --verify "$ref^{commit}" >/dev/null; then BASE="$ref"; break; fi
    done
  fi
  if [ -n "$BASE" ] && MERGE_BASE="$(git merge-base "$BASE" HEAD 2>/dev/null)"; then
    # Committed, staged and unstaged changes since the merge base, plus untracked files; --no-renames so that a
    # rename lists its source path too (git diff detects renames by default, diff.renames=true). -z: paths come
    # NUL-terminated and unquoted (without it, core.quotePath quotes a name such as schemas/café.json, and a name
    # with a newline splits), so they are kept verbatim in an array; read -d '' also works in bash 3.2 (macOS).
    while IFS= read -r -d '' file; do
      CHANGED+=("$file")
    done < <(git diff --name-only -z --no-renames "$MERGE_BASE"; git ls-files -z --others --exclude-standard)
    NOTE="quick: changes since $BASE"
  else
    NOTE="quick: no base branch found (set LOCAL_CHECK_BASE), every step runs"
    MODE=full
  fi
fi

record() { LINES+=("$(printf '  %-9s %s' "$1" "$2")"); }

# Does a changed file match one of the globs of $1?
# shellcheck disable=SC2329 # called by step
touches() {
  local pats pat file
  read -ra pats <<<"$1"
  for pat in ${pats[@]+"${pats[@]}"}; do
    for file in ${CHANGED[@]+"${CHANGED[@]}"}; do
      # shellcheck disable=SC2053 # $pat is a glob on purpose
      [[ -n $file && $file == $pat ]] && return 0
    done
  done
  return 1
}

# shellcheck disable=SC2329 # called from the steps region, empty in the skeleton
step() {
  local name="$1" tools="$2" paths="$3" cmd tool host="" list missing=() rc
  cmd="$(cat)"
  COUNT=$((COUNT + 1))
  if [ "$MODE" = quick ] && [ -n "$paths" ] && ! touches "$paths"; then
    record skipped "$name (quick: no change in $paths)"
    return 0
  fi
  read -ra list <<<"$tools"
  for tool in ${list[@]+"${list[@]}"}; do
    case "$tool" in
      os:*) [ "$(uname -s)" = "${tool#os:}" ] || host="${tool#os:}" ;;
      docker)
        if ! command -v docker >/dev/null 2>&1; then missing+=(docker)
        elif ! docker info >/dev/null 2>&1; then missing+=("docker daemon"); fi ;;
      *) command -v "$tool" >/dev/null 2>&1 || missing+=("$tool") ;;
    esac
  done
  if [ -n "$host" ]; then
    INCOMPLETE=1
    record skipped "$name (needs a $host host, this one is $(uname -s))"
    return 0
  fi
  if [ ${#missing[@]} -gt 0 ]; then
    INCOMPLETE=1
    MISSING+=("${missing[@]}")
    record missing "$name (tool not found: ${missing[*]})"
    return 0
  fi
  printf '\n==> %s\n' "$name"
  bash --noprofile --norc -e -c "$cmd"
  rc=$?
  if [ "$rc" = 0 ]; then record ok "$name"
  elif [ "$rc" = 75 ]; then INCOMPLETE=1; record incomplete "$name (exit 75: could not run, e.g. network)"
  else FAILED=1; record FAILED "$name (exit $rc)"; fi
}

finish() {
  if [ "$COUNT" = 0 ]; then
    INCOMPLETE=1
    record missing "no step declared: fill in the steps region of $0 (skill /local-check)"
  fi
  printf '\n== local-check summary (%s) ==\n' "$MODE"
  [ -z "$NOTE" ] || printf '  %s\n' "$NOTE"
  printf '%s\n' ${LINES[@]+"${LINES[@]}"}
  if [ "$FAILED" = 1 ]; then
    echo "Result: FAILED"
    exit 1
  elif [ "$INCOMPLETE" = 1 ]; then
    if [ ${#MISSING[@]} -gt 0 ]; then
      echo "Result: INCOMPLETE (missing: $(printf '%s\n' "${MISSING[@]}" | sort -u | paste -sd, - | sed 's/,/, /g'))"
    else
      echo "Result: INCOMPLETE (steps not run, see above)"
    fi
    exit 2
  fi
  echo "Result: OK"
  exit 0
}

# >>> steps
# Mirrors .github/workflows/ci.yml (jobs "Repository checks" and "Node") and, from harness.yml, the
# cheap local steps of the `docs` job. Keep the names and commands in step with the workflows.
step "Markdown (tables, anchors)" "npx" "*.md */*.md */*/*.md .markdownlint-cli2.jsonc" <<'CMD'
npx --yes markdownlint-cli2@0.18.1
CMD

step "Workflows (actionlint)" "actionlint" ".github/workflows/* templates/ci/github/*" <<'CMD'
actionlint -color .github/workflows/*.yml templates/ci/github/*.yml
CMD

step "JSON validity (settings)" "jq" ".github/*.json .harness/config.json docs/diagrams/*.json" <<'CMD'
shopt -s nullglob globstar
files=(.github/*.json .harness/config.json docs/diagrams/*.json)
for f in "${files[@]}"; do
  echo "jq empty $f"
  jq empty "$f"
done
CMD

step "README meets the harness standard" "python3" "README.md docs/* .harness/config.json" <<'CMD'
python3 .harness/scripts/readme-check.py --root .
CMD

step "Diagrams up to date with their sources" "python3" "docs/diagrams/*" <<'CMD'
python3 .harness/scripts/diagrams-render.py --check
CMD

step "Genericity guard" "python3 git" "" <<'CMD'
python3 scripts/genericity-check.py
CMD

step "Genericity guard tests" "python3" "scripts/*.py scripts/*.sh scripts/tests/* .github/dependabot.yml" <<'CMD'
python3 -m unittest discover -s scripts/tests -p 'test_*.py'
CMD

step "Docs (harness docs job): relative links, decisions, job timeouts" "python3" "*.md */*.md */*/*.md docs/DECISIONS.md .github/workflows/*" <<'CMD'
python3 .harness/scripts/doc-links.py
python3 .harness/scripts/decisions-check.py
python3 .harness/scripts/job-timeout.py
CMD

# The Node checks are independent after the install, as in ci.yml (`if: ${{ !cancelled() }}`): one failure does not
# hide the others. Empty paths: the step also validates changes to this script and reads everything.
# No `yarn` launcher on the machine (README, Quick start)? The release committed in .yarn/releases (yarnPath in
# .yarnrc.yml) runs through `node`, as CI's `yarn` does once its launcher starts.
step "Node (install, tsc, lint, test, build)" "node" "" <<'CMD'
if ! command -v yarn >/dev/null 2>&1; then
  release=(.yarn/releases/yarn-*.cjs)
  if [ ! -f "${release[0]}" ]; then
    echo "no yarn command and no release in .yarn/releases" >&2
    exit 1
  fi
  echo "no yarn command: using node ${release[0]}"
  yarn() { node "${release[0]}" "$@"; }
fi
rc=0
if node scripts/check-node-version.cjs; then
  yarn install --immutable || rc=1
else
  rc=1
fi
yarn tsc || rc=1
yarn lint || rc=1
yarn test --coverage || rc=1
yarn build || rc=1
yarn check:generated || rc=1
yarn check:pack || rc=1
exit "$rc"
CMD

# Second opinion before a release (ADR 0006), in full mode, and in quick mode when the lockfile or a manifest changed; the weekly Trivy scan of harness.yml is the regular CVE check.
# Needs the registry: unreachable gives INCOMPLETE (exit 75), never OK. Own step, own paths: the lockfile and manifests.
step "Dependency audit (yarn npm audit)" "node yarn" "yarn.lock package.json plugins/*/package.json scripts/yarn-audit.sh" <<'CMD'
bash scripts/yarn-audit.sh
CMD
# <<< steps

finish
