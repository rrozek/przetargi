"""deploy/sync_raw.sh against the real S3 test prefix (marker `s3`: `uv run --env-file .env pytest -m s3`). Selected
without PRZETARGI_TEST_S3 it fails, never skips. Each run writes under its own sub-prefix and removes it."""

import fcntl
import json
import os
import subprocess
import uuid

import pytest

from conftest import ROOT, setting

pytestmark = pytest.mark.s3
SYNC = ROOT / "deploy" / "sync_raw.sh"


def sync(s3, raw, *args):
    return subprocess.run(["bash", str(SYNC), "up", str(raw), *args], env=os.environ | {"PRZETARGI_S3": s3},
                          capture_output=True, text=True, timeout=300)


def keys(s3):
    bucket, prefix = s3.removeprefix("s3://").split("/", 1)
    out = subprocess.run(["aws", "s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix + "/", "--query",
                          "Contents[].Key", "--output", "json"], capture_output=True, text=True, check=True).stdout
    return {k.removeprefix(prefix + "/") for k in json.loads(out) or []}


@pytest.fixture
def s3():
    s3 = setting("PRZETARGI_TEST_S3", "s3://<bucket>/test in .env (-m s3 was selected)").rstrip("/") + f"/{uuid.uuid4().hex}"
    yield s3
    subprocess.run(["aws", "s3", "rm", "--recursive", "--only-show-errors", s3 + "/"], check=True)


def test_done_uploaded_after_pages(tmp_path, s3):
    """ADR 0001 T17: one pass (or `.done` first) puts a `.done` in S3 while a page of its day failed to upload, and an
    ingest of that copy takes the day as final without the page. A sync next to a running fetch copies a `.done` that
    the fetch wrote after the page pass listed the day."""
    day = tmp_path / "raw" / "ContractNotice" / "2026-11-02"
    day.mkdir(parents=True)
    for name in ("page-000.json.gz", "page-001.json.gz", "page-002.json.gz.tmp"):
        (day / name).write_bytes(b"\x1f\x8b" + name.encode())
    (day / ".done").write_text("2")
    with open(tmp_path / "fetch.lock", "w") as fetching:  # what `przetargi fetch` holds while it runs
        fcntl.flock(fetching, fcntl.LOCK_EX | fcntl.LOCK_NB)
        held = sync(s3, tmp_path / "raw")
    assert held.returncode != 0 and "a fetch is running" in held.stderr, held.stderr
    assert keys(s3) == set()
    day.joinpath("page-001.json.gz").chmod(0)  # this page cannot be read, so the page pass fails
    try:
        failed = sync(s3, tmp_path / "raw")
    finally:
        day.joinpath("page-001.json.gz").chmod(0o644)
    assert failed.returncode != 0, failed.stdout
    assert keys(s3) == {"ContractNotice/2026-11-02/page-000.json.gz"}
    ok = sync(s3, tmp_path / "raw")
    assert ok.returncode == 0, ok.stderr
    assert keys(s3) == {f"ContractNotice/2026-11-02/{n}" for n in ("page-000.json.gz", "page-001.json.gz", ".done")}
    again = sync(s3, tmp_path / "raw")  # incremental: nothing new, nothing sent
    assert again.returncode == 0 and "upload:" not in again.stdout, again.stdout
