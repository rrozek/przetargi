"""tools/export.sh on a throwaway repo. Each test name says the regression it catches."""

import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "export.sh"


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path):
    r = tmp_path / "repo"
    (r / "tools").mkdir(parents=True)
    shutil.copy(SCRIPT, r / "tools" / "export.sh")
    (r / "README.md").write_text("Narzędzie do projektów i przetargów.\n")  # whole words only: „projektów” must not hit a denylisted word inside it
    (r / ".gitignore").write_text("profile.toml\nprivate/\n")
    git(r, "init", "-q", "-b", "main")
    git(r, "add", "-A")
    git(r, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old history")
    (r / "profile.toml").write_text('references = ["Acme: sklep"]\n')
    (r / "private").mkdir()
    (r / "private" / "denylist.txt").write_text("# comment\nAcme\nrojek\n")
    return r


def export(repo, dest):
    return subprocess.run([str(repo / "tools" / "export.sh"), str(dest)], capture_output=True, text=True)


def test_export_has_one_commit_and_no_private_files(repo, tmp_path):
    """The shared repo carried the old history (with the personal profile) or the untracked private files."""
    r = export(repo, tmp_path / "out")
    assert r.returncode == 0, r.stderr
    out = tmp_path / "out"
    assert git(out, "rev-list", "--count", "HEAD").strip() == "1"
    assert not (out / "profile.toml").exists() and not (out / "private").exists()
    assert (out / "README.md").exists()


def test_denylisted_word_in_tracked_file_stops_export(repo, tmp_path):
    """A client name left in a tracked doc went out with the export."""
    (repo / "docs.md").write_text("Referencja od ACME.\n")
    git(repo, "add", "docs.md")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "doc")
    r = export(repo, tmp_path / "out")
    assert r.returncode == 3 and "docs.md" in r.stderr and not (tmp_path / "out").exists()


def test_missing_denylist_refuses_instead_of_exporting_unchecked(repo, tmp_path):
    """Without a denylist the export passed with no check at all (fail-open)."""
    (repo / "private" / "denylist.txt").unlink()
    r = export(repo, tmp_path / "out")
    assert r.returncode == 2 and "denylist" in r.stderr and not (tmp_path / "out").exists()


def test_tracked_profile_stops_export(repo, tmp_path):
    """A profile.toml committed by mistake (git add -f) went out."""
    (repo / "profile.toml").write_text("[limits]\n")
    git(repo, "add", "-f", "profile.toml")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "oops")
    r = export(repo, tmp_path / "out")
    assert r.returncode == 3 and "profile.toml is tracked" in r.stderr


@pytest.mark.parametrize("text, listed", [
    ("Referencja od firmy Acmeu.\n", "Acme\n"),          # inflected: „Acmeu” starts with „Acme”
    ("Referencja Acme\n", "Acme\r\n"),                    # list saved with CRLF
    ("Referencja Acme\n", "  Acme  \n"),                  # stray spaces
])
def test_denylist_catches_inflections_and_messy_lists(repo, tmp_path, text, listed):
    """Whole-word grep let an inflected client name through, and a CRLF or space-padded list matched nothing (fail-open)."""
    (repo / "private" / "denylist.txt").write_text(listed)
    (repo / "docs.md").write_text(text)
    git(repo, "add", "docs.md")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "doc")
    r = export(repo, tmp_path / "out")
    assert r.returncode == 3 and "docs.md:1" in r.stderr


def test_denylisted_word_in_a_file_name_stops_export(repo, tmp_path):
    """Only contents were scanned, so docs/acme-notes.md went out."""
    (repo / "acme-notes.md").write_text("notatki\n")
    git(repo, "add", "acme-notes.md")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "doc")
    r = export(repo, tmp_path / "out")
    assert r.returncode == 3 and "acme-notes.md: (file name)" in r.stderr


def test_unreadable_denylist_refuses(repo, tmp_path):
    """A scan error was read as „no hits” and the export went ahead."""
    (repo / "private" / "denylist.txt").write_bytes(b"# only comments\n\n")
    r = export(repo, tmp_path / "out")
    assert r.returncode == 2 and "no words" in r.stderr and not (tmp_path / "out").exists()
