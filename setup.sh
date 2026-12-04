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

say "Zależności Pythona (uv sync; uv sam pobierze Pythona 3.12+, jeśli trzeba)"
uv sync

if git rev-parse --git-dir >/dev/null 2>&1; then
  git config core.hooksPath tools/hooks   # pre-commit privacy scan; inert without private/denylist.txt
fi

say "Testy"
uv run pytest -q

say "Gotowe."
if [[ -f profile.toml ]]; then
  uv run przetargi check || true
  echo "Dalej: uv run przetargi run   (albo: claude, a w nim „zrób przebieg”)"
else
  cat <<'EOF'
Dalej:
  1. claude            (przy pierwszym uruchomieniu zaloguj się swoim kontem Claude)
  2. napisz: zacznijmy  (wywiad ustawi Twój profil, pobierze dane i pokaże pierwsze karty)
EOF
fi
