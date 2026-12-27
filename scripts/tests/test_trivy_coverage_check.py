"""Tests of scripts/trivy-coverage-check.py (standard library only: `python3 -m unittest discover -s scripts/tests`).

The script reads a Trivy JSON report made with `--list-all-pkgs` and fails when the scan did not analyse the lockfile
(gcp-backstage-plugins/backstage-gcp-core#143): a scan that analysed nothing must not end green.
"""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "trivy-coverage-check.py"


def result(target="yarn.lock", kind="yarn", names=("@backstage/config", "zod")):
    return {"Target": target, "Class": "lang-pkgs", "Type": kind, "Packages": [{"Name": n} for n in names]}


class CoverageCase(unittest.TestCase):
    def run_check(self, report, *args):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "report.json"
            path.write_text(report if isinstance(report, str) else json.dumps(report), encoding="utf-8")
            return subprocess.run(
                [sys.executable, "-I", str(SCRIPT), str(path), *args], capture_output=True, text=True, check=False
            )

    def test_covered_lockfile_passes(self):
        proc = self.run_check({"Results": [result()]})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_no_result_at_all_fails(self):
        # Trivy with no language file: the report has no "Results" key.
        proc = self.run_check({"SchemaVersion": 2})
        self.assertEqual(proc.returncode, 1)
        self.assertIn("yarn.lock", proc.stdout + proc.stderr)

    def test_lockfile_missing_from_results_fails(self):
        proc = self.run_check({"Results": [result(target="package-lock.json", kind="npm")]})
        self.assertEqual(proc.returncode, 1)

    def test_lockfile_with_no_package_fails(self):
        proc = self.run_check({"Results": [result(names=())]})
        self.assertEqual(proc.returncode, 1)

    def test_no_backstage_package_fails(self):
        proc = self.run_check({"Results": [result(names=("zod", "lodash"))]})
        self.assertEqual(proc.returncode, 1)
        self.assertIn("@backstage/", proc.stdout + proc.stderr)

    def test_prefix_is_configurable(self):
        proc = self.run_check({"Results": [result(names=("zod",))]}, "--require-prefix", "zod")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_unreadable_report_is_not_ok(self):
        proc = self.run_check("not json")
        self.assertEqual(proc.returncode, 2)

    def test_missing_file_is_not_ok(self):
        proc = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "/nonexistent/report.json"], capture_output=True, text=True, check=False
        )
        self.assertEqual(proc.returncode, 2)


if __name__ == "__main__":
    unittest.main()
