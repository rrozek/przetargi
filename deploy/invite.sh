#!/usr/bin/env bash
# Invites a person by e-mail through Amazon SES. On the host, not in a container: the instance role (IMDSv2) is out
# of the containers' reach, as for sync_raw.sh and backup.sh.
#   deploy/invite.sh <email>             issues a one-time code (`przetargi invite`), renders the e-mail with it
#                                        (`przetargi invite-mail`: its button opens <BASE_URL>/sign-up?code=<code>)
#                                        and sends it with `aws sesv2 send-email`
#   deploy/invite.sh --grants <email>    the same for the grants site (ADR 0008): a grants code, its own mail, links to GRANTS_BASE_URL
#   deploy/invite.sh --dry-run <email>   prints the plain-text e-mail with a placeholder code; issues nothing (also with --grants)
# The code goes from one container to the next through a variable and stdin: never printed, never in a process list
# or the journal. A failed send deletes the just-issued code (`przetargi invite-revoke`) instead of printing it, so no
# valid code exists that nobody received and the code never reaches the terminal; run the script again.
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/env.sh

dry=
product=tenders
while [[ ${1:-} == --* ]]; do
  case $1 in
    --dry-run) dry=1 ;;
    --grants) product=grants ;;
    *) echo "invite.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
email=${1:?usage: deploy/invite.sh [--grants] [--dry-run] <email>}
# one address, nothing the CLI's shorthand syntax (commas, spaces, quotes) or a header could misread
[[ $email =~ ^[^@[:space:],\"\'\<\>]+@[^@[:space:],\"\'\<\>]+\.[^@[:space:],\"\'\<\>]+$ ]] ||
  { echo "invite.sh: not an e-mail address: '$email'" >&2; exit 2; }
from=$(env_key PRZETARGI_MAIL_FROM)
: "${from:?set PRZETARGI_MAIL_FROM (\"przetargi <address@your-domain>\") in .env}"
reply=$(env_key PRZETARGI_MAIL_REPLY_TO)
region=$(env_key AWS_REGION)
site=()  # what the job container's own settings (the tenders site) are replaced with
if [ "$product" = grants ]; then
  base=$(env_key GRANTS_BASE_URL)
  : "${base:?set GRANTS_BASE_URL in .env: the grants invite links to it}"
  site=(-e PRODUCT=grants -e "BASE_URL=$base" -e "MCP_RESOURCE_URL=${base%/}/mcp")
  from="dotacje <$(sed -E 's/^.*<(.*)>.*$/\1/' <<<"$from")>"  # the same address under the site's own name
fi
job() { docker compose run --rm -T ${site[@]+"${site[@]}"} job przetargi "$@"; }

if [ -n "$dry" ]; then
  printf 'From: %s\nTo: %s\n' "$from" "$email"
  [ -z "$reply" ] || printf 'Reply-To: %s\n' "$reply"
  printf '%s' '<KOD-ZAPROSZENIA>' | job invite-mail --text
  exit
fi

umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
code=$(job invite --product "$product" "$email")
code=${code##*$'\n'}  # the code is the command's last line
[[ $code =~ ^[A-Za-z0-9_-]{16,}$ ]] || { echo "invite.sh: 'przetargi invite' printed no code" >&2; exit 1; }
if ! { printf '%s' "$code" | job invite-mail > "$tmp/content.json" &&
  id=$(aws sesv2 send-email ${region:+--region "$region"} --from-email-address "$from" \
    --destination "ToAddresses=$email" ${reply:+--reply-to-addresses "$reply"} \
    --content "file://$tmp/content.json" --query MessageId --output text); }; then
  echo "invite.sh: not sent to $email; revoking the code" >&2
  printf '%s' "$code" | job invite-revoke >&2 ||
    echo "invite.sh: revoking failed too: an unused invite for $email is left in app.invite" >&2
  exit 1
fi
echo "sent to $email, message id $id"
