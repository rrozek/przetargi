"""tools/export.sh and tools/hooks/pre-commit on a throwaway repo. Each test name says the regression it catches."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1] / "tools"


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path):
    r = tmp_path / "repo"
    (r / "tools").mkdir(parents=True)
    for f in ("export.sh", "privacy_scan.py", "hooks/pre-commit", "hooks/pre-push"):
        (r / "tools" / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(TOOLS / f, r / "tools" / f)
    (r / "README.md").write_text("Narzędzie do projektów i przetargów.\n")  # whole words only: „przetargów” must not hit a denylisted word inside it
    (r / ".gitignore").write_text("profile.toml\nprivate/\n")
    git(r, "init", "-q", "-b", "main")
    git(r, "add", "-A")
    git(r, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old history")
    (r / "profile.toml").write_text('references = ["Acme: sklep"]\n')
    (r / "private").mkdir()
    (r / "private" / "denylist.txt").write_text("# comment\nAcme\ntarg\n")
    return r


def hook_env(gitleaks=None):
    """Hook tests about the privacy scan run without gitleaks installed too (setup.sh runs pytest for every user)."""
    return {**os.environ, "GITLEAKS": gitleaks or shutil.which("gitleaks") or "true"}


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
    assert r.returncode == 3 and "profile.toml: private path" in r.stderr


@pytest.mark.parametrize("text, listed", [
    ("Referencja od firmy Acmeu.\n", "Acme\n"),          # inflected: „Acmeu” starts with „Acme”
    ("Referencja Acme\n", "Acme\r\n"),                    # list saved with CRLF
    ("Referencja Acme\n", "  Acme  \n"),                  # stray spaces
    ('s = "notatki\\nAcme"\n', "Acme\n"),                 # after an escape the word starts mid-letter run
    ('s = "a\\tAcme"\n', "Acme\n"),
    ('{"t": "\\u00ebAcme"}\n', "Acme\n"),                 # each escape ends in a letter: undecoded, no word start
    ('{"t": "\\U0001F60AAcme"}\n', "Acme\n"),
    ("s = '\\xebAcme'\n", "Acme\n"),
    ('s = "a\\rAcme"\n', "Acme\n"),
    ('s = "x\\nAcme"\n', "nAcme\n"),                      # the raw text too: decoded, „nAcme” is gone
    ("https%3A%2F%2FAcme.example\n", "Acme\n"),           # URL-encoded
])
def test_denylist_catches_inflections_and_messy_lists(repo, tmp_path, text, listed):
    """Whole-word grep let an inflected client name through, a CRLF or space-padded list matched nothing (fail-open),
    and a word right after an escape (\\n, \\r, \\t, \\uXXXX, \\UXXXXXXXX, \\xXX, %2F) was read as the middle of a word."""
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


def test_pre_commit_hook_blocks_a_denylisted_word_and_passes_clean_commits(repo):
    """Commits now go straight to the public repo; a client name in a staged file was committed and pushed."""
    git(repo, "config", "core.hooksPath", "tools/hooks")
    git(repo, "config", "user.name", "t")
    git(repo, "config", "user.email", "t@t")
    (repo / "ok.md").write_text("notatki\n")
    git(repo, "add", "ok.md")
    subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "clean"], check=True, env=hook_env())
    (repo / "docs.md").write_text("Referencja od ACME.\n")
    git(repo, "add", "docs.md")
    r = subprocess.run(["git", "-C", str(repo), "commit", "-q", "-m", "leak"], capture_output=True, text=True, env=hook_env())
    assert r.returncode != 0 and "docs.md:1" in r.stderr and "commit blocked" in r.stderr


def test_pre_commit_hook_is_inert_without_a_denylist(repo):
    """Everyone else (no private/ folder) could not commit at all."""
    (repo / "private" / "denylist.txt").unlink()
    git(repo, "config", "core.hooksPath", "tools/hooks")
    (repo / "docs.md").write_text("Referencja od ACME.\n")
    git(repo, "add", "docs.md")
    r = commit(repo, "fine", gitleaks="/nonexistent")  # gitleaks is not needed either
    assert r.returncode == 0, r.stderr


def test_pre_commit_hook_blocks_a_committed_env_file(repo):
    """ADR 0001 S10: .env holds the database password and later secrets; a staged one was committed."""
    git(repo, "config", "core.hooksPath", "tools/hooks")
    (repo / ".env").write_text("POSTGRES_PASSWORD=x\n")
    git(repo, "add", ".env")
    r = subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "env"],
                       capture_output=True, text=True)
    assert r.returncode != 0 and ".env: private path" in r.stderr


def commit(repo, msg, *flags, gitleaks=None, name="t"):
    return subprocess.run(["git", "-C", str(repo), "-c", f"user.name={name}", "-c", "user.email=t@t", "commit", "-q",
                           *flags, "-m", msg], capture_output=True, text=True, env=hook_env(gitleaks))


def test_pre_commit_hook_refuses_without_gitleaks(repo):
    """The secret scan silently did not run where gitleaks was not installed (fail-open)."""
    git(repo, "config", "core.hooksPath", "tools/hooks")
    (repo / "ok.md").write_text("notatki\n")
    git(repo, "add", "ok.md")
    r = commit(repo, "clean", gitleaks="/nonexistent")
    assert r.returncode == 1 and "gitleaks missing" in r.stderr


@pytest.mark.skipif(not shutil.which("gitleaks"), reason="gitleaks not installed (./setup.sh installs it for the owner)")
def test_pre_commit_hook_blocks_a_staged_secret(repo):
    """An access key in a staged file was committed: the privacy scan knows names, not secrets."""
    git(repo, "config", "core.hooksPath", "tools/hooks")
    (repo / "conf.py").write_text(f'aws_access_key_id = "{"AKIA" + "Z4XQ7R2M5N6P3W6T"}"\n')
    git(repo, "add", "conf.py")
    r = commit(repo, "conf")
    assert r.returncode == 1 and "secret found" in r.stderr


@pytest.fixture
def pushable(repo, tmp_path):
    """The fixture repo with the hooks on and a local bare remote holding its first commit."""
    remote = tmp_path / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", str(remote)], check=True)
    git(repo, "remote", "add", "origin", str(remote))
    git(repo, "push", "-q", "origin", "main")
    git(repo, "config", "core.hooksPath", "tools/hooks")
    return repo


def push(repo, gitleaks=None):
    return subprocess.run(["git", "-C", str(repo), "push", "-q", "origin", "main"], capture_output=True, text=True,
                          env=hook_env(gitleaks))


def test_pre_push_refuses_a_word_added_and_removed_between_pushes(pushable):
    """A word committed with --no-verify (or by rebase/cherry-pick) and removed in a later commit went out in history."""
    (pushable / "docs.md").write_text("Referencja od ACME.\n")
    git(pushable, "add", "docs.md")
    assert commit(pushable, "leak", "--no-verify").returncode == 0
    leak = git(pushable, "rev-parse", "HEAD").strip()
    (pushable / "docs.md").write_text("Referencja.\n")
    git(pushable, "add", "docs.md")
    assert commit(pushable, "fix").returncode == 0
    r = push(pushable)
    assert r.returncode != 0 and leak in r.stderr


@pytest.mark.parametrize("msg, name", [("notes for Acme", "t"), ("notes", "Acme")])
def test_pre_push_refuses_a_word_in_a_commit_message_or_author(pushable, msg, name):
    """Only trees were scanned, so a client name in a commit message or in the author/committer name went out."""
    (pushable / "ok.md").write_text("notatki\n")
    git(pushable, "add", "ok.md")
    assert commit(pushable, msg, name=name).returncode == 0
    r = push(pushable)
    assert r.returncode != 0 and "commit message or identity" in r.stderr


@pytest.mark.skipif(not shutil.which("gitleaks"), reason="gitleaks not installed (./setup.sh installs it for the owner)")
def test_pre_push_refuses_a_secret_added_and_removed_between_pushes(pushable):
    """A secret committed with --no-verify and removed in a later commit went out in history: the gitleaks verdict was
    ignored, or only the tip commit was scanned."""
    (pushable / "conf.py").write_text(f'aws_access_key_id = "{"AKIA" + "Z4XQ7R2M5N6P3W6T"}"\n')
    git(pushable, "add", "conf.py")
    assert commit(pushable, "conf", "--no-verify").returncode == 0
    (pushable / "conf.py").write_text("aws_access_key_id = None\n")
    git(pushable, "add", "conf.py")
    assert commit(pushable, "fix").returncode == 0
    r = push(pushable)
    assert r.returncode != 0 and "secret found" in r.stderr


def test_pre_push_hook_is_inert_without_a_denylist(pushable):
    """Everyone else (no private/ folder, often no gitleaks) could not push at all."""
    (pushable / "private" / "denylist.txt").unlink()
    (pushable / "docs.md").write_text("Referencja od ACME.\n")
    git(pushable, "add", "docs.md")
    assert commit(pushable, "fine", gitleaks="/nonexistent").returncode == 0
    r = push(pushable, gitleaks="/nonexistent")
    assert r.returncode == 0, r.stderr


def test_pre_push_passes_a_clean_push_and_refuses_without_gitleaks(pushable):
    """The hook blocked every push (the owner could not publish), or let one through unscanned without gitleaks."""
    (pushable / "ok.md").write_text("notatki\n")
    git(pushable, "add", "ok.md")
    assert commit(pushable, "notes").returncode == 0
    r = push(pushable, gitleaks="/nonexistent")
    assert r.returncode != 0 and "gitleaks missing" in r.stderr
    r = push(pushable)
    assert r.returncode == 0, r.stderr


def test_hooks_find_the_denylist_from_a_linked_worktree(pushable, tmp_path):
    """private/ exists only in the main worktree, so both hooks exited 0 in a `git worktree add` checkout."""
    wt = tmp_path / "wt"
    git(pushable, "worktree", "add", "-q", "-b", "side", str(wt))
    (wt / "docs.md").write_text("Referencja od ACME.\n")
    git(wt, "add", "docs.md")
    r = commit(wt, "leak")
    assert r.returncode != 0 and "commit blocked" in r.stderr
    assert commit(wt, "leak", "--no-verify").returncode == 0
    r = subprocess.run(["git", "-C", str(wt), "push", "-q", "origin", "side"], capture_output=True, text=True,
                       env=hook_env())
    assert r.returncode != 0 and "push refused" in r.stderr


def test_pre_push_scans_a_new_branch_down_to_the_target_remote_only(pushable, tmp_path):
    """A new branch skipped every commit known to any remote, so a leak already on a private archive went to origin."""
    archive = tmp_path / "archive.git"
    subprocess.run(["git", "init", "-q", "--bare", str(archive)], check=True)
    git(pushable, "remote", "add", "archive", str(archive))
    git(pushable, "checkout", "-q", "-b", "side")
    (pushable / "docs.md").write_text("Referencja od ACME.\n")
    git(pushable, "add", "docs.md")
    assert commit(pushable, "leak", "--no-verify").returncode == 0
    git(pushable, "push", "-q", "--no-verify", "archive", "side")
    r = subprocess.run(["git", "-C", str(pushable), "push", "-q", "origin", "side"], capture_output=True, text=True,
                       env=hook_env())
    assert r.returncode != 0 and "push refused" in r.stderr
