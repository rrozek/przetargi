#!/usr/bin/env bash
# Dev prerequisites of this repo: Node (through nvm), flock, the npm dependencies, the git hooks (and gitleaks for the
# owner), .env and the compose database; runs the checks. Safe to run again: it only installs what is missing.
# macOS and Linux; needs Docker with `docker compose`.
# Usage: ./setup.sh [-y]    (-y: install missing tools without asking)
set -euo pipefail
cd "$(dirname "$0")"
yes=0; [[ "${1:-}" == "-y" ]] && yes=1

say() { printf '\n==> %s\n' "$*"; }
ask() {  # ask "question" → 0 when the answer is yes (or -y)
  (( yes )) && return 0
  read -r -p "$1 [T/n] " a </dev/tty || return 1
  [[ -z "$a" || "$a" =~ ^[TtYy] ]]
}

for tool in git curl docker; do
  command -v "$tool" >/dev/null || { echo "Brak '$tool'. Zainstaluj go (macOS: xcode-select --install; Linux: menedżer pakietów) i uruchom ponownie." >&2; exit 1; }
done

NODE_VERSION="$(cat .nvmrc)"   # = package.json engines, the Dockerfiles' image tag
NVM_VERSION=0.40.3
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
nvm_run() {  # nvm is a shell function and does not run under `set -eu`
  set +eu
  . "$NVM_DIR/nvm.sh" >/dev/null && "$@"
  local rc=$?
  set -eu
  return $rc
}
node_ok() { command -v node >/dev/null && [[ "$(node --version)" == "v$NODE_VERSION" ]]; }

if ! node_ok && [[ -s "$NVM_DIR/nvm.sh" ]]; then
  nvm_run nvm use "$NODE_VERSION" >/dev/null 2>&1 || true
fi
if ! node_ok; then
  say "Brak Node $NODE_VERSION (backend, testy i hooki prywatności)."
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    ask "Zainstalować nvm $NVM_VERSION (https://github.com/nvm-sh/nvm) oficjalnym instalatorem, a nim Node $NODE_VERSION?" ||
      { echo "Bez Node $NODE_VERSION nie da się uruchomić testów ani narzędzia (albo zainstaluj go sam: https://nodejs.org)." >&2; exit 1; }
    curl -fsSo- "https://raw.githubusercontent.com/nvm-sh/nvm/v$NVM_VERSION/install.sh" | PROFILE=/dev/null bash
  else
    ask "Zainstalować Node $NODE_VERSION przez nvm?" || { echo "Bez Node $NODE_VERSION nie da się uruchomić testów ani narzędzia." >&2; exit 1; }
  fi
  nvm_run nvm install "$NODE_VERSION" >/dev/null
  nvm_run nvm use "$NODE_VERSION" >/dev/null
  node_ok || { echo "Node $NODE_VERSION zainstalowany, ale nie ma go w PATH. Otwórz nowy terminal, wpisz 'nvm use' i uruchom ./setup.sh ponownie." >&2; exit 1; }
fi
say "node: $(node --version), npm: $(npm --version)"

# flock(1): the fetch lock (src/fetch.ts) and deploy/sync_raw.sh; util-linux on Linux, a brew package on macOS
if ! command -v flock >/dev/null; then
  say "Brak flock (blokada pobierania BZP)."
  if [[ "$(uname -s)" == Darwin ]] && command -v brew >/dev/null && ask "Zainstalować flock przez brew?"; then
    brew install flock
  else
    echo "Zainstaluj flock (macOS: brew install flock; Linux: util-linux) i uruchom ./setup.sh ponownie." >&2; exit 1
  fi
fi

say "Zależności (npm ci: aplikacja, usługa kont auth/, panel/)"
for dir in . auth panel; do
  (cd "$dir" && npm ci --no-audit --no-fund --loglevel=error)
done
say "Panel i lista kart MCP Apps (vite build: panel/dist, panel/karty/dist; testy serwera czytają listę kart)"
(cd panel && npm run build --silent >/dev/null)

if git rev-parse --git-dir >/dev/null 2>&1; then
  git config core.hooksPath tools/hooks   # pre-commit/pre-push privacy and secret scan; inert without private/denylist.txt
fi

GITLEAKS_VERSION=8.30.1   # the owner's hooks refuse to commit or push without it
if [[ -f private/denylist.txt ]] && ! command -v gitleaks >/dev/null; then
  say "Brak gitleaks (skaner sekretów w hookach pre-commit i pre-push)."
  if ask "Zainstalować gitleaks $GITLEAKS_VERSION?"; then
    if [[ "$(uname -s)" == Darwin ]] && command -v brew >/dev/null; then
      brew install gitleaks
    else
      os="$(uname -s | tr '[:upper:]' '[:lower:]')"
      case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) echo "Nieznana architektura $(uname -m)." >&2; exit 1 ;; esac
      tgz="gitleaks_${GITLEAKS_VERSION}_${os}_${arch}.tar.gz"
      url="https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION"
      d="$(mktemp -d)"
      curl -fsSL -o "$d/$tgz" "$url/$tgz"
      curl -fsSL -o "$d/sums" "$url/gitleaks_${GITLEAKS_VERSION}_checksums.txt"
      (cd "$d" && grep " $tgz\$" sums | { command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -; }) \
        || { echo "gitleaks: zła suma kontrolna, nie instaluję." >&2; exit 1; }
      tar -xzf "$d/$tgz" -C "$d" gitleaks && mkdir -p "$HOME/.local/bin" && mv "$d/gitleaks" "$HOME/.local/bin/"
      rm -rf "$d"
    fi
  else
    echo "UWAGA: bez gitleaks hooki odmówią commita i pusha." >&2
  fi
fi

say "Baza danych (Postgres w Dockerze, ustawienia w .env)"
# every placeholder key gets its own random value; a DSN carrying a password's placeholder gets that password
[[ -f .env ]] || node --input-type=module - .env.example > .env <<'JS'
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
const lines = readFileSync(process.argv[2], "utf8").split("\n");
if (lines.at(-1) === "") lines.pop();
const own = new Map();
lines.forEach((line, i) => {
  const m = /^(\w+)=(change-me[-\w]*)$/u.exec(line);
  if (!m) return;
  const value = randomBytes(32).toString("hex");
  own.set(m[2], [...(own.get(m[2]) ?? []), value]);
  lines[i] = `${m[1]}=${value}`;
});
const out = lines.map((line) => line.startsWith("#") ? line : line.replace(/change-me[-\w]*/gu, (p) => {
  if (own.get(p)?.length !== 1) {
    console.error(`setup.sh: no single value for ${p} in ${JSON.stringify(line)}`);
    process.exit(1);
  }
  return own.get(p)[0];
}));
console.log(out.join("\n"));
JS
docker compose up -d --wait db

say "Testy (typy, lint, testy na bazie z compose)"
npm run check

say "Gotowe. Instrukcje dla agentów: CLAUDE.md; wdrożenie: deploy/README.md."
