#!/usr/bin/env python3
"""GitHub repository settings described in a versioned file (.github/repo-settings.json), applied by CI.

A cloud session cannot change the settings of a repository (LESSONS L56): it changes this file through a PR; on
merge, the repo-settings.yml workflow runs this script with an administration token (secret REPO_ADMIN_TOKEN).

Sections (all optional; a missing section is left untouched):
  "repository": fields of PATCH /repos/{owner}/{repo} listed in REPO_FIELDS; a description still the one of the
                template (`<...>`) is not sent;
  "topics":     full list of topics (replaces the existing one);
  Description or topics missing or invalid: warning, without blocking (CONVENTIONS.md §Repository identity).
  "rulesets":   managed rulesets, identified by their `name` (created or updated; a ruleset missing from the file is
                never deleted: remove it by hand, on purpose). A required check `{"context": "merge-gate"}` (opt-in,
                #236) is sent with its source pinned to GitHub Actions (`integration_id`), unless the file states one.
Usage: repo-settings.py --repo owner/name [--file .github/repo-settings.json] [--apply] [--require-token true|false]
Without --apply: prints the plan and exits 2 if there are gaps (drift check), 0 otherwise.
Token: GH_TOKEN variable (fine-grained, "Administration: write" on the repository). Standard library only.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

REPO_FIELDS = {"description", "homepage", "has_issues", "has_projects", "has_wiki", "has_discussions",
               "allow_squash_merge", "allow_merge_commit", "allow_rebase_merge", "allow_auto_merge",
               "delete_branch_on_merge", "allow_update_branch", "web_commit_signoff_required",
               "squash_merge_commit_title", "squash_merge_commit_message"}
RULESET_KEYS = ("name", "target", "enforcement", "conditions", "rules", "bypass_actors")
# Required checks whose source is pinned (#236). `merge-gate` is a commit status set by merge-gate.yml with the
# workflow token, and anyone with write access can post a status of that name: the ruleset accepts it only from the
# GitHub Actions app (id from `GET /apps/github-actions` on github.com).
GITHUB_ACTIONS_APP_ID = 15368
PINNED_CHECKS = {"merge-gate": GITHUB_ACTIONS_APP_ID}
API = "https://api.github.com"
# GitHub rules for a topic: lowercase letters, digits, hyphens, 50 characters at most, 20 topics at most per repository
# (https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/classifying-your-repository-with-topics)
TOPIC = re.compile(r"^[a-z0-9][a-z0-9-]{0,49}$")
MAX_TOPICS = 20


def _placeholder(text):
    """True for a description that is empty or still the one of the template (`<one sentence: ...>`)."""
    text = (text or "").strip()
    return not text or (text.startswith("<") and text.endswith(">"))


def identity_gaps(desired):
    """What is missing for the repository to say what it is (CONVENTIONS.md §Repository identity); pure function."""
    gaps = []
    if _placeholder((desired.get("repository") or {}).get("description")):
        gaps.append("description missing or still the one of the template: one sentence, what the project does and for whom")
    topics = desired.get("topics") or []
    bad = [t for t in topics if not isinstance(t, str) or not TOPIC.match(t)]
    if not topics:
        gaps.append("topics missing: 5 to 15 keywords (domain, technology, use)")
    elif bad:
        gaps.append(f"invalid topics {bad}: lowercase letters, digits and hyphens, 50 characters at most")
    elif len(set(topics)) > MAX_TOPICS:
        gaps.append(f"too many topics ({len(set(topics))}): {MAX_TOPICS} at most")
    return gaps


def _covers(actual, wanted):
    """`actual` (API response) contains `wanted` (file): keys of the file ⊆ response, recursively.

    The API returns default values the file does not state (`allowed_merge_methods`, `integration_id`...): they are
    not drift. Lists are compared without order, item by item, at equal length (one more rule on the GitHub side IS
    drift).
    """
    if isinstance(wanted, dict):
        return isinstance(actual, dict) and all(k in actual and _covers(actual[k], v) for k, v in wanted.items())
    if isinstance(wanted, list):
        if not isinstance(actual, list) or len(actual) != len(wanted):
            return False
        remaining = list(actual)
        for w in wanted:
            match = next((i for i, a in enumerate(remaining) if _covers(a, w)), None)
            if match is None:
                return False
            remaining.pop(match)
        return True
    return actual == wanted


def _pin_check_sources(rules):
    """Copy of a ruleset's `rules` where each required check of PINNED_CHECKS carries its `integration_id`.

    Only an entry that names the context without a source is completed: an `integration_id` written in the file is
    the project's choice, and every other check or rule is returned as written (pure function, the input is kept).
    """
    if not isinstance(rules, list):
        return rules
    pinned = []
    for rule in rules:
        is_checks_rule = isinstance(rule, dict) and rule.get("type") == "required_status_checks"
        params = rule.get("parameters") if is_checks_rule else None
        checks = params.get("required_status_checks") if isinstance(params, dict) else None
        if isinstance(checks, list):
            checks = [dict(c, integration_id=PINNED_CHECKS[c["context"]])
                      if isinstance(c, dict) and c.get("context") in PINNED_CHECKS and "integration_id" not in c else c
                      for c in checks]
            rule = dict(rule, parameters=dict(params, required_status_checks=checks))
        pinned.append(rule)
    return pinned


def plan(desired, current):
    """Actions to take so that `current` looks like `desired` (pure function)."""
    actions = []
    desired = {k: v for k, v in desired.items() if not k.startswith("$")}  # "$comment": documentation of the file
    unknown_sections = sorted(set(desired) - {"repository", "topics", "rulesets"})
    if unknown_sections:
        raise ValueError(f"unknown sections: {unknown_sections} (allowed: repository, topics, rulesets)")
    repo = desired.get("repository")
    if repo is not None:
        unknown = sorted(set(repo) - REPO_FIELDS)
        if unknown:
            raise ValueError(f"unmanaged repository fields: {unknown} (allowed: {sorted(REPO_FIELDS)})")
        fields = {k: v for k, v in repo.items() if current.get("repository", {}).get(k) != v
                  and not (k == "description" and _placeholder(v))}  # the template text never goes to GitHub
        if fields:
            actions.append({"op": "patch-repo", "fields": fields})
    if desired.get("topics") is not None:
        names = sorted(set(desired["topics"]))
        if names != sorted(current.get("topics", [])):
            actions.append({"op": "put-topics", "names": names})
    names = [r.get("name") for r in desired.get("rulesets") or []]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    if duplicates:
        raise ValueError(f"rulesets declared twice: {duplicates} (the name identifies a ruleset)")
    by_name = {r["name"]: r for r in current.get("rulesets", [])}
    for ruleset in desired.get("rulesets") or []:
        wanted = {k: ruleset[k] for k in RULESET_KEYS if k in ruleset}
        if "rules" in wanted:
            wanted["rules"] = _pin_check_sources(wanted["rules"])
        existing = by_name.get(ruleset["name"])
        if existing is None:
            actions.append({"op": "create-ruleset", "ruleset": wanted})
        elif not _covers(existing, wanted):
            actions.append({"op": "update-ruleset", "id": existing["id"], "ruleset": wanted})
    return actions


def read_current(repo, http):
    rulesets = [http("GET", f"/repos/{repo}/rulesets/{r['id']}")
                for r in http("GET", f"/repos/{repo}/rulesets?includes_parents=false")]
    return {"repository": http("GET", f"/repos/{repo}"),
            "topics": http("GET", f"/repos/{repo}/topics").get("names", []),
            "rulesets": rulesets}


def apply(repo, actions, http):
    for a in actions:
        if a["op"] == "patch-repo":
            http("PATCH", f"/repos/{repo}", a["fields"])
        elif a["op"] == "put-topics":
            http("PUT", f"/repos/{repo}/topics", {"names": a["names"]})
        elif a["op"] == "create-ruleset":
            http("POST", f"/repos/{repo}/rulesets", a["ruleset"])
        elif a["op"] == "update-ruleset":
            http("PUT", f"/repos/{repo}/rulesets/{a['id']}", a["ruleset"])


def github(token):
    def http(method, path, body=None):
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                   "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "belayline-repo-settings"}
        if body is not None:  # urllib would send a form type, which an agent proxy refuses (415)
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(API + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(), headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:500]
            raise SystemExit(f"✘ {method} {path}: HTTP {e.code} {detail}") from None
        return json.loads(raw) if raw else {}
    return http


def describe(a):
    if a["op"] == "patch-repo":
        return "repository: " + ", ".join(f"{k} → {json.dumps(v, ensure_ascii=False)}" for k, v in a["fields"].items())
    if a["op"] == "put-topics":
        return "topics → " + ", ".join(a["names"])
    return f"ruleset \"{a['ruleset']['name']}\": {'create' if a['op'] == 'create-ruleset' else 'update'}"


def token_gate(token, file_exists, require):
    """What to do when GH_TOKEN is empty: (exit code, message), or None when the token is there.
    No settings file: nothing to apply, fine. File but no token: an error by default (#165: a green job hid
    settings that were never applied), a warning when the project applies settings by hand (`require-token: false`)."""
    if token:
        return None
    if not file_exists:
        return 0, "Settings file absent and secret REPO_ADMIN_TOKEN missing: nothing to apply."
    msg = ("Secret REPO_ADMIN_TOKEN missing: the settings file is NOT applied "
           "(docs/ADOPTION.md §Repository settings; `require-token: false` to apply settings by hand)")
    return (1, f"::error::{msg}") if require else (0, f"::warning::{msg}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--repo", required=True)
    ap.add_argument("--file", default=".github/repo-settings.json")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--require-token", choices=["true", "false"], default="true",
                    help="missing GH_TOKEN with a settings file present: fail (true, default) or warn (false)")
    a = ap.parse_args()
    token = os.environ.get("GH_TOKEN")
    gate = token_gate(token, os.path.exists(a.file), a.require_token == "true")
    if gate:
        print(gate[1])
        return gate[0]
    with open(a.file, encoding="utf-8") as f:
        desired = json.load(f)
    for gap in identity_gaps(desired):
        print(f"::warning file={a.file}::{gap}")
    http = github(token)
    actions = plan(desired, read_current(a.repo, http))
    for act in actions:
        print(f"- {describe(act)}")
    if not actions:
        print("🟢 Settings match the file.")
        return 0
    if not a.apply:
        print(f"🟠 {len(actions)} gap(s); --apply to apply.")
        return 2
    apply(a.repo, actions, http)
    print(f"🟢 {len(actions)} change(s) applied.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
