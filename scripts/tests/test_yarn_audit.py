"""Tests of scripts/yarn-audit.sh and of the "exit 75 = INCOMPLETE" rule of scripts/local-check.sh (issue #9).

The registry is never reached: a fake `yarn` first on PATH prints what the real one printed (read on Yarn 4.13.0) for
a clean audit, for findings and for an unreachable registry. Usage: `python3 -m unittest discover -s scripts/tests`.
"""
import os
import pathlib
import re
import stat
import subprocess
import tempfile
import unittest

SCRIPTS = pathlib.Path(__file__).resolve().parents[1]
AUDIT = SCRIPTS / "yarn-audit.sh"
LOCAL_CHECK = SCRIPTS / "local-check.sh"

FAKE_YARN = """#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_ARGS"
cat "$FAKE_OUT"
exit "$FAKE_RC"
"""

CLEAN = "➤ YN0001: No audit suggestions\n"
FINDINGS = "└─ lodash\n   ├─ Severity: high\n   └─ Issue: prototype pollution\n"
UNREACHABLE = (
    "node:internal/process/promises:394\n    triggerUncaughtException(err, true)\n\n"
    "As [RequestError]: read ECONNRESET\n    at ClientRequest.<anonymous> (yarn.cjs:146:14258) {\n"
    "  code: 'ECONNRESET',\n"
)
# Yarn 4.13.0 catches the error and prints error.stack: no "As [RequestError]", no inspected `code:` line.
HANDLED = "➤ YN0001: RequestError: read ECONNRESET\n    at ClientRequest.<anonymous> (yarn.cjs:146:14258)\n"
# An advisory whose text mentions a request must still be a finding.
ADVISORY_WITH_WORDS = "└─ got\n   ├─ Severity: high\n   └─ Issue: UNIX socket redirect, read the request\n"
OFFLINE = "➤ YN0001: Error: getaddrinfo ENOTFOUND registry.example.com\n  code: 'ENOTFOUND'\n"


class AuditCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._tmp.name)
        fake = self.tmp / "bin" / "yarn"
        fake.parent.mkdir()
        fake.write_text(FAKE_YARN, encoding="utf-8")
        fake.chmod(fake.stat().st_mode | stat.S_IEXEC)

    def tearDown(self):
        self._tmp.cleanup()

    def run_audit(self, output, rc):
        (self.tmp / "out.txt").write_text(output, encoding="utf-8")
        env = dict(os.environ, PATH=f"{self.tmp / 'bin'}:{os.environ['PATH']}", FAKE_OUT=str(self.tmp / "out.txt"),
                   FAKE_RC=str(rc), FAKE_ARGS=str(self.tmp / "args.txt"))
        return subprocess.run(["bash", str(AUDIT)], capture_output=True, text=True, env=env, check=False)

    def test_clean_audit_is_ok(self):
        self.assertEqual(self.run_audit(CLEAN, 0).returncode, 0)

    def test_command_is_the_documented_one(self):
        self.run_audit(CLEAN, 0)
        args = (self.tmp / "args.txt").read_text(encoding="utf-8").split()
        # Yarn: https://yarnpkg.com/cli/npm/audit
        self.assertEqual(args[:2], ["npm", "audit"])
        for flag in ("--all", "--recursive", "--no-deprecations"):
            self.assertIn(flag, args)
        # Suite rule G5 as amended on 2026-12-09 (backstage-gcp-core #47): development dependencies and low or moderate
        # advisories count, so every environment and every severity from low up. Deprecation notices are not
        # advisories: `--no-deprecations` keeps them out of the gate.
        self.assertEqual(args[args.index("--environment") + 1], "all")
        self.assertEqual(args[args.index("--severity") + 1], "low")

    def test_findings_fail(self):
        proc = self.run_audit(FINDINGS, 1)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("prototype pollution", proc.stdout + proc.stderr)

    def test_unreachable_registry_is_incomplete_not_ok(self):
        self.assertEqual(self.run_audit(UNREACHABLE, 1).returncode, 75)
        self.assertEqual(self.run_audit(OFFLINE, 1).returncode, 75)

    def test_handled_request_error_stack_is_incomplete(self):
        self.assertEqual(self.run_audit(HANDLED, 1).returncode, 75)

    def test_advisory_text_is_still_a_finding(self):
        self.assertEqual(self.run_audit(ADVISORY_WITH_WORDS, 1).returncode, 1)

    def test_other_failure_is_a_failure(self):
        self.assertEqual(self.run_audit("some other error\n", 1).returncode, 1)

    # The dated tar exception: advisories fixed only in tar >= 8, risk accepted by the operator (suite rule G5,
    # backstage-gcp-core docs/DECISIONS.md `deps.audit`); the list is identical in every suite repository.
    TAR_ACCEPTED = {
        "1251052", "1251100", "1251101", "1251102", "1251103", "1251104", "1251105", "1251106", "1251107", "1251110",
        "1251111", "1251112", "1251113", "1251114", "1251115", "1251116", "1251117", "1251319", "1251320",
        "1251785", "1251786",
        "1253684",  # 1251643 renumbered by the registry (same GHSA), accepted on 2026-12-06
    }
    # The dated G5 exceptions of 2026-12-09: advisories with no fixed version inside the range their dependents
    # declare (docs/DECISIONS.md `deps.audit`); the list is identical in every suite repository.
    G5_ACCEPTED = {
        "1112030",  # elliptic: no fixed version
        "1250742", "1250818",  # glob 7, 8, 10, 13: fixed only in glob 14.0.6
        "1244623", "1251034",  # minimatch 9, 10: fixed only in minimatch 11
        "1119441",  # uuid 3, 8, 9, 10: fixed only in uuid 11.1.1
        "1102256", "1112248", "1102898",  # @octokit/request-error 3, request 6, plugin-paginate-rest 6 (@octokit/rest 19)
        "1250194",  # i18next 22: fixed only in i18next 26.3.4
        "1252497", "1252498", "1252499",  # css-what 6: fixed only in css-what 8.1.0 (ESM, outside ^6)
        "1254456", "1254458", "1254459", "1254460", "1254538",  # domutils 2 (ESM fix, outside ^2): until 2027-01-31
    }
    # Fixed by a root resolution: never ignored, so a regression of the resolution fails the gate.
    FIXED = {
        "1251118",  # tar 7.5.24
        "1251593",  # minimatch 11.0.10
        "1105770",  # prismjs 1.30.0
        "1253786",  # mysql2 3.25.0 (lockfile refresh inside ^3.0.0)
    }

    def test_only_the_dated_exceptions_are_ignored(self):
        self.run_audit(CLEAN, 0)
        args = (self.tmp / "args.txt").read_text(encoding="utf-8").split()
        ignored = {args[i + 1] for i, arg in enumerate(args) if arg == "--ignore"}
        self.assertEqual(ignored, self.TAR_ACCEPTED | self.G5_ACCEPTED)
        self.assertFalse(ignored & self.FIXED)

    def test_an_advisory_outside_the_exception_still_fails(self):
        self.assertEqual(self.run_audit("└─ tar\n   ├─ ID: 1251118\n   ├─ Severity: high\n", 1).returncode, 1)


class LocalCheckCase(unittest.TestCase):
    """Copies local-check.sh into a throwaway git repository whose only step exits with a chosen code."""

    def result(self, code):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            text = LOCAL_CHECK.read_text(encoding="utf-8")
            steps = f"step \"probe\" \"\" \"\" <<'CMD'\nexit {code}\nCMD\n"
            text = re.sub(r"# >>> steps\n.*?# <<< steps", lambda _: "# >>> steps\n" + steps + "# <<< steps", text, flags=re.S)
            script = root / "local-check.sh"
            script.write_text(text, encoding="utf-8")
            proc = subprocess.run(["bash", str(script)], capture_output=True, text=True, cwd=root, check=False)
            return proc.returncode, proc.stdout

    def test_exit_0_is_ok(self):
        self.assertEqual(self.result(0)[0], 0)

    def test_exit_1_is_failed(self):
        self.assertEqual(self.result(1)[0], 1)

    def test_exit_75_is_incomplete(self):
        code, out = self.result(75)
        self.assertEqual(code, 2, out)
        self.assertIn("Result: INCOMPLETE", out)


if __name__ == "__main__":
    unittest.main()
