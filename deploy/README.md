# Stos compose (hostowany indeks, ADR 0001)

Jeden `compose.yaml` to i produkcja na VPS, i stos deweloperski: `docker compose up -d` startuje `db`, jednorazowy
`dbinit` (rola i schemat `auth`) i jednorazowy `ingest`; `docker compose run --rm job przetargi …` wykonuje kroki
dzienne.

## Wymagania na hoście (raz)

1. Linux z systemd, Docker Engine z wtyczką `docker compose`.
2. `python3` (blokada `fetch.lock` w `sync_raw.sh`) i AWS CLI (`aws`). Synchronizacja z S3 działa na hoście,
   nie w kontenerze.
3. Użytkownik `przetargi` w grupie `docker`, właściciel checkoutu w `/opt/przetargi` (inna ścieżka lub użytkownik:
   `systemctl edit` na obu usługach).
4. `.env` w checkoucie (z `.env.example`): hasło bazy (bez znaków specjalnych URL, trafia do DSN), `PRZETARGI_S3`,
   `PRZETARGI_UID`/`PRZETARGI_GID` = `id -u`/`id -g` użytkownika `przetargi`.
   Do tego klucze usługi kont (sekcja „auth” w `.env.example`): `docker compose` wymaga ich przy każdym poleceniu,
   także gdy `auth` nie działa. `POSTGRES_PASSWORD`, `AUTH_DB_PASSWORD`, `SERVE_DB_PASSWORD`, `BETTER_AUTH_SECRET` i
   `AUTH_INTERNAL_TOKEN` losowe (`openssl rand -hex 32`): wartość z `change-me` albo za krótka (hasła < 16, sekrety
   < 32 znaków) zatrzymuje `dbinit` i usługę `auth`.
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

## Role `auth` i `serve` na istniejącym wolumenie (`dbinit`)

Skrypty z `/docker-entrypoint-initdb.d` Postgres uruchamia tylko na pustym katalogu danych, a wolumeny dev i produkcji
już istnieją. Dlatego role `auth` (usługa kont) i `serve` (serwer aplikacji) oraz schemat `auth` tworzy jednorazowa
usługa `dbinit` (`psql -f deploy/init.sql`) przy **każdym** `docker compose up`: istniejącej roli nie tworzy drugi raz,
hasła ustawia na `AUTH_DB_PASSWORD` i `SERVE_DB_PASSWORD` z `.env` (zmiana hasła = zmiana w `.env` i
`docker compose up -d`). `ingest` i `auth` startują dopiero po jej sukcesie, więc `app.sql` zawsze widzi role i nadaje
im dostęp: `auth` do `app.invite`, `serve` do odczytu indeksu i zapisu w `app` (nic w `auth` ani w `app.invite`;
każde zapytanie `serve` przerywane po 30 s). Serwer aplikacji łączy
się jako `serve` (DSN `x-serve-dsn` w `compose.yaml`), nigdy jako właściciel, który jest superużytkownikiem. Błąd
`dbinit` (też hasło-zaślepka) zatrzymuje `compose up` (i `przetargi-compose.service`): `docker compose logs dbinit`.
Na świeżym wolumenie rejestracja działa dopiero po pierwszym `ingest` (wcześniej nie ma `app.invite`).

## Usługa kont (`auth`, Better Auth)

Na razie poza domyślnym startem: `docker compose --profile auth up -d auth` (buduje `auth/`, czeka na `dbinit`).
Port `PRZETARGI_AUTH_PORT` (127.0.0.1) to strona publiczna: logowanie, rejestracja z kodem, OAuth dla klientów MCP.
Wewnętrzne wejście aplikacji (port 3001 kontenera: JWKS, sesja panelu, usuwanie kont) nie jest wystawione na hoście,
osiąga je tylko sieć compose, i każde żądanie musi nieść `AUTH_INTERNAL_TOKEN` (inaczej 401). **Nigdy** nie kieruj na
nie proxy i nie podłączaj kontenera proxy do sieci compose (ADR 0001, ryzyko 23). Klienci MCP: tylko dokumenty CIMD z
hostów `ALLOWED_CLIENT_HOSTS` (`claude.ai`); aplikacja przyjmuje też nagłówek `Origin: https://<host>` z tej listy.

### Proxy (nginx na hoście) przed stroną publiczną

Limit prób logowania (3 na 10 s) liczy się per adres klienta z nagłówka `X-Real-IP`, który proxy musi **nadpisać**
(ADR 0001, ryzyko 29). Bez niego wszyscy dzielą jeden licznik i jeden atakujący blokuje logowanie wszystkim; gdyby
proxy przepuszczało nagłówek od klienta, atakujący wybierałby sobie licznik. Dla każdej ścieżki usługi kont
(`/api/auth/`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, `/sign-in`, `/sign-up`,
`/consent`):

```nginx
location /api/auth/ {
    proxy_pass http://127.0.0.1:<PRZETARGI_AUTH_PORT>;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;          # nadpisuje wartość od klienta: klucz limitu
    proxy_set_header X-Forwarded-For $remote_addr;    # nadpisuje, nie dopisuje ($proxy_add_x_forwarded_for)
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 16k;                          # usługa i tak odrzuca większe (413)
}
```

Gdy przed nginx stoi jeszcze jedno proxy lub CDN, `$remote_addr` to jego adres: wtedy `set_real_ip_from <jego
zakres>; real_ip_header X-Forwarded-For;` w nginx, nigdy przepuszczanie nagłówka klienta. `proxy_pass` z
`<PRZETARGI_AUTH_PORT>` wpisanym na stałe, nie ze zmiennej.

Testy usługi (`-m auth`) na osobnym projekcie compose, żeby nie dotykać wolumenu `przetargi_pgdata`;
`compose.test.yaml` wystawia wewnętrzne wejście na `PRZETARGI_AUTH_INTERNAL_PORT`, tylko na potrzeby testów:

```sh
export COMPOSE_PROJECT_NAME=przetargi-authtest PRZETARGI_DB_PORT=55433 PRZETARGI_AUTH_PORT=53001 \
  PRZETARGI_AUTH_INTERNAL_PORT=53002 BASE_URL=http://localhost:53001 MCP_RESOURCE_URL=http://localhost:53001/mcp
docker compose -f compose.yaml -f compose.test.yaml --profile auth up -d --build --wait auth   # z nim db i dbinit
PRZETARGI_DSN=postgresql://przetargi:<hasło>@127.0.0.1:55433/przetargi uv run python \
  -c 'from przetargi import db; db.apply_schema(db.connect())'      # app.invite bez pełnego ingestu
PRZETARGI_TEST_DSN=postgresql://przetargi:<hasło>@127.0.0.1:55433/postgres PRZETARGI_TEST_AUTH_URL=$BASE_URL \
  AUTH_INTERNAL_URL=http://127.0.0.1:53002 uv run pytest -m auth      # reszta ustawień z .env
docker compose -f compose.yaml -f compose.test.yaml --profile auth down -v
```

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
