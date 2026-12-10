"""setup.sh's .env from .env.example. Each test name says the regression it catches."""

import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_setup_env_gives_each_secret_its_own_value_and_the_dsns_the_db_password(tmp_path):
    """setup.sh put one random hex into every `change-me`: BETTER_AUTH_SECRET == AUTH_INTERNAL_TOKEN and every
    password shared a prefix."""
    script = ROOT.joinpath("setup.sh").read_text()
    step = re.search(r"^\[\[ -f \.env \]\] \|\| python3 .*?^PY$", script, re.M | re.S)[0]  # the step that writes .env
    shutil.copy(ROOT / ".env.example", tmp_path / ".env.example")
    subprocess.run(["bash", "-c", step], cwd=tmp_path, check=True)
    env = dict(line.split("=", 1) for line in (tmp_path / ".env").read_text().splitlines()
               if "=" in line and not line.startswith("#"))
    example = dict(line.split("=", 1) for line in (ROOT / ".env.example").read_text().splitlines()
                   if "=" in line and not line.startswith("#"))
    keys = [k for k, v in example.items() if re.fullmatch(r"change-me[-\w]*", v)]
    assert "POSTGRES_PASSWORD" in keys
    assert not any("change-me" in v for v in env.values())
    secrets = [env[k] for k in keys]
    assert len(set(secrets)) == len(secrets) and all(len(s) >= 32 for s in secrets)
    for dsn in ("PRZETARGI_DSN", "PRZETARGI_TEST_DSN"):
        assert f"przetargi:{env['POSTGRES_PASSWORD']}@" in env[dsn]
