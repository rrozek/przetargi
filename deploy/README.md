# Stos compose (hostowany indeks, ADR 0001)

Jeden `compose.yaml` to i produkcja na VPS, i stos deweloperski: `docker compose up -d` startuje `db`, jednorazowy
`dbinit` (role i schemat `auth`) i jednorazowy `ingest`; `--profile auth` dokłada usługę kont (`auth`) i serwer
aplikacji (`app`, commit 10). `docker compose run --rm job przetargi …` wykonuje kroki dzienne. Przed stosem stoi
istniejące na hoście proxy nginx z certbotem (nie ma go w compose): `deploy/nginx-site.conf.example`.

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
   < 32 znaków) zatrzymuje `dbinit` i usługę `auth`. Kopie zapasowe: `PRZETARGI_S3_BACKUP` i
   `PRZETARGI_BACKUP_RECIPIENT` (sekcja „Kopie zapasowe”). Strona `/privacy`: `PRZETARGI_CONTROLLER` (administrator
   danych: nazwa i adres) i `PRZETARGI_CONTACT` (e-mail do spraw danych); bez nich aplikacja nie wyrenderuje strony.
   **Kopię `.env` trzymaj poza hostem** (menedżer haseł): odtworzenie kont z kopii zapasowej wymaga tego samego
   `BETTER_AUTH_SECRET` (szyfruje klucz podpisu tokenów w `auth.jwks`, ADR 0001 ryzyko 33).
5. `age` (`apt install age`): szyfruje kopie zapasowe na hoście.
6. **Nie instaluj** starych `deploy/przetargi.service` i `przetargi.timer` (niżej, deploy jednoosobowy) obok nowych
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
  deploy/przetargi-backup.service deploy/przetargi-backup.timer deploy/przetargi-alert@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now przetargi-compose.service przetargi-daily.timer przetargi-backup.timer
```

- `przetargi-compose.service`: przy starcie hosta `docker compose --profile auth up -d` (cały stos); błąd, gdy
  `ingest` nie zwrócił 0 (`systemctl status`). Pierwszy ingest pustego wolumenu trwa ~40 min (limit startu 2 h), każdy restart ~3 min.
- `przetargi-daily.timer` (06:30 czasu warszawskiego) uruchamia `deploy/daily.sh`: `fetch` → `sync_raw.sh up` →
  `ingest` → `reports` (raporty niszy wszystkich osób) → `backup.sh check` (najnowsza kopia zapasowa młodsza niż
  26 h, inaczej usługa kończy się błędem). Błąd `reports` też kończy usługę błędem, po wykonaniu wcześniejszych kroków.
- Aktualizacja kodu: `git pull && docker compose --profile auth build && docker compose --profile auth up -d`. Zmiana `schema.sql` sprawia, że
  następny `ingest` przebudowuje cały indeks (~40 min, limit startu 2 h); stary indeks działa do końca przebudowy.
- `przetargi-backup.timer` (03:15 czasu warszawskiego) uruchamia `deploy/backup.sh` (sekcja „Kopie zapasowe”).
- Ponowne uruchomienie stosu: `docker compose --profile auth stop && docker compose --profile auth up -d`. `docker compose restart` nie czeka,
  aż `db` będzie gotowa (pomija `depends_on`), więc `ingest` może wystartować przed bazą.
- Logi: `journalctl -u przetargi-compose.service -u przetargi-daily.service -u przetargi-backup.service`,
  `docker compose logs ingest`. Logi kontenerów są rotowane (`x-logging` w `compose.yaml`: 3 pliki po 10 MB na
  usługę). Logi nginx na hoście: `/etc/logrotate.d/nginx` musi mieć `rotate 14` przy `daily` (domyślnie w Ubuntu i
  Debianie): strona `/privacy` obiecuje 14 dni dla adresów IP w logach proxy.

### Alarmy (`przetargi-alert@.service`)

Usługi `przetargi-compose`, `przetargi-daily` i `przetargi-backup` mają `OnFailure=przetargi-alert@%n.service`: każdy
błąd zapisuje wpis o priorytecie `crit` (`journalctl -p crit -t przetargi-alert`) i komunikat na terminale
zalogowanych osób (`wall`). Kopia zapasowa, która przestała działać, wywołuje alarm co noc (sama usługa backupu) i co
rano (`backup.sh check` w `daily.sh`). Host odwiedzany rzadko: dopisz powiadomienie, które naprawdę dotrze
(`sudo systemctl edit przetargi-alert@.service`, w sekcji `[Service]` drugi `ExecStart=` z poleceniem wysyłającym
mail lub push, np. `curl` do usługi powiadomień; `%i` to nazwa usługi, która padła). Próba:
`sudo systemctl start przetargi-alert@test.service` i `journalctl -p crit -t przetargi-alert -n 1`.

## Role `auth` i `serve` na istniejącym wolumenie (`dbinit`)

Skrypty z `/docker-entrypoint-initdb.d` Postgres uruchamia tylko na pustym katalogu danych, a wolumeny dev i produkcji
już istnieją. Dlatego role `auth` (usługa kont) i `serve` (serwer aplikacji) oraz schemat `auth` tworzy jednorazowa
usługa `dbinit` (`psql -f deploy/init.sql`) przy **każdym** `docker compose up`: istniejącej roli nie tworzy drugi raz,
hasła ustawia na `AUTH_DB_PASSWORD` i `SERVE_DB_PASSWORD` z `.env` (zmiana hasła = zmiana w `.env` i
`docker compose --profile auth up -d`). `ingest` i `auth` startują dopiero po jej sukcesie, więc `app.sql` zawsze widzi role i nadaje
im dostęp: `auth` do `app.invite`, `serve` do odczytu indeksu i zapisu w `app` (nic w `auth` ani w `app.invite`;
każde zapytanie `serve` przerywane po 30 s). Serwer aplikacji łączy
się jako `serve` (DSN `x-serve-dsn` w `compose.yaml`), nigdy jako właściciel, który jest superużytkownikiem. Błąd
`dbinit` (też hasło-zaślepka) zatrzymuje `compose up` (i `przetargi-compose.service`): `docker compose logs dbinit`.
Na świeżym wolumenie rejestracja działa dopiero po pierwszym `ingest` (wcześniej nie ma `app.invite`).

## Usługa kont (`auth`, Better Auth)

W profilu `auth` (testy startują samo `db`): `docker compose --profile auth up -d` (buduje `auth/`, czeka na `dbinit`),
na produkcji robi to `przetargi-compose.service`. Port `PRZETARGI_AUTH_PORT` (na `PRZETARGI_BIND_ADDR`, domyślnie 127.0.0.1) to strona publiczna: logowanie, rejestracja z kodem, OAuth dla klientów MCP.
Wewnętrzne wejście aplikacji (port 3001 kontenera: JWKS, sesja panelu, usuwanie kont) nie jest wystawione na hoście,
osiąga je tylko sieć compose, i każde żądanie musi nieść `AUTH_INTERNAL_TOKEN` (inaczej 401). **Nigdy** nie kieruj na
nie proxy i nie podłączaj kontenera proxy do sieci compose (ADR 0001, ryzyko 23). Klienci MCP: tylko dokumenty CIMD z
hostów `ALLOWED_CLIENT_HOSTS` (`claude.ai`); aplikacja przyjmuje też nagłówek `Origin: https://<host>` z tej listy.

### Proxy (istniejące nginx z certbotem na hoście)

Stos nie ma własnego proxy ani TLS: host ma już nginx z certbotem dla innych stron. Blok serwera dla przetargów to
`deploy/nginx-site.conf.example` (`<host>`, `<upstream>` i porty z `.env` wpisane na stałe, nie ze zmiennej):
`/mcp` i `/.well-known/oauth-protected-resource*` idą do `app`; `/api/auth/`, `/.well-known/oauth-authorization-server*`,
`/.well-known/openid-configuration*`, `/sign-in`, `/sign-up` i `/consent` do `auth` (treść żądania do 16 KB); wszystko
inne (`/`, `/privacy`, `/panel`) do `app`. Wewnętrznego wejścia `auth` (port 3001 kontenera) plik nie zna i znać nie
może.

Limit prób logowania (3 na 10 s) liczy się per adres klienta z nagłówka `X-Real-IP`, który proxy musi **nadpisać**
(ADR 0001, ryzyko 29). Bez niego wszyscy dzielą jeden licznik i jeden atakujący blokuje logowanie wszystkim; gdyby
proxy przepuszczało nagłówek od klienta, atakujący wybierałby sobie licznik. Dlatego plik ustawia na poziomie
serwera (dziedziczą to wszystkie `location`, żadna nie ma własnych `proxy_set_header`):

```nginx
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;          # nadpisuje wartość od klienta: klucz limitu
proxy_set_header X-Forwarded-For $remote_addr;    # nadpisuje, nie dopisuje ($proxy_add_x_forwarded_for)
proxy_set_header X-Forwarded-Proto $scheme;
```

Gdy przed nginx stoi jeszcze jedno proxy lub CDN, `$remote_addr` to jego adres: wtedy `set_real_ip_from <jego
zakres>; real_ip_header X-Forwarded-For;` w nginx, nigdy przepuszczanie nagłówka klienta.

**Jak proxy dosięga portów stosu.** `auth` i `app` publikują porty `PRZETARGI_AUTH_PORT` i `PRZETARGI_APP_PORT` na
adresie `PRZETARGI_BIND_ADDR` (domyślnie 127.0.0.1). Proxy **nigdy** nie dołącza do sieci compose (`przetargi_default`):
tam osiągnęłoby wewnętrzne wejście `auth` (ADR 0001, ryzyko 23).

- nginx zainstalowany na hoście: `<upstream>` = `127.0.0.1`, `PRZETARGI_BIND_ADDR` nieustawione.
- nginx w kontenerze: 127.0.0.1 hosta nie jest widoczne z kontenera (port opublikowany na 127.0.0.1 przyjmuje tylko
  połączenia na 127.0.0.1). Dwie drogi:
  1. port na adresie bramy mostu dockera (`ip -4 addr show docker0`, zwykle 172.17.0.1): w `.env`
     `PRZETARGI_BIND_ADDR=172.17.0.1`, w kontenerze proxy `extra_hosts: ["host.docker.internal:host-gateway"]`, a w
     pliku `<upstream>` = `host.docker.internal` (albo wprost 172.17.0.1). Adres mostu nie jest osiągalny z internetu;
     zapora hosta nie musi go otwierać na zewnątrz. Nie ustawiaj `0.0.0.0`: porty byłyby publiczne z pominięciem proxy.
  2. kontener proxy w `network_mode: host`: wtedy `<upstream>` = `127.0.0.1` jak dla nginx na hoście.

  Żadnej z dróg nie sprawdzono jeszcze na hoście (tylko trasy i nagłówki pliku, w kontenerze nginx): przy pierwszym
  deployu `curl -s http://<upstream>:<PRZETARGI_AUTH_PORT>/api/auth/ok` z kontenera proxy musi zwrócić `{"ok":true}`.

Po zmianie: `nginx -t` i przeładowanie proxy. Sprawdzenie z zewnątrz: `https://<host>/.well-known/oauth-authorization-server`
(JSON usługi kont) i `https://<host>/.well-known/oauth-protected-resource/mcp` (JSON aplikacji).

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

## Kopie zapasowe (`deploy/backup.sh`, `przetargi-backup.timer`)

Co noc (03:15) `backup.sh` robi `pg_dump -Fc` schematów `app` (zaproszenia, profile, oceny, wyniki) i `auth` (konta,
sesje, zgody, klucz podpisu) w kontenerze `db`, szyfruje go na hoście `age` do klucza publicznego
`PRZETARGI_BACKUP_RECIPIENT` i wysyła do `PRZETARGI_S3_BACKUP` jako nową wersję **jednego** obiektu
`przetargi.dump.age` (kubełek z wersjonowaniem; starsze kopie to starsze wersje). Indeksu (`bzp`) nie
kopiuje: odbudowuje się z surowego magazynu w S3. Na hoście ani w S3 nie ma niczego, co kopię odszyfruje.

Dlaczego `age`, a nie `openssl enc`: `openssl enc` nie obsługuje szyfrów AEAD (GCM), więc zostaje CBC bez
uwierzytelnienia (zmieniony plik odszyfrowuje się bez błędu), a klucz symetryczny musiałby leżeć na hoście w `.env`.
`age` uwierzytelnia każdy fragment i szyfruje do klucza publicznego; tożsamość (klucz prywatny) jest potrzebna tylko
przy odtwarzaniu.

Raz, na własnym komputerze (nie na hoście):

```sh
age-keygen -pq=false -o przetargi-backup.key    # wypisuje klucz publiczny age1…
```

`-pq=false` (klucz X25519) dla `age` z Debiana/Ubuntu na hoście, który nie zna kluczy postkwantowych (age 1.3+ tworzy je
domyślnie); age 1.4 ostrzega przy nim „could be decrypted by a future quantum computer”. Klucz publiczny do `.env` jako
`PRZETARGI_BACKUP_RECIPIENT`, plik `przetargi-backup.key` do menedżera haseł, obok kopii `.env`. Bez niego kopii nie
da się odtworzyć.

**Retencja: wersjonowanie i reguła cyklu życia, 30 dni dla starszych wersji** (ADR 0001 § 9: dane usuniętego konta
znikają z kopii najpóźniej po 31 dniach). Wersja bieżąca nigdy nie wygasa; wersja zastąpiona przez nowszą kopię
wygasa 30 dni później. Dlaczego nie klucze z datą i `Expiration`: gdyby kopie przestały powstawać (wygasłe
poświadczenia, brak `age`, `db` nie działa o 03:15), 31. dnia reguła usunęłaby ostatnią dobrą kopię. Tu ostatnia kopia
zostaje, a `backup.sh check` (codziennie w `daily.sh`) i alarm mówią, że nowych nie ma. Koszt: gdy kopie stoją, dane
konta usuniętego po ostatniej kopii zostają w niej dłużej niż 31 dni; przywrócić się nie dadzą (nagrobki, niżej).

Raz: wersjonowanie (`aws s3api get-bucket-versioning --bucket <bucket>` ma pokazać `Enabled`, inaczej
`aws s3api put-bucket-versioning --bucket <bucket> --versioning-configuration Status=Enabled`) i reguła. Wersjonowanie
obejmuje cały kubełek: jeśli trzyma też surowy magazyn, reguła z pustym prefiksem i tym samym
`NoncurrentVersionExpiration` obejmuje oba. `put-bucket-lifecycle-configuration` **zastępuje** wszystkie reguły
kubełka, więc najpierw `aws s3api get-bucket-lifecycle-configuration --bucket <bucket>` i dopisz regułę do
istniejących. `Prefix` = ścieżka z `PRZETARGI_S3_BACKUP` po nazwie kubełka, ze `/` na końcu (inny prefiks bez reguły
= kopie bez retencji i złamana obietnica z `/privacy`):

```json
{"Rules": [{"ID": "przetargi-backup", "Status": "Enabled", "Filter": {"Prefix": "backup/"},
            "NoncurrentVersionExpiration": {"NoncurrentDays": 30},
            "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 1}}]}
```

```sh
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

`AbortIncompleteMultipartUpload`: kopia > 8 MB idzie w częściach; przerwane wysyłanie zostawiłoby płatne części na
zawsze. Bez `Expiration`: ta reguła nigdy nie usuwa wersji bieżącej ani nagrobków.

Sprawdzenie po pierwszej nocy: `systemctl status przetargi-backup.service`, `deploy/backup.sh check`. Wszystkie
wersje: `aws s3api list-object-versions --bucket <bucket> --prefix backup/przetargi.dump.age --query
'Versions[].[VersionId,LastModified]' --output text`. Ręcznie: `sudo systemctl start przetargi-backup.service`.

### Usuwanie kont (`deploy/delete-user.sh`)

Konto usuwa się **tylko** przez `deploy/delete-user.sh <id użytkownika>` (`auth."user".id`, `sub` w tokenie), nigdy
wprost `przetargi delete-user`. Skrypt najpierw zapisuje nagrobek: pusty obiekt
`<PRZETARGI_S3_BACKUP>/deleted/<id>`, poza każdą kopią, potem uruchamia
`docker compose run --rm -T job przetargi delete-user <id>` (konto w usłudze kont, potem każdy wiersz w `app`).
`restore.sh` po odtworzeniu usuwa jeszcze raz każde konto z nagrobkiem, więc kopia sprzed usunięcia nie przywraca
konta. Ponowne uruchomienie jest bezpieczne (konta już nie ma, 0 wierszy). Nagrobki nie wygasają (sam losowy
identyfikator, bez e-maila).

### Odtworzenie (`deploy/restore.sh`)

```sh
deploy/restore.sh s3://<bucket>/backup/przetargi.dump.age ~/przetargi-backup.key               # najnowsza
deploy/restore.sh s3://<bucket>/backup/przetargi.dump.age ~/przetargi-backup.key <VersionId>   # starsza wersja
```

Pobiera i odszyfrowuje kopię (zły klucz albo uszkodzony plik kończy skrypt, zanim cokolwiek zostanie usunięte),
zatrzymuje stos, w jednej transakcji zastępuje schematy `app` i `auth` zawartością kopii (`pg_restore -n app -n auth`:
nic innego, nawet gdy archiwum ma więcej; wszystko zapisane od kopii przepada), uruchamia usługę kont i usuwa każde
konto z nagrobkiem (`przetargi delete-user` w kontenerze `job`, wprost, nie przez `deploy/delete-user.sh`: nagrobek już
jest w S3), potem `docker compose --profile auth up -d`. Gdy `pg_restore` się nie
uda, schematy zostają, jakie były, a skrypt sam uruchamia stos z powrotem. Gdy nie uda się usuwanie kont z nagrobkami,
skrypt zatrzymuje stos (w bazie są wtedy usunięte konta) i każe po naprawie uruchomić `deploy/restore.sh --replay`.
Między startem usługi kont a końcem usuwania (sekundy) usunięte konto mogłoby się zalogować; jego sesje usuwa
usuwanie, wydany w tym czasie token dostępu działa do 15 minut (ADR 0001 ryzyko 37). Odszyfrowany zrzut (skróty haseł,
zaszyfrowany klucz podpisu) leży w katalogu `mktemp -d` (0700) do końca skryptu. Indeks zostaje. Na nowym hoście: najpierw `.env` z kopii
(ten sam `BETTER_AUTH_SECRET`, inaczej zapisany klucz podpisu się nie odszyfruje), `deploy/sync_raw.sh down`,
`docker compose --profile auth up -d` (pierwszy ingest ~40 min), potem `restore.sh`. Na czas odtwarzania zatrzymaj
timery: `sudo systemctl stop przetargi-daily.timer przetargi-backup.timer` (i `start` po). Plik tożsamości przenieś
na host tylko na czas odtwarzania.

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
