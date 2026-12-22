# Stos compose (hostowany indeks, ADR 0001)

Jeden `compose.yaml` to i produkcja na VPS, i stos deweloperski: `docker compose up -d` startuje `db`, jednorazowy
`dbinit` (role i schemat `auth`), jednorazowy `migrate` (schematy `app` i `doc`, bez czytania stron) i jednorazowy
`ingest`; `--profile auth` dokłada usługę kont (`auth`) i serwer
aplikacji (`app`, commit 10). `docker compose run --rm job przetargi …` wykonuje kroki dzienne. Przed stosem stoi
istniejące na hoście proxy nginx z certbotem (nie ma go w compose): `deploy/nginx-site.conf.example`.

## Wymagania na hoście (raz)

1. Linux z systemd, Docker Engine z wtyczką `docker compose`.
2. `flock` (util-linux: blokada `fetch.lock` w `sync_raw.sh`), `jq` (`apt install jq`: poczta w `mail-outbox.sh`)
   i AWS CLI (`aws`). Synchronizacja z S3 i wysyłka przez SES działają na hoście, nie w kontenerze; Pythona ani Node
   host nie potrzebuje.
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
   Te same dwie wartości wypełniają `/terms` (usługodawca i kontakt). Nowa wersja regulaminu albo strony
   `/privacy`: nowa data w `auth/src/products.json` (osobno dla każdego serwisu; `/privacy` jest wspólna, więc jej datę zmień w obu; strony ją pokazują, a rejestracja zapisuje zaakceptowane wersje w
   `app.terms_acceptance`), przebudowa obrazów `app` i `auth` i zawiadomienie użytkowników co najmniej 14 dni
   wcześniej (§ 10 regulaminu).
   Zaproszenia e-mailem: `PRZETARGI_MAIL_FROM` (sekcja „Zaproszenia”).
   **Kopię `.env` trzymaj poza hostem** (menedżer haseł): odtworzenie kont z kopii zapasowej wymaga tego samego
   `BETTER_AUTH_SECRET` (szyfruje klucz podpisu tokenów w `auth.jwks`, ADR 0001 ryzyko 33).
5. `age` (`apt install age`): szyfruje kopie zapasowe na hoście.
6. `mkdir -p data/raw data/docs` jako użytkownik `przetargi`, przed pierwszym `docker compose run`: katalog, który
   Docker tworzy dla montowania, należy do roota, a kontenery piszą jako `PRZETARGI_UID` (EACCES).

## Pierwszy deploy: sprawdź przed `enable`

Jako użytkownik `przetargi`, w `/opt/przetargi` (ADR 0001, ryzyko 17):

```sh
aws sts get-caller-identity                     # poświadczenia S3 są na hoście, dla tego użytkownika
aws s3 ls "$(sed -n 's/^PRZETARGI_S3=//p' .env)/" | head    # kubełek z .env jest widoczny
deploy/sync_raw.sh down                         # surowy magazyn przed pierwszym `up` (inaczej ingest od zera)
docker compose --profile auth --profile job build   # każdy obraz: app, auth i convert
docker compose run --rm --no-deps job node -e 'console.log(Temporal.Now.zonedDateTimeISO("Europe/Warsaw").toString())'
ls -ln data/raw                                 # właściciel: uid/gid z .env
```

Przed każdym deployem nowego kodu na wolumenie z kontami (pierwszy deploy wersji TypeScript i każda aktualizacja):

```sh
docker compose run --rm job przetargi migrate         # schemat app/doc nowego kodu, zanim wstanie nowy obraz auth
docker compose run --rm job przetargi check-phrases   # frazy wykluczeń zapisane przed RE2, których RE2 nie skompiluje
```

Zanim wstanie nowy obraz `auth`, sprawdź działający blok nginx: musi mieć każdą ścieżkę usługi kont z `deploy/nginx-site.conf.example`. Bez `/join`
konto bez dostępu do tego serwisu trafia z panelu na „Not found” zamiast na stronę, na której wpisze kod, a bez `/merge` link „Mam drugie konto:
połącz” w panelu prowadzi donikąd:

```sh
sudo nginx -T 2>/dev/null | grep -c 'location = /join'    # 1 dla samych przetargów, 2 z serwisem dotacji; 0: dopisz blok, `nginx -t`, przeładuj
sudo nginx -T 2>/dev/null | grep -c 'location = /merge'   # tak samo
```

Deploy, który wprowadza dostęp per serwis i scalanie kont (ADR 0008, pierwszy po `main` z `app.access`), dokładnie w tej kolejności.
Nowe `app.sql` usuwa funkcje rejestracji, których woła stary obraz `auth`, więc żadna usługa kont nie działa, gdy biegnie `migrate`:

```sh
sudo systemctl start przetargi-backup.service       # 1. kopia starym kodem, przed `git pull` (nowy backup.sh woła `przetargi merges`, którego stary obraz nie ma)
git pull
docker compose --profile auth --profile job build   # 2. obrazy app, auth i convert
docker compose --profile auth --profile grants stop auth auth-grants   # 3. obie usługi kont (auth-grants tylko, gdy już jest); rejestracja i logowanie stoją do kroku 6
docker compose run --rm job przetargi migrate       # 4. app.access, app.join, scalanie; usuwa funkcje starego obrazu
docker compose run --rm job przetargi check-phrases
sudo nginx -T 2>/dev/null | grep -c 'location = /join'    # 5. blok nginx z /join i /merge (niżej)
docker compose --profile auth up -d                 # 6. nowe auth i app (z nim jednorazowy ingest)
docker compose exec -T db psql -U przetargi -d przetargi -c 'SELECT u.id FROM auth."user" u WHERE NOT EXISTS (SELECT 1 FROM app.access a WHERE a.user_id = u.id)'   # 7. pusto
```

Krok 7 ma zwrócić pusty wynik: każde konto sprzed zmiany dostaje przetargi (a dotacje, gdy ma ich dane). Konto, które
mimo to jest na liście (narzędzia i panel mu odmawiają), dostaje dostęp przy następnym zastosowaniu `app.sql`:

```sh
docker compose exec -T db psql -U przetargi -d przetargi -c 'COMMENT ON SCHEMA app IS NULL'   # migrate zastosuje schemat jeszcze raz
docker compose run --rm job przetargi migrate
```

Potem, gdy przetargi są sprawdzone, serwis dotacji (sekcja „Serwis dotacji”). Każdy następny deploy idzie zwykłą „Aktualizacją kodu”.

`check-phrases` wypisuje `<user_id>  <etykieta>  <powód>` dla każdej takiej frazy i kończy się kodem 1. Działanie i
raporty jej nie potrzebują (przesiewanie ją pomija i zapisuje jedną linię `exclude phrase compile … failed` na stderr),
ale osoba traci to wykluczenie, dopóki go nie poprawi: poproś ją o nowe brzmienie (agent zapisuje je przez
`update_profile`).

`sync_raw.sh` czyta `PRZETARGI_S3` ze środowiska: `export PRZETARGI_S3=…` przed `down` (`daily.sh` czyta je sam).

## Instalacja unitów

```sh
sudo cp deploy/przetargi-compose.service deploy/przetargi-daily.service deploy/przetargi-daily.timer \
  deploy/przetargi-backup.service deploy/przetargi-backup.timer deploy/przetargi-alert@.service \
  deploy/przetargi-docs-requests.service deploy/przetargi-docs-requests.timer \
  deploy/przetargi-mail.service deploy/przetargi-mail.timer \
  deploy/przetargi-bk.service deploy/przetargi-bk.timer \
  deploy/przetargi-grants.service deploy/przetargi-grants.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now przetargi-compose.service przetargi-daily.timer przetargi-backup.timer \
  przetargi-docs-requests.timer przetargi-mail.timer przetargi-bk.timer przetargi-grants.timer
```

- `przetargi-compose.service`: przy starcie hosta `docker compose --profile auth up -d` (cały stos); błąd, gdy
  `ingest` nie zwrócił 0 (`systemctl status`). Pierwszy ingest pustego wolumenu trwa ~40 min (limit startu 2 h), każdy restart ~3 min.
- `przetargi-daily.timer` (06:30 czasu warszawskiego) uruchamia `deploy/daily.sh`: `fetch` → `sync_raw.sh up` →
  `ingest` → `reports` (raporty niszy wszystkich osób) → `backup.sh check` (najnowsza kopia zapasowa młodsza niż
  26 h, inaczej usługa kończy się błędem) → `docs-fetch` → `docs-convert` → `docs-extract` (sekcja „Dokumenty
  postępowań”). Błąd `reports` albo kroku dokumentów też kończy usługę błędem, po wykonaniu pozostałych kroków.
- `przetargi-docs-requests.timer` (co 5 min) uruchamia `deploy/docs-requests.sh`: przetargi, o które poprosił agent
  osoby (`fetch_documents`, ADR 0002 D11) → `docs-fetch --requested` → `docs-convert` → `docs-extract`. Gdy kroki
  dokumentów nocnego przebiegu trzymają `data/docs/.lock`, tura jest pomijana.
- Profile stosu: `P=$(. deploy/env.sh; stack_profiles)` daje `--profile auth`, a gdy `.env` ma `GRANTS_BASE_URL` (serwis dotacji),
  `--profile auth --profile grants`. Każde `up`, `stop` i `build` niżej idzie z `$P`: inaczej para dotacji zostaje na starym obrazie
  po migracji schematu albo przy starych kluczach.
- Aktualizacja kodu: `git pull && P=$(. deploy/env.sh; stack_profiles) && docker compose $P --profile job build && docker compose $P up -d`
  (`--profile job` buduje też obraz `convert`, który ma `pull_policy: never`: bez niego nocna konwersja biegnie na starym kodzie).
  Kolejność w `up` pilnuje schematu: `dbinit` → `migrate` (funkcje `app.sql`, których woła usługa kont) → `auth` i
  `ingest`; nowy obraz `auth` nie wstaje przed schematem nowego kodu. `migrate` czeka na blokadę zapisu indeksu, więc
  w trakcie nocnego `ingest` (do ~40 min przy przebudowie) `up` czeka razem z nim; wynik: `docker compose logs migrate`.
  Ręcznie, bez `up`: `docker compose run --rm job przetargi migrate` przed startem nowego obrazu `auth`. Deploy, którego `app.sql`
  usuwa funkcję wołaną przez działającą usługę kont, najpierw zatrzymuje `auth` i `auth-grants` (jak przy ADR 0008, wyżej). Zmiana `schema.sql` sprawia, że
  następny `ingest` przebudowuje cały indeks (~40 min, limit startu 2 h); stary indeks działa do końca przebudowy.
- `przetargi-bk.timer` (06:10, 10:10, 14:10, 18:10 i 22:10 czasu warszawskiego, każde uruchomienie przesunięte o
  losowe do 20 min) uruchamia `przetargi bk-fetch` w kontenerze `job` (ADR 0005): otwarte ogłoszenia Bazy
  Konkurencyjności, potem szczegóły nowych i zmienionych (najwyżej 400 na przebieg, co 2 s; pierwsze uzupełnienie
  ~1 000 ogłoszeń zajmuje trzy przebiegi), na końcu oznaczenie duplikatów otwartych ogłoszeń BZP. Ogłoszenie, którego
  odpowiedź API nie ma oczekiwanego kształtu, kończy usługę błędem (alarm) po zapisaniu pozostałych. Schemat `bk`
  nie trafia do kopii zapasowej: następny przebieg pobiera otwarte ogłoszenia od nowa. Ręcznie:
  `docker compose run --rm job przetargi bk-fetch [--max-details N]`; log: `journalctl -u przetargi-bk.service`.
- `przetargi-grants.timer` (04:10 czasu warszawskiego, przesunięcie do 20 min) uruchamia `deploy/grants.sh` (ADR 0007): nabory
  z Portalu Funduszy Europejskich, NCBR, portalu UE i BGK (`grants-fetch`, ok. 110 zapytań listy i strony nowych albo zmienionych naborów, co 2 s), potem
  dokumenty naborów dla firm: `grants-docs` → `convert` → `grants-docs` (tekst trafia do Postgresa, pliki są kasowane). Źródło, które
  nie odpowiada, oddało niepełną listę albo zmieniło szablon, kończy usługę błędem (alarm); zapisane nabory zostają.
  Źródło, które odrzuca adres serwera (BGK z AWS), wyłącza `GRANTS_SOURCES_OFF=bgk` w `.env` (potem `docker compose --profile auth --profile grants up -d --no-deps app app-grants`; bez serwisu dotacji `docker compose --profile auth up -d --no-deps app`);
  próba ręczna mimo wyłączenia: `docker compose run --rm job przetargi grants-fetch --source bgk`.
  Podgląd: `docker compose run --rm job przetargi grants --company yes`. Schemat `grants` nie trafia do kopii zapasowej.
  Serwer MCP i strony dotacji to osobna para kontenerów (sekcja „Serwis dotacji”).
- `przetargi-backup.timer` (03:15 czasu warszawskiego) uruchamia `deploy/backup.sh` (sekcja „Kopie zapasowe”).
- `przetargi-mail.timer` (co minutę) uruchamia `deploy/mail-outbox.sh`: e-maile z `app.mail_outbox` (reset hasła,
  sekcja „Reset hasła”).
- Ponowne uruchomienie stosu: `P=$(. deploy/env.sh; stack_profiles); docker compose $P stop && docker compose $P up -d`. `docker compose restart` nie czeka,
  aż `db` będzie gotowa (pomija `depends_on`), więc `ingest` może wystartować przed bazą.
- Logi: `journalctl -u przetargi-compose.service -u przetargi-daily.service -u przetargi-backup.service`,
  `docker compose logs ingest`. Logi kontenerów są rotowane (`x-logging` w `compose.yaml`: 3 pliki po 10 MB na
  usługę). Logi nginx na hoście: `/etc/logrotate.d/nginx` musi mieć `rotate 14` przy `daily` (domyślnie w Ubuntu i
  Debianie): strona `/privacy` obiecuje 14 dni dla adresów IP w logach proxy.

### Alarmy (`przetargi-alert@.service`)

Usługi `przetargi-compose`, `przetargi-daily`, `przetargi-bk` i `przetargi-backup` mają `OnFailure=przetargi-alert@%n.service`: każdy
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
`docker compose --profile auth up -d`). `migrate` (a po nim `ingest` i `auth`) startuje dopiero po jej sukcesie, więc `app.sql` zawsze widzi role i nadaje
im dostęp: `auth` do `app.invite`, `serve` do odczytu indeksu i zapisu w `app` (nic w `auth` ani w `app.invite`;
każde zapytanie `serve` przerywane po 30 s). Serwer aplikacji łączy
się jako `serve` (DSN `x-serve-dsn` w `compose.yaml`), nigdy jako właściciel, który jest superużytkownikiem. Błąd
`dbinit` (też hasło-zaślepka) zatrzymuje `compose up` (i `przetargi-compose.service`): `docker compose logs dbinit`.
Na świeżym wolumenie `migrate` zakłada cały schemat (z pustym indeksem), więc rejestracja działa od razu; narzędzia
mają dane dopiero po pierwszym `ingest`. `app` startuje obok `ingest`, nie czeka na jego koniec: po restarcie hosta serwis działa od razu, a
odświeżenie `result_lot` idzie w tle.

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
`/.well-known/openid-configuration*`, `/sign-in`, `/sign-up`, `/join`, `/merge`, `/consent`, `/forgot-password` i `/reset-password` do `auth` (treść żądania do 16 KB); wszystko
inne (`/`, `/privacy`, `/terms`, `/panel`) do `app`. Wewnętrznego wejścia `auth` (port 3001 kontenera) plik nie zna i znać nie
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

Testy usługi (`tests/auth/`, `npm run test:auth`) na osobnym projekcie compose, żeby nie dotykać wolumenu
`przetargi_pgdata`: obie usługi kont (`auth` i `auth-grants`) na jednej bazie. `compose.test.yaml` wystawia ich wewnętrzne wejścia na
`PRZETARGI_AUTH_INTERNAL_PORT` i `PRZETARGI_GRANTS_AUTH_INTERNAL_PORT`, tylko na potrzeby testów. Drugi kontener `auth` z zaślepkami kluczy Google sprawdza logowanie przez Google do przekierowania na
Google (sam Google nie jest wołany). Bez działającej usługi pod `PRZETARGI_TEST_AUTH_URL` testy są pomijane (`npm
test` ich nie wymaga); przed pushem zmieniającym `auth/`, role w `deploy/init.sql`, uprawnienia w `app.sql` albo
konfigurację proxy uruchom je na stosie:

```sh
export COMPOSE_PROJECT_NAME=przetargi-authtest PRZETARGI_DB_PORT=55433 PRZETARGI_AUTH_PORT=53001 \
  PRZETARGI_AUTH_INTERNAL_PORT=53002 BASE_URL=http://localhost:53001 MCP_RESOURCE_URL=http://localhost:53001/mcp \
  GRANTS_BASE_URL=http://localhost:53003 PRZETARGI_GRANTS_AUTH_PORT=53003 PRZETARGI_GRANTS_AUTH_INTERNAL_PORT=53005
docker compose -f compose.yaml -f compose.test.yaml --profile auth --profile grants up -d --build --wait auth-grants   # z nim auth, db, dbinit i migrate
docker compose -f compose.yaml -f compose.test.yaml --profile auth run -d --name przetargi-authtest-google \
  -p 127.0.0.1:53004:3000 -e GOOGLE_CLIENT_ID=placeholder.apps.googleusercontent.com \
  -e GOOGLE_CLIENT_SECRET=placeholder-secret auth
PRZETARGI_TEST_DSN=postgresql://przetargi:<hasło>@127.0.0.1:55433/postgres PRZETARGI_TEST_AUTH_URL=$BASE_URL \
  AUTH_INTERNAL_URL=http://127.0.0.1:53002 PRZETARGI_TEST_AUTH_GOOGLE_URL=http://127.0.0.1:53004 \
  PRZETARGI_TEST_AUTH_GRANTS_URL=$GRANTS_BASE_URL AUTH_GRANTS_INTERNAL_URL=http://127.0.0.1:53005 \
  npm run test:auth   # reszta ustawień z .env; schemat stosują same testy
docker rm -f przetargi-authtest-google
docker compose -f compose.yaml -f compose.test.yaml --profile auth --profile grants down -v
```

Wynik musi mieć `ℹ skipped 0`: pominięty test znaczy, że usługa albo kontener Google nie odpowiadały, albo brakuje adresów drugiej usługi.

### Logowanie przez Google (opcjonalne)

Bez kluczy przycisku „Kontynuuj z Google” nie ma, a `/api/auth/sign-in/social` odmawia. Google loguje do
konta już z nim połączonego: sam adres e-mail go nie łączy (adresy kont z hasłem nie są weryfikowane, więc takie
łączenie oddałoby konto właścicielowi adresu); zalogowana osoba łączy konto z Google w panelu. Nowe konto przez
Google powstaje tylko ze strony rejestracji, z kodem zaproszenia. Klucze (raz):

1. Google Cloud Console (`console.cloud.google.com`), projekt (nowy albo istniejący) → „APIs & Services”.
2. „OAuth consent screen” (Google Auth Platform → Branding): typ użytkownika **External**, nazwa aplikacji
   `przetargi`, e-mail wsparcia, domena `<host>` w „Authorized domains”, linki do strony głównej i
   `https://<host>/privacy`. Zakresy (Data Access): tylko `openid`, `email`, `profile` (nie wymagają weryfikacji
   Google). Audience: **In production** (w trybie „Testing” zalogują się tylko dopisani testerzy, a zgoda wygasa po
   7 dniach).
3. „Credentials” (Clients) → „Create credentials” → „OAuth client ID”, typ **Web application**, nazwa np.
   `przetargi`. „Authorized JavaScript origins”: `<BASE_URL>` (np. `https://<host>`). „Authorized redirect URIs”:
   dokładnie `<BASE_URL>/api/auth/callback/google`.
4. Client ID i Client secret do `.env` na hoście: `GOOGLE_CLIENT_ID=…` i `GOOGLE_CLIENT_SECRET=…` (oba albo żaden:
   jeden bez drugiego zatrzymuje usługę `auth`). Potem `docker compose --profile auth up -d auth`, a z serwisem dotacji
   `docker compose --profile auth --profile grants up -d auth auth-grants` (oba czytają te klucze).
5. Sprawdzenie: `https://<host>/sign-in` pokazuje „Kontynuuj z Google”; kliknięcie prowadzi na ekran zgody Google
   z nazwą `przetargi`, a po nim, dla adresu bez konta, z powrotem na `/sign-in` z komunikatem „nie ma konta z tym
   adresem Google”.

## Serwis dotacji (`auth-grants`, `app-grants`, ADR 0008)

Te same dwa obrazy z `PRODUCT=grants`, pod własnym adresem, na tej samej bazie i z tym samym `BETTER_AUTH_SECRET`: konta są
wspólne. Ciasteczka i tokeny są osobne: na każdym adresie osoba loguje się z osobna, a token otwiera tylko serwis, który go wydał. Sesje leżą
w jednej tabeli: nowe hasło wylogowuje z obu serwisów, „Wyloguj” tylko z tego, w którym ktoś kliknął. Dostęp do serwisu daje kod zaproszenia do niego; osoba, która ma już
konto, wpisuje kod na `/join`. Bez `GRANTS_BASE_URL` w `.env` nic się nie zmienia: stos przetargów działa sam.

**Blokada:** kontener bez wersji regulaminu swojego serwisu (`terms` w `auth/src/products.json`) odmawia startu, także na localhost; serwis
dotacji na publicznym adresie potrzebuje też sekcji `id="dotacje"` w `/privacy`. Regulamin dotacji zatwierdził właściciel 2026-12-21
(`src/web/grants/regulamin.html`, wersja 2026-12-21; `/privacy` jedna dla obu serwisów, wersja 2026-12-21).

Uruchomienie, gdy przetargi działają na tym samym kodzie i są sprawdzone, a ich działający blok nginx ma `location = /join` („Pierwszy deploy”):

1. Kopia zapasowa (`sudo systemctl start przetargi-backup.service`), wolna pamięć (`free -m`; para bierze ok. 150 MB).
2. DNS `<grants-host>` i certyfikat (certbot). Google: do istniejącego klienta OAuth dopisz origin `https://<grants-host>` i
   redirect URI `https://<grants-host>/api/auth/callback/google`.
3. `.env`: `GRANTS_BASE_URL=https://<grants-host>` (bez ukośnika na końcu; adres MCP to `<GRANTS_BASE_URL>/mcp`), a gdy porty 3003 i 8001 są
   zajęte, `PRZETARGI_GRANTS_AUTH_PORT` i `PRZETARGI_GRANTS_APP_PORT`.
4. `docker compose --profile auth --profile grants up -d --wait auth-grants app-grants`, potem
   `docker compose --profile auth --profile grants up -d --no-deps app` (panel przetargów dostaje link do panelu dotacji, `OTHER_BASE_URL`).
   `auth-grants` startuje dopiero, gdy `auth` jest zdrowe: obie usługi stosują przy starcie migracje schematu `auth`. Od tej pory każde `up`, `stop` i `build` z tego pliku ma oba
   profile (`--profile auth --profile grants`); `restore.sh` rozpoznaje parę po `GRANTS_BASE_URL`.
5. Start hosta, `sudo systemctl edit przetargi-compose.service`:

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/docker compose --profile auth --profile grants up -d
   ExecStop=
   ExecStop=/usr/bin/docker compose --profile auth --profile grants stop
   ```

6. Druga połowa `deploy/nginx-site.conf.example` (`<grants-host>` i porty pary; strefy `limit_req_zone` są już w pierwszej i nie mogą się powtórzyć), `nginx -t`,
   przeładowanie. Sprawdzenie z zewnątrz: `https://<grants-host>/.well-known/oauth-protected-resource/mcp` podaje `<grants-host>` w `resource` i
   `authorization_servers`, a istniejący konektor przetargów dalej działa.

Zaproszenie do dotacji: `deploy/invite.sh --grants <email>` (sekcja „Zaproszenia”). Ręcznie, bez e-maila: `docker compose run --rm -T job przetargi
invite --product grants <email>` (kod wypisany raz; link to `https://<grants-host>/sign-up?code=<kod>`).

Dawny adres `<host>/mcp/grants` już nie działa. Dane zostały na koncie; jego właściciel dodaje w Claude konektor
`https://<grants-host>/mcp`. `GRANTS_MCP_RESOURCE_URL` w `.env` nic już nie robi: usuń go.

Wycofanie: usuń blok `<grants-host>` z nginx, `docker compose --profile auth --profile grants stop auth-grants app-grants`, usuń
`GRANTS_BASE_URL` i zmianę unitu. Przetargi działają cały czas. Starszych obrazów nie przywracaj, gdy istnieje konto tylko z dotacjami:
nie sprawdzają dostępu.

## Zaproszenia (`deploy/invite.sh`)

```sh
deploy/invite.sh --dry-run osoba@firma.pl   # podgląd: tekst e-maila z kodem-zaślepką; niczego nie wydaje ani nie wysyła
deploy/invite.sh osoba@firma.pl             # wydaje kod i wysyła zaproszenie: "sent to osoba@firma.pl, message id …"
deploy/invite.sh --grants osoba@firma.pl    # to samo dla serwisu dotacji (także z --dry-run)
```

`--grants` wydaje kod do dotacji, bierze treść z `src/web/grants/invite-mail.*` i linkuje do `GRANTS_BASE_URL` (musi być w `.env`). Adres nadawcy jest ten sam, z nazwą
`dotacje`. Gdy serwis nie ma wersji regulaminu, wysyłka jest odrzucana, a kod unieważniany; podgląd działa.

Skrypt wydaje jednorazowy kod (`przetargi invite` w kontenerze `job`; konto można nim założyć na dowolny adres, decyzja 2026-12-13), składa z nim e-mail
(`przetargi invite-mail`: tekst i HTML z `src/web/invite-mail.txt` i `.html`; główny przycisk „Załóż konto” otwiera
`<BASE_URL>/sign-up?code=<kod>` z wpisanym kodem, kod jest też wypisany na wypadek, gdyby link nie zadziałał; adresy z
`BASE_URL` (adresu konektora nie podaje: daje go przewodnik w panelu), stopka z `PRZETARGI_CONTACT`; e-mail nie mówi,
kto zaprasza (decyzja 2026-12-18); e-mail nie wymienia adresu odbiorcy, bo kod działa pod dowolnym). Link z
kodem trafia do dziennika dostępu nginx jak każdy adres; strony usługi kont wysyłają tylko origin jako Referer) i wysyła go na hoście przez Amazon SES (`aws sesv2 send-email`,
rola instancji; kontenery nie sięgają IMDS). Nadawca: `PRZETARGI_MAIL_FROM` (`przetargi <adres@domena>`, domena
zweryfikowana w SES), opcjonalnie `PRZETARGI_MAIL_REPLY_TO` i `AWS_REGION`. Kod nie trafia na terminal ani do
dziennika: między kontenerami idzie przez zmienną i stdin. Gdy wysyłka się nie uda, skrypt usuwa właśnie wydany kod
(`przetargi invite-revoke`) i kończy się błędem: nie zostaje ważny kod, którego nikt nie dostał; uruchom go ponownie.
Gdy błąd zgłosi samo AWS CLI po przyjęciu wiadomości przez SES (np. przekroczony czas), osoba może dostać e-mail z
kodem już nieważnym; następne uruchomienie wysyła nowy. Ręcznie, bez e-maila:
`docker compose run --rm -T job przetargi invite <email>` (kod wypisany raz).

Kod działa pod dowolnym adresem, więc zaproszenie, które trafiło nie tam, gdzie trzeba, unieważnia się po adresie, na
który je wysłano: `docker compose run --rm -T job przetargi invite-revoke <email>` usuwa niewykorzystane kody tego
adresu. Wykorzystany kod zostaje w `app.invite` z adresem konta; konto usuwa `deploy/delete-user.sh`. Przy
aktualizacji z wersji sprzed tej decyzji najpierw schemat (`app.sql` z uprawnieniem `auth` do `UPDATE (email)`:
stosuje go `migrate`, sam w `up` albo `docker compose run --rm job przetargi migrate`), potem nowy obraz `auth`: w odwrotnej kolejności
każda rejestracja kończy się błędem, a kod zostaje ważny.

## Reset hasła (`deploy/mail-outbox.sh`, `przetargi-mail.timer`)

„Nie pamiętasz hasła?” na `/sign-in` prowadzi do `/forgot-password`. Usługa `auth` dopisuje e-mail z linkiem
(`<BASE_URL>/reset-password?token=…`, ważny godzinę, jednorazowy) do `app.mail_outbox`; odpowiedź strony jest ta sama,
czy konto istnieje, czy nie. Co minutę `deploy/mail-outbox.sh` bierze zaległe e-maile (`przetargi mail-outbox` w
kontenerze `job`: wypisuje je i usuwa; umowę opisuje nagłówek skryptu) i wysyła każdy na hoście przez SES, jak
`invite.sh` (`PRZETARGI_MAIL_FROM`, `PRZETARGI_MAIL_REPLY_TO`, `AWS_REGION`). E-mail starszy niż godzina jest usuwany
bez wysyłki. Odmowa SES kończy usługę błędem (alarm); ten e-mail przepada, osoba prosi o nowy link. Ustawienie
nowego hasła wylogowuje wszystkie sesje konta.

## Dokumenty postępowań (ADR 0002)

Na końcu `deploy/daily.sh`: `docs-fetch` (kontener `job`: platformy zamawiających przez `platforms.Http`, tylko GET,
robots.txt i `Crawl-delay` szanowane, najwyżej 2 h na przebieg, reszta w następnym), `docs-convert` (kontener
`convert`: bez sieci, bez sekretów, tylko `data/docs`) i `docs-extract` (kontener `job`, gdy w `.env` jest
`ANTHROPIC_API_KEY`; budżet `PRZETARGI_EXTRACT_BUDGET_USD`, domyślnie 50 USD na miesiąc). Obraz `convert` buduje
`docker compose --profile auth --profile job build` (jak przy aktualizacji kodu). Ręcznie, dla wybranych
ogłoszeń: `docker compose run --rm job przetargi docs-fetch --bzp '2026/BZP 00574524'`, potem
`docker compose run --rm convert` i `docker compose run --rm job przetargi docs-extract --bzp '2026/BZP 00574524'`
(porównanie modeli: `--model <id>`, wiersze obok siebie w `doc.extraction`). Klucz API trafia do `.env` hosta, nigdy
do repozytorium ani do treści polecenia SSM. Stan i koszt:

```sh
docker compose exec -T db psql -U przetargi -d przetargi -c "SELECT platform, status, reason, count(*) FROM doc.tender GROUP BY 1, 2, 3 ORDER BY 1, 4 DESC"
docker compose exec -T db psql -U przetargi -d przetargi -c "SELECT model, status, count(*), sum(input_tokens), sum(output_tokens), sum(usd) FROM doc.extraction WHERE at >= date_trunc('month', now()) GROUP BY 1, 2"
```

## Kopie zapasowe (`deploy/backup.sh`, `przetargi-backup.timer`)

Co noc (03:15) `backup.sh` najpierw kopiuje scalenia kont (`deploy/tombstones.sh`: puste obiekty
`<PRZETARGI_S3_BACKUP>/merged/<czas>/<scalone konto>/<konto, do którego weszło>`, poza każdą kopią; błąd zapytania kończy
skrypt bez kopii, więc alarm i `backup.sh check` go widzą), potem robi `pg_dump -Fc` schematów `app` (zaproszenia, profile, oceny, wyniki, teczki firm, śledzone przetargi i pisma), `auth` (konta,
sesje, zgody, klucz podpisu) i `doc` (stan pobrania dokumentów i opłacone wyciągi) w kontenerze `db`, szyfruje go na hoście `age` do klucza publicznego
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
konta usuniętego po ostatniej kopii zostają w niej dłużej niż 31 dni; przywrócić się nie dadzą (nagrobki, niżej). Tak
samo teczka i śledzone przetargi, które użytkownik usunął sam; te przywrócić się dadzą (odtworzenie, niżej).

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

### Wywołania narzędzi (`przetargi usage`)

Każde wywołanie narzędzia (MCP i panel) zostawia wiersz w `app.tool_call` (narzędzie, agent, czas, długość odpowiedzi,
wynik, odmowa, argumenty bez tekstów osoby); `reports` w zadaniu dziennym usuwa wiersze starsze niż 90 dni, konto
usuwa swoje. Podsumowanie z ostatnich dni: `docker compose run --rm -T job przetargi usage --days 7`.

Zapis przebiegu jest domyślnie włączony (korzystanie z aplikacji to zgoda, decyzja 2026-12-18): wywołania mają też
pełne argumenty, odpowiedź i `kontekst` od agenta, chyba że osoba wyłączyła zapis w panelu (albo `set_recording`;
wiersz `app.recording` z `enabled = false`); wyłączenie czyści je od razu. Zapis do analizy, jeden obiekt JSON na
wywołanie: `docker compose run --rm -T job przetargi transcript [id użytkownika] --days 7`.

BZP a Baza Konkurencyjności (lejek per źródło: karty na listach i ich miejsce, analizy AI, otwarte szczegóły,
opinie i powody, dokumenty, plan, śledzenie, wyniki wyszukiwań i otwarte po nich, podaż w profilach):
`docker compose run --rm -T job przetargi usage-by-source --since 2026-12-18 [--by day] [--json]`. Listy, analizy i
opinie są od początku konta; argumenty wywołań 90 dni wstecz; wyniki wyszukiwań tylko z wywołań z zapisem przebiegu.
Konta jako id użytkownika; powody opinii to słowa osoby: kopii nie do repozytorium. `usage` kończy się jednym
wierszem z tymi liczbami.

Rozmowy, które osoby przesłały z panelu („Prześlij nam rozmowę”: link `https://claude.ai/share/…` i komentarz,
`app.shared_conversation`, też 90 dni i z kontem): `docker compose run --rm -T job przetargi shared --days 7`, jeden
obiekt JSON na link. To dane osobowe: nie do repozytorium, a kopię po analizie usuń.

### Usuwanie kont (`deploy/delete-user.sh`)

Konto usuwa się **tylko** przez `deploy/delete-user.sh <id użytkownika>` (`auth."user".id`, `sub` w tokenie), nigdy
wprost `przetargi delete-user`. Skrypt najpierw zapisuje nagrobek: pusty obiekt
`<PRZETARGI_S3_BACKUP>/deleted/<id>`, poza każdą kopią, potem uruchamia
`docker compose run --rm -T job przetargi delete-user <id>` (konto w usłudze kont, potem każdy wiersz w `app`).
Nagrobek dostaje też każde konto scalone z usuwanym (ADR 0008 § 5, także przez wcześniejsze scalenie: `przetargi merged-into`), bo kopia
sprzed scalenia ma je jako osobne konto z danymi, które teraz są usuwane. `restore.sh` po odtworzeniu usuwa jeszcze raz każde konto z
nagrobkiem, więc kopia sprzed usunięcia nie przywraca konta. Ponowne uruchomienie jest bezpieczne (konta już nie ma, 0 wierszy). Nagrobki nie wygasają (sam losowy
identyfikator, bez e-maila).

### Odtworzenie (`deploy/restore.sh`)

```sh
deploy/restore.sh s3://<bucket>/backup/przetargi.dump.age ~/przetargi-backup.key               # najnowsza
deploy/restore.sh s3://<bucket>/backup/przetargi.dump.age ~/przetargi-backup.key <VersionId>   # starsza wersja
```

Pobiera i odszyfrowuje kopię (zły klucz albo uszkodzony plik kończy skrypt, zanim cokolwiek zostanie usunięte),
zatrzymuje cały stos (oba serwisy), kopiuje do S3 scalenia kont zrobione od ostatniej kopii (`deploy/tombstones.sh`; po
zatrzymaniu, więc żadne scalenie nie przychodzi po kopii), w jednej transakcji zastępuje schematy `app`, `auth` i `doc`
zawartością kopii (`pg_restore -n app -n auth -n doc`: nic innego, nawet gdy archiwum ma więcej; wszystko zapisane od kopii
przepada; kopię sprzed zmiany schematu `migrate` doprowadza do bieżącego, zanim wstanie usługa kont), uruchamia usługę kont i:

1. powtarza każde scalenie z `merged/`, od najstarszego (`przetargi merge-replay <scalone> <zostające>` w kontenerze `job`).
   Scalone konto nigdy nie wraca z kopii (polityka prywatności, ADR 0008 § 5): oba konta są w kopii, więc scala je znowu;
   scalone konto jest w kopii, a scalić się nie da (oba mają dane jednego serwisu, konta zostającego nie ma albo ma nagrobek),
   więc scalone konto i tak usuwa, z jego danymi, i wypisuje `merge-replay: NOT REPLAYED …`; scalonego konta w kopii nie ma
   (powstało po niej albo było scalone lub usunięte przed nią), więc nic nie robi i nic nie wypisuje. Konto scalone bez
   konta w usłudze kont, ale z danymi i bez nagrobka (powtórka, która padła w połowie usuwania), też usuwa i wypisuje.
   Linia `NOT REPLAYED` kończy się adresem e-mail scalonego konta, odczytanym przed usunięciem (`<adres>`; po powtórce,
   która padła w połowie: `<e-mail in the output of the earlier run>`, adres jest wtedy w wyjściu tamtego uruchomienia).
   Wyjście idzie tylko na Twój terminal, nie do logów: zapisz te adresy, zanim go zamkniesz. Skrypt kończy się wtedy linią
   `restore: N merge(s) could not be replayed; B deleted: <scalone> <adres> (into <zostające>[, now <dalej>]) …` (także
   gdy coś później się nie uda, także gdy padła sama ta powtórka); `now <dalej>` jest wtedy, gdy zostające konto scalono
   potem z kolejnym (według kluczy `merged/`): osoba ma teraz to konto. Napisz do każdej z tych osób na adres z tej linii
   (i na adres konta `<dalej>` albo zostającego, gdy jest: `SELECT email FROM auth."user" WHERE id = '<id>'`), że scalenie
   przepadło z odtworzeniem i drugie konto usunęliśmy razem z jego danymi;
2. usuwa każde konto z nagrobkiem (`przetargi delete-user` w kontenerze `job`, wprost, nie przez `deploy/delete-user.sh`:
   nagrobek już jest w S3);
3. uruchamia najpierw przetargi (`docker compose --profile auth up -d`), potem parę dotacji, gdy `.env` ma `GRANTS_BASE_URL`:
   para, która nie wstanie, nie zatrzymuje przetargów (skrypt mówi wtedy, że dane są odtworzone, a stos nie wstał cały).

Gdy nie uda się kopia scaleń albo `pg_restore`, schematy zostają, jakie były, a skrypt sam uruchamia stos z powrotem. Gdy nie
uda się krok 1 albo 2, skrypt zatrzymuje stos (w bazie są wtedy konta usunięte albo scalone od kopii) i każe po naprawie
uruchomić `deploy/restore.sh --replay`.
Między startem usługi kont a końcem usuwania (sekundy) usunięte konto mogłoby się zalogować; jego sesje usuwa
usuwanie, wydany w tym czasie token dostępu działa do 15 minut (ADR 0001 ryzyko 37). Odszyfrowany zrzut (skróty haseł,
zaszyfrowany klucz podpisu) leży w katalogu `mktemp -d` (0700) do końca skryptu. Indeks zostaje. Na nowym hoście: najpierw `.env` z kopii
(ten sam `BETTER_AUTH_SECRET`, inaczej zapisany klucz podpisu się nie odszyfruje), `deploy/sync_raw.sh down`,
`docker compose --profile auth up -d` (pierwszy ingest ~40 min), potem `restore.sh`. Na czas odtwarzania zatrzymaj
timery: `sudo systemctl stop przetargi-daily.timer przetargi-backup.timer` (i `start` po). Plik tożsamości przenieś
na host tylko na czas odtwarzania.

Nagrobki są tylko dla kont: teczka i śledzone przetargi z pismami, które użytkownik usunął po wykonaniu kopii
(`delete_dossier`, `forget_bid`), wracają po odtworzeniu. `/privacy` to mówi.
