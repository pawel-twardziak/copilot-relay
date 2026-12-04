# Argumenty i wyniki narzędzi poza kontekstem GitHub Copilot SDK

## Cel rozmowy

W `copilot-relay` chcemy ograniczyć ilość danych o narzędziach przekazywanych modelowi w kolejnych turach. Agent dalej wybiera i wywołuje narzędzia. Relay zapisuje argumenty i wyniki do plików sesji, a model otrzymuje krótki status i referencję. Po zakończeniu etapu pracy natywne wywołanie może ustąpić miejsca zwięzłej wzmiance w kontekście modelu. Pełne dane są dostępne do odczytu na żądanie.

Analiza dotyczy lokalnej sesji Copilota i pakietu `@microsoft/copilot-sdk` 2.0.1, przypiętego w repozytorium. Przepływ w tym raporcie jest propozycją. Dostępność interfejsów sprawdzono w dokumentacji i deklaracjach SDK, a pełnego przepływu z zapisem plików i zmianą kontekstu nie uruchamiano. [Zależności aplikacji](../electron/package.json) · [Notatki o API SDK w repozytorium](superpowers/specs/2026-12-02-sdk-api-notes.md)

## Zapis wyniku narzędzia do pliku

| Mechanizm | Zachowanie |
| --- | --- |
| Własny handler SDK (`defineTool`) albo własne narzędzie MCP | Handler zapisuje pełny wynik przed zwróceniem odpowiedzi. Sam decyduje, jakie dane przekazać modelowi, np. `{"status":"ok","artifactId":"a42"}`. Relay kontroluje miejsce zapisu i może ponownie udostępnić ten sam plik po wznowieniu sesji. [Własne narzędzia SDK 2.0.1](https://github.com/microsoft/copilot-sdk/blob/v2.0.1/nodejs/README.md#tools) |
| Hook `hooks.handlers.onPostToolUse` dla istniejącego narzędzia | Hook może zapisać otrzymany `toolResult` i zwrócić `modifiedResult` z referencją w `textResultForLlm`. Dostępne są dane, które runtime udostępnił hookowi. Hook działa po sukcesie. `onPostToolUseFailure` udostępnia komunikat błędu i pozwala dodać wskazówkę dla modelu, bez podmiany wyniku. [Hooki SDK 2.0.1](https://github.com/microsoft/copilot-sdk/blob/v2.0.1/nodejs/README.md#session-hooks) · [Format `modifiedResult`](https://docs.github.com/en/copilot/reference/hooks-reference#posttooluse-output) |
| Automatyczny zapis dużych wyników w Copilot CLI | Według dokumentacji wynik większy niż **20 KiB** jest domyślnie zapisywany do pliku tymczasowego. Model otrzymuje ścieżkę i podgląd. Mechanizm obejmuje też narzędzia MCP. Próg w bajtach UTF-8 ustawia `COPILOT_LARGE_OUTPUT_THRESHOLD_BYTES` przed startem procesu Copilota. [Zarządzanie dużymi wynikami w Copilot CLI](https://docs.github.com/en/copilot/concepts/prompting-and-context/context-management#managing-large-tool-output-for-copilot-cli) |

## Argumenty i natywne wywołanie w kontekście

`onPreToolUse` udostępnia `toolName`, `toolArgs` i, jeśli runtime go przekazał, `toolCallId`. Można zapisać oryginalne argumenty przed wykonaniem. `modifiedArgs` wpływa na argumenty przekazane do wykonania. `suppressOutput` dotyczy wyniku narzędzia. Żadna z tych opcji nie służy do zastąpienia zapisanego wywołania zwykłą wzmianką. [Dokumentacja `onPreToolUse`](https://github.com/microsoft/copilot-sdk/blob/main/docs/hooks/pre-tool-use.md)

Podczas aktywnej pętli model i runtime wiążą wywołanie z wynikiem przez identyfikator. Przykładowy przebieg zapisany w repozytorium zawiera argumenty w `assistant.message.data.toolRequests`, a zakończenie narzędzia w osobnym `tool.execution_complete` z tym samym `toolCallId`. W sprawdzonym API SDK 2.0.1 nie znaleziono operacji, która podmienia pojedyncze natywne wywołanie na tekst w aktywnym kontekście. Filtr w interfejsie Relay może skrócić zapis widoczny dla użytkownika, ale nie zmieni danych przekazywanych modelowi przez runtime. [Przykładowe zdarzenia SDK](../electron/test/fixtures/sdk/events/compaction-history.jsonl#L75) · [Obsługa pary wywołanie–wynik w API Claude](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls#handling-results-from-client-tools)

Proponowana granica zmiany kontekstu to **koniec etapu**, po zakończeniu wywołań, których wyniki będą potrzebne dalej. Wtedy Relay może przygotować cel, stan pracy i wpisy o zapisanych plikach. Automatyczna lub ręczna kompakcja SDK również zmniejsza kontekst przez streszczenie. `clearContext` pozwala Relay samodzielnie ustalić treść startową. [Kompakcja w projekcie](superpowers/specs/2026-12-02-sdk-api-notes.md) · [Zarządzanie kontekstem w SDK](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/context-management.md)

## Zmiana kontekstu w tej samej sesji

`session.rpc.history.clearContext({ prompt })` działa w ramach istniejącej lokalnej sesji i **zachowuje `sessionId`**. Zastępuje cały dotychczasowy kontekst rozmowy dostarczany modelowi. Zachowuje wiadomości systemowe i deweloperskie, konfigurację sesji oraz dziennik zdarzeń Copilota. Argument `prompt` staje się pierwszą wiadomością użytkownika w odtworzonym kontekście. Dlatego musi przenieść cel, potrzebne ustalenia i referencje do plików. [Dokumentacja `clearContext`](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/context-management.md)

RPC jest eksperymentalne w SDK 2.0.1. Musi zostać wywołane z wnętrza handlera narzędzia przy trwającym wywołaniu. Runtime wymaga niepustej wiadomości startowej i odrzuca tę operację dla sesji zdalnej. Proponowane narzędzie `checkpoint` miałoby `isTerminal: true`, żeby po udanym zapisie i zmianie kontekstu zakończyć bieżącą turę. Dalsza praca korzysta z przygotowanej wiadomości w tej samej sesji. [Wymagania RPC i zachowanie `isTerminal`](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/context-management.md)

Oryginalne wywołanie z argumentami może nadal znajdować się w dzienniku Copilota. Oszczędność dotyczy kontekstu modelu po `checkpoint`. Jeżeli wymaganie obejmuje również brak pełnych argumentów w dzienniku Copilota, duże dane dostępne wcześniej trzeba zapisać przed wywołaniem i przekazać do narzędzia jako `artifactId`.

## Przykład od wyszukania do odczytu fragmentu

Użytkownik pyta „Jak działa wznawianie sesji?”. Model uruchamia `search_docs` z zapytaniem `resumeSession workingDirectory`. Wyszukiwanie znajduje 40 fragmentów, a Relay nadaje wynikowi ID `a42`. Nazwy `search_docs`, `checkpoint` i `read_artifact` oznaczają przykładowe narzędzia Relay.

```mermaid
sequenceDiagram
    participant M as Model
    participant C as Copilot SDK
    participant R as Relay
    participant F as Pliki sesji

    M->>C: search_docs(query = "resumeSession workingDirectory")
    C->>R: Uruchom handler narzędzia
    R->>F: Zapisz a42/args.json
    R->>R: Wyszukaj w dokumentacji
    R->>F: Zapisz 40 fragmentów w a42/result.json
    R-->>C: OK, 40 trafień, artifactId = a42
    C-->>M: Krótki wynik powiązany z wywołaniem

    Note over M,F: Koniec etapu wyszukiwania
    M->>C: checkpoint
    C->>R: Uruchom handler checkpoint
    R->>C: clearContext z celem zadania i wpisem o a42
    Note over M,C: Zmiana kontekstu z zachowaniem sessionId

    M->>C: read_artifact(a42, offset = 0, limit = 3)
    C->>R: Pobierz trzy fragmenty
    R->>F: Odczytaj zakres z a42/result.json
    R-->>C: Trzy fragmenty
    C-->>M: Treść potrzebna do dalszej odpowiedzi
```

Pliki są przypisane do sesji. Poniższe ścieżki są przykładowe i względne wobec katalogu danych tej sesji.

```text
<katalog sesji>/
└── a42/
    ├── args.json       {"query":"resumeSession workingDirectory"}
    └── result.json     pełne 40 fragmentów dokumentacji
```

Przykładowa treść `prompt` po zakończeniu wyszukiwania.

```text
Cel: Wyjaśnij, jak działa wznawianie sesji.
Stan: Wyszukiwanie zakończone. Sprawdź najtrafniejsze fragmenty.

a42 · search_docs · OK · 40 trafień
Argumenty: a42/args.json
Wynik: a42/result.json
Odczyt wyniku: read_artifact(id="a42", offset=0, limit=3)
```

`read_artifact` zwraca treść żądanego zakresu bezpośrednio w odpowiedzi. W tym przykładzie trzy fragmenty trafiają do kontekstu przy odczycie, a pozostałe są dalej dostępne w pliku.

## Ponowne odczyty i oszczędność kontekstu

- **Ponowny odczyt.** `read_artifact` z ID `a42` odczytuje poprzedni wynik bez uruchamiania `search_docs`. W tym znaczeniu pliki działają jak podręczny magazyn wyników sesji. Przy zapisaniu ich w trwałym katalogu Relay może je ponownie udostępnić również po wznowieniu sesji.
- **Ponowne wywołanie.** Kolejne `search_docs` z tymi samymi argumentami domyślnie wykona wyszukiwanie od nowa. Automatyczne wykorzystanie starego wyniku wymagałoby osobnej reguły rozpoznawania powtórzeń i ważności danych.
- **Wynik w kontekście.** Krótka odpowiedź zwracana przez handler oszczędza miejsce już przy pierwszym obrocie pętli po wykonaniu narzędzia. Dalsze odczyty zużywają kontekst proporcjonalnie do treści, którą zwracają.
- **Argumenty w kontekście.** Jeżeli model sam wygenerował obszerny argument, jego zapis do pliku nie cofa zużycia tokenów. `checkpoint` ogranicza przekazywanie argumentu w następnych turach. Jeśli dane istnieją już przed wywołaniem, np. gotowy diff, narzędzie może od razu przyjąć `artifactId` i załadować plik we własnym handlerze.
