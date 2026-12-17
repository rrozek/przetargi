#!/usr/bin/env bash
# Sends the mails the auth service queued in app.mail_outbox (ADR 0004 § 3.1: password reset), every minute from
# przetargi-mail.timer. On the host, not in a container: the instance role (IMDSv2) is out of the containers' reach,
# as for invite.sh, whose SES call this repeats (From PRZETARGI_MAIL_FROM, Reply-To PRZETARGI_MAIL_REPLY_TO, AWS_REGION).
#
# Contract of `przetargi mail-outbox` (the CLI, run in the job container with the owner's DSN):
#   - prints one JSON object per line for each row of app.mail_outbox, oldest first:
#       {"to": "<address>", "subject": "<text>", "text": "<plain-text body>", "html": "<HTML body>"}
#     and nothing else on stdout (diagnostics go to stderr);
#   - deletes exactly the rows it printed, in the transaction that read them (SELECT … FOR UPDATE SKIP LOCKED, then
#     DELETE), so two runs never print one row twice and a row inserted meanwhile waits for the next run;
#   - deletes without printing rows older than one hour (auth's RESET_TOKEN_SECONDS: the link inside has expired);
#   - exits 0 with no output when nothing is due.
# A mail the CLI printed and SES then refused is gone (the row was deleted): it is reported on stderr and the unit
# fails, so przetargi-alert@ fires; the person asks for a new link. The address and the link never reach the journal.
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

from=$(env_key PRZETARGI_MAIL_FROM)
: "${from:?set PRZETARGI_MAIL_FROM (\"przetargi <address@your-domain>\") in .env}"
reply=$(env_key PRZETARGI_MAIL_REPLY_TO)
region=$(env_key AWS_REGION)

umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
docker compose run --rm -T job przetargi mail-outbox > "$tmp/out.jsonl"

sent=0 failed=0 n=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  n=$((n + 1))
  # one mail: its address on stdout, the SES `--content` JSON in content.json
  if ! to=$(printf '%s' "$line" | python3 -c '
import json, sys
m = json.load(sys.stdin)
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump({"Simple": {"Subject": {"Data": m["subject"], "Charset": "UTF-8"},
                          "Body": {"Text": {"Data": m["text"], "Charset": "UTF-8"},
                                   "Html": {"Data": m["html"], "Charset": "UTF-8"}}}}, f, ensure_ascii=False)
print(m["to"])' "$tmp/content.json"); then
    echo "mail-outbox.sh: mail $n is not the JSON object the contract names; skipped" >&2
    failed=$((failed + 1)); continue
  fi
  # one address, nothing the CLI's shorthand syntax (commas, spaces, quotes) or a header could misread (invite.sh)
  if ! [[ $to =~ ^[^@[:space:],\"\'\<\>]+@[^@[:space:],\"\'\<\>]+\.[^@[:space:],\"\'\<\>]+$ ]]; then
    echo "mail-outbox.sh: mail $n has no valid address; skipped" >&2
    failed=$((failed + 1)); continue
  fi
  if aws sesv2 send-email ${region:+--region "$region"} --from-email-address "$from" \
      --destination "ToAddresses=$to" ${reply:+--reply-to-addresses "$reply"} \
      --content "file://$tmp/content.json" --query MessageId --output text > /dev/null; then
    sent=$((sent + 1))
  else
    echo "mail-outbox.sh: SES refused mail $n; it is lost (the person asks again)" >&2
    failed=$((failed + 1))
  fi
done < "$tmp/out.jsonl"

[ "$n" -eq 0 ] || echo "mail-outbox: $sent sent, $failed failed"
[ "$failed" -eq 0 ]
