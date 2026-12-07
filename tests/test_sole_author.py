"""The sole-contributor guard refuses a foreign author or a shared author.

The script is the rule the repository actually enforces (CI and land.sh run
it), so it is exercised here against throwaway repositories: one authored by
the owner, one by somebody else, and one whose message carries a co-author
trailer. Nothing touches the real checkout.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / "scripts" / "check_sole_author.py"
GIT = shutil.which("git")

OWNER_NAME = "Mr. Rehan"
OWNER_EMAIL = "muhammadrehanqureshi@users.noreply.github.com"


@unittest.skipUnless(GIT, "git is required for the sole-contributor check")
class SoleContributorTest(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.root = Path(self._dir.name)
        self.git("init", "-q")

    def git(self, *args):
        return subprocess.run(
            [GIT, *args],
            cwd=self.root,
            text=True,
            encoding="utf-8",
            capture_output=True,
            check=True,
        )

    def commit(self, name, email, message):
        self.git(
            "-c", f"user.name={name}",
            "-c", f"user.email={email}",
            "-c", "commit.gpgsign=false",
            "commit", "-q", "--allow-empty", "-m", message,
        )

    def check(self, *args, stdin=""):
        return subprocess.run(
            [sys.executable, str(CHECK), *args],
            cwd=self.root,
            input=stdin,
            text=True,
            encoding="utf-8",
            capture_output=True,
        )

    def test_a_history_authored_only_by_the_owner_passes(self):
        self.commit(OWNER_NAME, OWNER_EMAIL, "Sandbox: the owner's commit")
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("sole-contributor check passed", result.stdout)

    def test_a_commit_by_someone_else_fails(self):
        self.commit(OWNER_NAME, OWNER_EMAIL, "Sandbox: the owner's commit")
        self.commit("Someone Else", "someone@example.com", "Sandbox: a foreign commit")
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("someone@example.com", result.stderr)

    def test_the_github_id_scoped_owner_address_passes(self):
        # GitHub authors the owner's merge commits with this address; it is
        # the same owner, so the guard accepts it and .mailmap canonicalizes
        # it for display.
        self.commit(
            OWNER_NAME,
            "111383512+muhammadrehanqureshi@users.noreply.github.com",
            "Sandbox: a merge commit authored by GitHub for the owner",
        )
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_a_co_author_trailer_fails(self):
        self.commit(
            OWNER_NAME,
            OWNER_EMAIL,
            "Sandbox: a shared commit\n\nCo-Authored-By: Robot <robot@example.com>",
        )
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("banned attribution marker", result.stderr)

    def test_a_coding_tool_marker_fails(self):
        self.commit(
            OWNER_NAME,
            OWNER_EMAIL,
            "Sandbox: a shared commit\n\nGenerated with Codebuff",
        )
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("codebuff", result.stderr)

    def test_pull_request_text_with_an_attribution_marker_fails(self):
        result = self.check(
            "--text",
            stdin="A change\n\nGenerated with an AI assistant",
        )
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("public text carries banned attribution markers",
                      result.stderr)

    def test_clean_pull_request_text_passes(self):
        result = self.check("--text", stdin="A change\n\nWritten by the owner.")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("public-text check passed", result.stdout)


if __name__ == "__main__":
    unittest.main()
