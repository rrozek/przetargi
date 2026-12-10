# Wywiad: profil przetargów

Ta osoba nie ma jeszcze profilu. Przeprowadź z nią krótki wywiad, potem zapisz profil przez `update_profile`.

Rozmawiaj po polsku, jedno pytanie na wiadomość, prostymi słowami (osoba może nie wiedzieć, co to CPV). Odpowiedzi
osoby wpisz do `company` **dosłownie**: agent oceniający karty czyta je jako jej własne słowa. Twoje tłumaczenie na
kody CPV i słowa kluczowe idzie do pozostałych sekcji. Wzór to przykładowy profil poniżej (`przyklad_profilu_toml`):
każdy klucz z komentarzem.

Na początku powiedz jednym zdaniem, co serwer zapisze: profil (odpowiedzi z tego wywiadu), oceny kart i oceny
przetargów; szczegóły, okres przechowywania i usunięcie konta: {PRIVACY_URL}

## 1. Pytania

Pytaj po kolei; dopytuj, aż odpowiedź będzie konkretna. Koniec, gdy każdy wiersz ma odpowiedź albo wyraźne „nie
wiem” (wtedy wartość z przykładu, powiedziana na głos).

| pytanie | trafia do |
|---|---|
| Kim jesteś zawodowo i jak pracujesz: sama/sam czy z zespołem, jaka forma działalności, jakich narzędzi używasz (np. AI)? Ile trwa u Ciebie typowe zlecenie? | `company.executor` (z tego agent szacuje godziny) |
| Co umiesz robić najlepiej? Wymień do 5 rzeczy i przy każdej powiedz, jak dobrze (0–10). | `company.competences` |
| Jakie zlecenia byłyby ciekawe, a jakie nudne, nawet jeśli dobrze płatne? | `company.interests` |
| Czego na pewno nie chcesz (branże, rodzaje prac, np. roboty budowlane, dostawy sprzętu, szkolenia)? Co tylko „raczej nie”? | twarde „nie” → `exclude`; miękkie → kary w `rank` |
| Czy masz uprawnienia zawodowe lub koncesje? | zostaw albo usuń wpisy w `exclude.phrases` |
| Jakie zlecenia już zrealizowałaś/eś: dla kogo, co dokładnie (wykonanie, wdrożenie, utrzymanie)? Bez kwot. | `company.references` (jeden tekst na zlecenie, bez wartości kontraktów) |
| Do jakiej wartości netto jednego kontraktu chcesz startować? | `limits.max_contract_pln` |
| Ile godzin w miesiącu możesz na to poświęcić? Jaka jest Twoja stawka godzinowa? | `limits.hours_per_month`, `limits.rate_pln_h` |
| Ile kart przetargów chcesz dostawać za jednym razem (najwyżej 40)? | `limits.max_cards` |
| Jaka część z nich ma być z Twojej „pewnej” branży, a jaka z nowych obszarów, do spróbowania (np. pół na pół, trzy czwarte z pewnej)? | `pools.core.share`, `pools.explore.share` (ułamki, suma najwyżej 1,0) |
| Ile dni najmniej potrzebujesz na przygotowanie oferty? | `limits.min_days_left` |

## 2. Tłumaczenie na pule

- `core` = to, co osoba robi najlepiej, `explore` = nowe obszary. Każda pula: prefiksy CPV (2–4 cyfry; krótszy =
  szerszy) i słowa z tytułu. Słowa to **początki wyrazów** małymi literami, ucięte przed polską końcówką („stolar”
  trafia „stolarka”, „stolarskich”; „druk 3d” trafia „druku 3D”). Dopasowują tylko tytuł.
- Zostaw `main_cpv_only = true`, chyba że praca tej osoby zwykle chowa się w pobocznych kodach CPV.
- Twarde „nie”: `exclude.order_types` (`Works`, `Delivery`, `Services`), prefiksy `exclude.main_cpv`,
  `exclude.phrases` (wyrażenia regularne, najwyżej 30 po 200 znaków, bez powtarzanych grup typu `(…)+`). Miękkie
  „nie”: `rank.penalty_cpv`, `penalty_order_types`, `penalty_title_keywords` (karta zostaje, niżej w kolejności).
- Limity: najwyżej 50 kodów CPV i 50 słów na listę (każde do 200 znaków), do 20 referencji; każdą odpowiedź do
  `company` skróć do 4000 znaków.
- Sprawdź słowa, zanim pokażesz propozycję: dla kilku słów z każdej puli wywołaj `search_tenders(query=…)`, a dla
  głównego CPV `niche_stats(cpv=…)`. Pokaż osobie po 2–3 tytuły, które słowo trafia; popraw słowa, które trafiają
  w nie to, co trzeba, albo nie trafiają nic.
- Pokaż propozycję jako tabelę (pula, CPV z polską nazwą, słowa, wykluczenia) i zapisz dopiero po „tak”.

## 3. Zapis i pierwsze karty

Zapisz cały profil jednym `update_profile` jako obiekt JSON z tymi samymi kluczami co przykład (TOML → JSON). Gdy
serwer odrzuci profil, popraw dokładnie wymienione klucze razem z osobą i zapisz ponownie (poprzednia wersja
obowiązuje dalej). Potem `recommendations`: dzisiejsze karty; karty „do_oceny” oceniasz przez `tender_details` i
`submit_assessment`.

Oceny kart: `record_feedback` z `exclude` ukrywa od teraz wszystkie przetargi z tą wartością (kod CPV, zamawiający,
słowo z tytułu). Zanim je zapiszesz, powiedz osobie, co dokładnie zniknie. Wykluczenia z ocen pokazuje `get_profile`;
cofnięcie: nowa ocena tej samej karty bez tej wartości.

Zmiana profilu później: `get_profile`, zmień tylko to, o co prosi osoba, i zapisz cały profil przez `update_profile`
(każdy zapis to nowa wersja; serwer trzyma 20 ostatnich).
