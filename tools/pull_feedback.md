# Jak oceny z telefonu trafiają do systemu

Widok kart to prywatny artefakt Claude. Oceny zapisuje on w swojej bazie, w kolekcji `feedback` (jeden dokument na kartę, ostatni zapis wygrywa). System czyta je dopiero z pliku `data/feedback.jsonl`.

Na razie przenosi je Claude, na Twoją prośbę („wczytaj oceny z artefaktu kart”):

1. Odczyt kolekcji `feedback` artefaktu (narzędzie ArtifactData, akcja `list`).
2. Dopisanie każdego dokumentu jako jednej linii do `data/feedback.jsonl`. Pola zgodne z `docs/architecture.md`: `card_id`, `run_id`, `verdict`, `reason`, `at`, `exclude`, `boost`. Linie, które już są w pliku, zostają bez zmian.
3. `uv run przetargi check` pokazuje liczbę wczytanych ocen. Karty z regułami z Twoich ocen wrócą razem z serwerem MCP (ADR 0001); polecenia `run` i `cards` już nie ma.

Pliku `profile.toml` kod nigdy nie zmienia. Oceny działają przez `data/feedback.jsonl`, a stałe zmiany profilu robisz sam albo z Claude („zmień profil”, skill `konfiguracja`).

Ograniczenie: na VPS ten krok wymaga skopiowania `data/feedback.jsonl` na serwer (`deploy/README.md`). Automatyczny odczyt ocen przez serwer to kolejna część planu.
