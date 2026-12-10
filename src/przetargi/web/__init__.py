"""Pages the app server serves as they are, apart from the values that only the deployment knows."""

import html
import os
import pathlib
import string

PRIVACY_KEYS = {"controller": "PRZETARGI_CONTROLLER", "contact": "PRZETARGI_CONTACT"}


def privacy_page():
    """`/privacy` (ADR 0001 § 9) with the controller and the contact from the environment: the names never enter the
    public repo. Without them the start stops, like every other setting (`config.py`)."""
    missing = [k for k in PRIVACY_KEYS.values() if not os.environ.get(k)]
    if missing:
        raise SystemExit(f"przetargi: missing environment: {', '.join(missing)} (see .env.example)")
    page = (pathlib.Path(__file__).parent / "privacy.html").read_text(encoding="utf-8")
    return string.Template(page).substitute({k: html.escape(os.environ[v]) for k, v in PRIVACY_KEYS.items()})
