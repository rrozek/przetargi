# Stos compose (hostowany indeks, ADR 0001)

Jeden `compose.yaml` to i produkcja na VPS, i stos deweloperski: `docker compose up -d` startuje `db` i jednorazowy
`ingest`; `docker compose run --rm job przetargi …` wykonuje kroki dzienne.

## Wymagania na hoście (raz)

1. Linux z systemd, Docker Engine z wtyczką `docker compose`.
2. `python3` (blokada `fetch.lock` w `sync_raw.sh`) i AWS CLI (`aws`). Synchronizacja z S3 działa na hoście,
   nie w kontenerze.
3. Użytkownik `przetargi` w grupie `docker`, właściciel checkoutu w `/opt/przetargi` (inna ścieżka lub użytkownik:
   `systemctl edit` na obu usługach).
4. `.env` w checkoucie (z `.env.example`): hasło bazy (bez znaków specjalnych URL, trafia do DSN), `PRZETARGI_S3`,
   `PRZETARGI_UID`/`PRZETARGI_GID` = `id -u`/`id -g` użytkownika `przetargi`.
5. **Nie instaluj** starych `deploy/przetargi.service` i `przetargi.timer` (niżej, deploy jednoosobowy) obok nowych
   unitów: mają tę samą godzinę 06:30 i uruchamiają `przetargi run`, którego już nie ma. Odchodzą w commicie 13.

## Pierwszy deploy: sprawdź przed `enable`

Jako użytkownik `przetargi`, w `/opt/przetargi` (ADR 0001, ryzyko 17):

```sh
aws sts get-caller-identity                     # poświadczenia S3 są na hoście, dla tego użytkownika
aws s3 ls "$(sed -n 's/^PRZETARGI_S3=//p' .env)/" | head    # kubełek z .env jest widoczny
deploy/sync_raw.sh down                         # surowy magazyn przed pierwszym `up` (inaczej ingest od zera)
docker compose build
docker compose run --rm --no-deps job python -c 'import zoneinfo; print(zoneinfo.ZoneInfo("Europe/Warsaw"))'
ls -ln data/raw                                 # właściciel: uid/gid z .env
```

`sync_raw.sh` czyta `PRZETARGI_S3` ze środowiska: `export PRZETARGI_S3=…` przed `down` (`daily.sh` czyta je sam).

## Instalacja unitów

```sh
sudo cp deploy/przetargi-compose.service deploy/przetargi-daily.service deploy/przetargi-daily.timer \
  /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now przetargi-compose.service przetargi-daily.timer
```

- `przetargi-compose.service`: przy starcie hosta `docker compose up -d`; błąd, gdy `ingest` nie zwrócił 0
  (`systemctl status`). Pierwszy ingest pustego wolumenu trwa ~40 min (limit startu 2 h), każdy restart ~3 min.
- `przetargi-daily.timer` (06:30 czasu warszawskiego) uruchamia `deploy/daily.sh`: `fetch` → `sync_raw.sh up` →
  `ingest`.
- Aktualizacja kodu: `git pull && docker compose build && docker compose up -d`. Zmiana `schema.sql` sprawia, że
  następny `ingest` przebudowuje cały indeks (~40 min, limit startu 2 h); stary indeks działa do końca przebudowy.
- Ponowne uruchomienie stosu: `docker compose stop && docker compose up -d`. `docker compose restart` nie czeka,
  aż `db` będzie gotowa (pomija `depends_on`), więc `ingest` może wystartować przed bazą.
- Logi: `journalctl -u przetargi-compose.service -u przetargi-daily.service`, `docker compose logs ingest`.

Poniżej stary deploy jednoosobowy (do usunięcia w commicie 13). Już nie działa: jego `przetargi.service` uruchamia
`przetargi run`, a polecenia `run` i `cards` usunął commit 7 (karty bez `claude -p`).

# Deploy na VPS (Ubuntu/Debian, systemd)

Skrypty są gotowe, ale **jeszcze nieuruchomione**. Nic tu nie loguje się za Ciebie.

## Wymagania na serwerze (raz)

1. Dostęp `ssh user@host` kluczem, użytkownik **nie-root**.
2. `rsync` i `curl` (`sudo apt install rsync curl`).
3. `uv`: `curl -LsSf https://astral.sh/uv/install.sh | sh` (ląduje w `~/.local/bin`).
4. `claude` CLI zainstalowane i **zalogowane przez Ciebie**: `ssh user@host`, potem `claude login`.
   To jedyny krok, którego nie da się zautomatyzować (Twoja licencja). Bez niego `run` działa,
   ale karty nie mają oceny LLM (`llm_status=error`).
5. Linger, żeby timer działał bez zalogowanej sesji: `sudo loginctl enable-linger user`
   (`deploy.sh` próbuje sam i ostrzega, jeśli się nie da).

## Deploy (z lokalnego repo)

```sh
deploy/deploy.sh user@host            # kod do ~/przetargi, uv sync --frozen, unity systemd --user
deploy/deploy.sh user@host apps/prz   # inny katalog (względem $HOME)
```

`remote_dir` to zwykła ścieżka względna: segmenty puste, `.`, `..` i zaczynające się od `.` są odrzucane, a
niepusty katalog, który nie jest checkoutem przetargi (`pyproject.toml` z `name = "przetargi"`), nie zostanie
nadpisany (`rsync --delete`). Samosprawdzenie walidacji bez sieci: `deploy/check_deploy_args.sh`.

**Timer włącza się dopiero, gdy magazyn raw na serwerze ma choć jeden dzień `.done`.** Pusty magazyn oznaczałby, że
pierwszy start timera zrobi pełny ~5 h backfill. Przy pierwszym deployu skrypt wypisze więc dokładne kolejne kroki:
skopiować raw (`--with-raw`, niżej) albo ręcznie uruchomić pierwszy `przetargi fetch` na serwerze i potem
ponownie `deploy.sh`.

Idempotentny: każde kolejne wywołanie aktualizuje kod, zależności i unity. `data/` i `out/` na serwerze
nie są ruszane. `profile.toml` jest nadpisywany wersją lokalną — edytuj go lokalnie i deployuj.

## Skopiowanie lokalnego magazynu raw (~10 GB) zamiast pobierać od nowa

Dopiero gdy lokalny backfill skończył (`BACKFILL COMPLETE`), żeby nie kopiować niedokończonych dni:

```sh
deploy/deploy.sh --with-raw user@host
```

Najpierw zatrzymuje `przetargi.timer` i `przetargi.service` na serwerze (żaden fetch nie pisze w trakcie kopiowania).
Kopiuje tylko dni z `.done`, z `--ignore-existing`: nic na serwerze nie jest kasowane ani nadpisywane. Strony idą
pierwsze, `.done` na końcu, więc przerwany transfer nie zamyka dnia z brakującymi stronami. Wznowienie: ta sama komenda.

## Codzienne uruchomienie

`przetargi.timer`: codziennie 06:30 czasu warszawskiego (`Persistent=true` — nadrabia przegapiony
start). Uruchamia `przetargi.service` = `uv run --frozen przetargi run` z niskim priorytetem CPU/IO. Gdy BZP nie
odpowiada, `run` wypisuje `WARN: fetch failed ...` i robi raport i karty z danych, które już są.

Jeden fetch naraz: `fetch` bierze blokadę `data/raw/fetch.lock` (obok magazynu, wspólną dla każdego checkoutu, który
pobiera do tego samego `--root`). Skrypt bootstrap backfill blokady nie bierze — kończy się sam (`BACKFILL COMPLETE`),
dopiero potem uruchamiaj `run` bez `--offline` na tym magazynie.

Ręcznie: `systemctl --user start przetargi.service`. Najbliższy start: `systemctl --user list-timers`.

## Gdzie co leży na serwerze

- `~/przetargi/data/raw/bzp/` — magazyn raw; baza to Postgres z `compose.yaml` (`docker compose up -d db`), adres w `~/przetargi/.env` (`PRZETARGI_DSN`)
- `~/przetargi/data/feedback.jsonl` — Twoje werdykty (dopisuj tutaj, na serwerze)
- `~/przetargi/out/<run_id>/` (run_id z dokładnością do sekundy) — `report.md`, `cards.md`, `cards.json`, `changes.md`

## Logi

```sh
journalctl --user -u przetargi.service -n 200     # ostatni run
journalctl --user -u przetargi.service -f         # na żywo
systemctl --user status przetargi.service
```

## Rollback

Kod: `git checkout <dobry-sha> && deploy/deploy.sh user@host`, potem `git checkout main`.
Wyłączenie: `ssh user@host systemctl --user disable --now przetargi.timer`.
Dane nie wymagają rollbacku: raw jest tylko dopisywany, `out/` ma osobny katalog na każdy run.

## Następny krok (nie w v1)

Dashboard na Twojej domenie za hasłem (np. reverse proxy z basic auth serwujące `out/`).
