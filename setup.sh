#!/usr/bin/env bash
# Installs what przetargi needs: uv (Python toolchain), Claude Code (`claude`), the Python dependencies; runs the tests.
# Safe to run again: it only installs what is missing. macOS and Linux.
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

for tool in git curl python3; do
  command -v "$tool" >/dev/null || { echo "Brak '$tool'. Zainstaluj go (macOS: xcode-select --install; Linux: menedżer pakietów) i uruchom ponownie." >&2; exit 1; }
done

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"   # where the uv and Claude Code installers put their binaries

if ! command -v uv >/dev/null; then
  say "Brak uv (https://docs.astral.sh/uv/)."
  ask "Zainstalować uv oficjalnym instalatorem?" || { echo "Bez uv nie da się uruchomić narzędzia." >&2; exit 1; }
  curl -LsSf https://astral.sh/uv/install.sh | sh
  command -v uv >/dev/null || { echo "uv zainstalowany, ale nie ma go w PATH. Otwórz nowy terminal i uruchom ./setup.sh ponownie." >&2; exit 1; }
fi
say "uv: $(uv --version)"

if ! command -v claude >/dev/null; then
  say "Brak Claude Code (claude). Narzędzie używa go do oceny kart i do wywiadu konfiguracyjnego."
  if ask "Zainstalować Claude Code oficjalnym instalatorem?"; then
    curl -fsSL https://claude.ai/install.sh | bash
  fi
fi
if command -v claude >/dev/null; then
  say "claude: $(claude --version 2>/dev/null || echo zainstalowany)"
else
  echo "UWAGA: bez 'claude' karty powstaną tylko z reguł (decyzja „do_oceny”), a wywiad zrobisz ręcznie (profile.example.toml)." >&2
fi

say "Zależności Pythona (uv sync; uv sam pobierze Pythona z .python-version, jeśli trzeba)"
uv sync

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
[[ -f .env ]] || python3 - .env.example > .env <<'PY'
import re, secrets, sys
lines, own = open(sys.argv[1]).read().splitlines(), {}
for i, line in enumerate(lines):
    m = re.fullmatch(r"(\w+)=(change-me[-\w]*)", line)
    if m:
        own.setdefault(m[2], []).append(secrets.token_hex(32))
        lines[i] = f"{m[1]}={own[m[2]][-1]}"
for i, line in enumerate(lines):
    if line.startswith("#"):
        continue
    lines[i] = re.sub(r"change-me[-\w]*", lambda m: own[m[0]][0] if len(own.get(m[0], ())) == 1 else
                      sys.exit(f"setup.sh: no single value for {m[0]} in {line!r}"), line)
print("\n".join(lines))
PY
docker compose up -d --wait db

say "Testy"
uv run pytest -q

say "Gotowe."
if [[ -f profile.toml ]]; then
  uv run przetargi check || true
  echo "Dalej: uv run --env-file .env przetargi report   (albo: claude, a w nim „zrób przebieg”)"
else
  cat <<'EOF'
Dalej:
  1. claude            (przy pierwszym uruchomieniu zaloguj się swoim kontem Claude)
  2. napisz: zacznijmy  (wywiad ustawi Twój profil, pobierze dane i pokaże pierwsze karty)
EOF
fi
