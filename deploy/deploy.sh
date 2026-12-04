#!/usr/bin/env bash
# Usage: deploy/deploy.sh [--with-raw] user@host [remote_dir]
#   remote_dir: relative to the remote $HOME, default "przetargi".
#   --with-raw: also copy the finished (.done) days of the local data/raw/ store (one-off, ~10 GB; never overwrites).
# Idempotent: re-running updates code, deps and units; data/ and out/ on the server are never touched.
# Self-check of the remote_dir validation: deploy/check_deploy_args.sh
set -euo pipefail

with_raw=0
if [[ "${1:-}" == "--with-raw" ]]; then with_raw=1; shift; fi
host="${1:?usage: deploy.sh [--with-raw] user@host [remote_dir]}"
dir="${2:-przetargi}"
# rsync --delete targets this dir and it is interpolated into remote commands: plain segments only,
# none empty, ".", ".." or dot-leading (a "." or ".ssh" would mirror the repo over $HOME and delete the rest)
seg='[A-Za-z0-9_-][A-Za-z0-9._-]*'
[[ "$dir" =~ ^$seg(/$seg)*$ ]] || { echo "remote_dir must be a plain path relative to \$HOME (no '.'-leading or empty segments)" >&2; exit 2; }

repo="$(cd "$(dirname "$0")/.." && pwd)"
(( ! with_raw )) || [[ -d "$repo/data/raw/bzp" ]] || { echo "--with-raw: no local store at $repo/data/raw/bzp" >&2; exit 2; }

# refuse --delete into a non-empty dir that is not a przetargi checkout
ssh "$host" "d=\"\$HOME/$dir\"
if [ -d \"\$d\" ] && [ -n \"\$(ls -A \"\$d\")\" ] && ! grep -qE '^name *= *\"przetargi\"' \"\$d/pyproject.toml\" 2>/dev/null; then
  echo \"refusing: \$d is not empty and not a przetargi checkout (no pyproject.toml with name przetargi)\" >&2; exit 3
fi
mkdir -p \"\$d/data/raw\" ~/.config/systemd/user"

# --delete removes stale code only; excluded paths (data, out, .venv) are left alone on the server
rsync -az --delete \
  --exclude .git/ --exclude .venv/ --exclude data/ --exclude out/ --exclude __pycache__/ --exclude private/ \
  "$repo/" "$host:$dir/"

if (( with_raw )); then
  # no remote fetch may write the store while we copy into it
  ssh "$host" "systemctl --user stop przetargi.timer przetargi.service 2>/dev/null || true"
  done_days() { (cd "$repo/data/raw" && find bzp -mindepth 3 -maxdepth 3 -name .done | sed 's|/\.done$||'); }
  # pages first, then .done: an interrupted copy never seals a day with missing pages.
  # No --partial: with --ignore-existing a half-copied page would be kept forever.
  # shortcut: a remote day dir the server fetched partially keeps its own pages and gets the local rest, then is sealed;
  # pages of a past day are near-identical between fetches. Upgrade: skip remote non-done day dirs if that ever bites.
  rsync -a -r --ignore-existing --exclude .done --files-from=<(done_days) "$repo/data/raw/" "$host:$dir/data/raw/"
  rsync -a --ignore-existing --files-from=<(done_days | sed 's|$|/.done|') "$repo/data/raw/" "$host:$dir/data/raw/"
fi

sed "s|^WorkingDirectory=.*|WorkingDirectory=%h/$dir|" "$repo/deploy/przetargi.service" \
  | ssh "$host" "cat > ~/.config/systemd/user/przetargi.service"
scp -q "$repo/deploy/przetargi.timer" "$host:.config/systemd/user/przetargi.timer"

ssh "$host" bash -s <<REMOTE
set -euo pipefail
export PATH="\$HOME/.local/bin:\$PATH"
cd ~/'$dir'
uv sync --frozen
command -v claude >/dev/null || echo "WARN: claude CLI not found; cards will run without LLM until you install it and run 'claude login'" >&2
loginctl enable-linger "\$USER" 2>/dev/null || echo "WARN: enable-linger failed; ask root: sudo loginctl enable-linger \$USER (else the timer runs only while you are logged in)" >&2
systemctl --user daemon-reload
# an empty store would turn the first timer run into a ~5 h full backfill: only enable once a day is finished
if [ -n "\$(find data/raw/bzp -name .done -print -quit 2>/dev/null)" ]; then
  systemctl --user enable --now przetargi.timer
  systemctl --user list-timers przetargi.timer --no-pager
else
  cat <<MSG
Timer NOT enabled: the server's raw store has no finished (.done) day yet. Next, one of:
  a) copy the local store (after the local backfill printed BACKFILL COMPLETE):
       deploy/deploy.sh --with-raw $host $dir
  b) or run the first fetch on the server by hand (~5 h, resumable), then re-run deploy.sh to enable the timer:
       ssh $host 'cd ~/$dir && nohup ~/.local/bin/uv run --frozen przetargi fetch > fetch.log 2>&1 < /dev/null &'
MSG
fi
REMOTE
