#!/usr/bin/env bash
# Self-check of deploy.sh's remote_dir validation, no network: ssh is stubbed to exit 99, so
# exit 2 = rejected before any remote command, exit 99 = accepted (reached ssh). Run: deploy/check_deploy_args.sh
set -uo pipefail
stub="$(mktemp -d)"; trap 'rm -rf "$stub"' EXIT
for t in ssh rsync scp; do printf '#!/bin/sh\nexit 99\n' > "$stub/$t"; chmod +x "$stub/$t"; done
fail=0
check() {  # expected_rc remote_dir
  PATH="$stub:$PATH" "$(dirname "$0")/deploy.sh" u@h "$2" 2>/dev/null; rc=$?
  [[ $rc == "$1" ]] || { echo "FAIL: '$2' exit $rc, want $1"; fail=1; }
}
for bad in . ./ .. ../x a/. a/.. a//b a/ /abs .ssh .config a/.hidden 'a b' 'a;b' "a'b" '~' '$HOME' x/../y; do check 2 "$bad"; done
for ok in przetargi apps/prz a.b/c-d_e x..y; do check 99 "$ok"; done
(( fail )) || echo "deploy.sh remote_dir validation: all cases OK"
exit $fail
