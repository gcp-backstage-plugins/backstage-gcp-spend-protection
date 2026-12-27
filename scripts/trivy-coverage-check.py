#!/usr/bin/env python3
"""Fails when a Trivy scan did not analyse the lockfile (standard library only).

gcp-backstage-plugins/backstage-gcp-core#143: the weekly Trivy scan of `harness.yml` is the project's regular CVE check, so a scan that
analysed nothing must not end green. Trivy exits 0 on a tree with no supported file, and its default filter hides
what it did not read; this reads the JSON report of `trivy fs --scanners vuln --list-all-pkgs --format json` and checks
that the lockfile is a result of type `yarn` with packages, at least one of them starting with the required prefix.
Trivy report format: https://trivy.dev/docs/latest/configuration/reporting/ (`Results[].Target`, `.Type`,
`.Packages[].Name`; `--list-all-pkgs` adds `Packages`).
Usage: trivy-coverage-check.py <report.json> [--lockfile yarn.lock] [--type yarn] [--require-prefix @backstage/]
Exit codes: 0 covered; 1 not covered; 2 report unreadable (never reported as OK).
"""
import argparse
import json
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("report")
    parser.add_argument("--lockfile", default="yarn.lock")
    parser.add_argument("--type", default="yarn")
    parser.add_argument("--require-prefix", default="@backstage/")
    args = parser.parse_args()
    try:
        with open(args.report, encoding="utf-8") as handle:
            report = json.load(handle)
        results = report.get("Results") or []
        names = [
            pkg.get("Name", "")
            for res in results
            if res.get("Target") == args.lockfile and res.get("Type") == args.type
            for pkg in res.get("Packages") or []
        ]
    except (OSError, ValueError, AttributeError, TypeError) as err:
        print(f"trivy-coverage-check: cannot read {args.report}: {err}", file=sys.stderr)
        return 2
    if not names:
        print(f"NOT COVERED: the scan has no {args.type} result with packages for {args.lockfile}")
        return 1
    if not any(name.startswith(args.require_prefix) for name in names):
        print(f"NOT COVERED: {args.lockfile} was read ({len(names)} packages) but none starts with {args.require_prefix}")
        return 1
    print(f"covered: {args.lockfile} read by Trivy, {len(names)} packages, including {args.require_prefix}*")
    return 0


if __name__ == "__main__":
    sys.exit(main())
