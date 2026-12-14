"""The invite e-mail (web.invite_mail, `przetargi invite-mail`) that deploy/invite.sh sends through SES. Each test name
says the regression it catches."""

import io
import json
import re

import pytest

from przetargi import cli, config, web

CODE = "Zx9_k-Q2wErTyUiOp3aSdF"
ARGS = dict(base_url="https://przetargi.example.test/", mcp_url="https://przetargi.example.test/mcp",
            contact="kontakt@example.test")


def parts(email="osoba@example.test", code=CODE):
    body = web.invite_mail(code, email, **ARGS)["Simple"]["Body"]
    return body["Text"]["Data"], body["Html"]["Data"]


def test_every_placeholder_is_filled_in_both_parts():
    """A placeholder renamed in one template but not in the code (or `$$` typed for `$`) reaches the person as
    `$mcp_url`, or substitute() fails only at the first real invite."""
    for part in parts():
        assert not re.search(r"\$\{?[a-z_]", part)
        assert "https://przetargi.example.test/mcp" in part and "kontakt@example.test" in part
        assert "https://przetargi.example.test/privacy" in part and "https://przetargi.example.test/panel" in part
        assert "//panel" not in part and "//privacy" not in part  # BASE_URL's trailing slash dropped


def test_code_appears_once_in_its_place():
    """The code is the one thing the person must copy: once in each part, on its own line in the text, in the
    monospace block in the HTML."""
    text, page = parts()
    assert text.count(CODE) == 1 and page.count(CODE) == 1
    assert f"\n    {CODE}\n" in text
    assert re.search(r"<p [^>]*monospace[^>]*>" + re.escape(CODE) + "</p>", page)


def test_email_is_escaped_in_html_only():
    """An address is text: in the HTML part it must not become markup, in the plain text it must stay as typed."""
    email = 'a<b>&"c@example.test'
    text, page = parts(email)
    assert "<b>" not in page and "a&lt;b&gt;&amp;&quot;c@example.test" in page
    assert text.count(email) == 1


def test_cli_prints_the_ses_content_with_the_code_from_stdin(monkeypatch, capsys):
    """deploy/invite.sh passes the code on stdin (never in argv) and hands the output to `aws sesv2 send-email
    --content file://…` unchanged: it must be that JSON shape, with the deployment's URLs."""
    for k, v in {"BASE_URL": "https://przetargi.example.test", "MCP_RESOURCE_URL": "https://przetargi.example.test/mcp",
                 "AUTH_INTERNAL_URL": "http://auth.invalid:3001", "AUTH_INTERNAL_TOKEN": "t",
                 "ALLOWED_CLIENT_HOSTS": "claude.ai", "PRZETARGI_CONTACT": "kontakt@example.test"}.items():
        monkeypatch.setenv(k, v)
    config.settings.cache_clear()
    monkeypatch.setattr("sys.stdin", io.StringIO(CODE + "\n"))
    cli.main(["invite-mail", "osoba@example.test"])
    content = json.loads(capsys.readouterr().out)
    assert content["Simple"]["Subject"]["Data"] == web.INVITE_SUBJECT
    assert CODE in content["Simple"]["Body"]["Text"]["Data"] and CODE in content["Simple"]["Body"]["Html"]["Data"]
    monkeypatch.setattr("sys.stdin", io.StringIO(""))
    with pytest.raises(SystemExit, match="stdin"):
        cli.main(["invite-mail", "osoba@example.test"])
    monkeypatch.delenv("PRZETARGI_CONTACT")
    with pytest.raises(SystemExit, match="PRZETARGI_CONTACT"):
        cli.main(["invite-mail", "osoba@example.test"])
    config.settings.cache_clear()


def test_invite_revoke_refuses_a_code_as_its_argument():
    """A code typed as the argument would land in the process list and shell history, and revoke nothing."""
    with pytest.raises(SystemExit, match="email"):
        cli.main(["invite-revoke", "Zx9_k-Q2wErTyUiOp3aSdF"])
