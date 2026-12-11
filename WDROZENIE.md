# Bot pogotowia: wdrożenie i weryfikacja

Bieżąca poprawka powstała na bazie `main`, commit `fc6a49f`, w gałęzi
`codex/verify-delivery-2026-12-11`. Zachowuje istniejącą obsługę języków
i potwierdzania adresów. Nie zmienia plików `adresy/` ani przypisań firm.
`Pacoca_fixed.sol` jest poza zakresem zmiany.

## Weryfikacja rzeczywistego działania — 11 grudnia 2026

- W logach HTTP Railway potwierdzono rzeczywiste połączenie z 10 grudnia,
  19:34–19:36 czasu Warszawy: Twilio przeszedł przez wszystkie nowe pytania,
  przetwarzanie oraz potwierdzenie. Zgłoszenie `Chorzów ul. Chałupki 15 / 4`,
  SM BARBARA, Obsługiwany TAK, odczytano zarówno w „Awarie”, jak i „Logi Awarie”.
- Na działającym serwerze przeprowadzono cztery dodatkowe scenariusze do etapu
  odczytu adresu, z rzeczywistym OpenAI: Warsztatowa 4b/10, Hajduki 12/Brak,
  Kalidego 87/18 z liczbami słownymi i 11 Listopada 64/none w języku angielskim.
  Wszystkie odczytały poprawny budynek i mieszkanie; próby nie finalizowały zgłoszeń.
- Dzisiejsze żądania Twilio docierały do menu, ale nie do zbierania adresu.
  Same logi HTTP nie pokazują naciśniętych klawiszy, więc nie ustalają przyczyny
  zakończenia rozmów. Dodano zdarzenia `call_started`, `language_menu` i
  `service_menu` z anonimowym identyfikatorem rozmowy i wyborem
  `report`/`consultant`/`empty`/`invalid`. Nie zawierają numerów telefonu ani wypowiedzi.
- Poprawiono utratę nowych odpowiedzi po rozłączeniu w trakcie poprawiania adresu:
  najnowsze częściowe dane mają pierwszeństwo, zamiast przywracania odrzuconego adresu.
- Chwilowe błędy Telegrama mają do trzech prób na bieżącą część wiadomości;
  wcześniej dostarczone części i poprawnie działające kanały nie są wysyłane ponownie.
- SMSAPI sprawdza również błędy w treści odpowiedzi HTTP 200 oraz potwierdzenie
  przyjęcia wiadomości. Wybrane jawne błędy przejściowe mają do trzech prób.
  Timeout bez pewnej odpowiedzi pozostaje błędem niepewnego dostarczenia,
  bez automatycznego powielania SMS-a. Błąd SMS nadal nie blokuje Telegrama.
- Powtórzone webhooki SMS o tym samym MessageSid/SmsSid są pomijane przez 24 godziny
  w aktualnym procesie. Osobne wiadomości o identycznej treści nadal są przyjmowane.
- Numer mieszkania z SMS jest porównywany z tekstem: zmieniony, pominięty lub
  dopisany przez AI numer wymaga weryfikacji i nie trafia do pracowników jako pewny.
- „w Rudzie Śląskiej” i słowne daty „pierwszego Maja”, „trzeciego Maja”,
  „jedenastego Listopada” mogą wskazać odpowiedni wpis na istniejących listach,
  nadal z potwierdzeniem głosowym. List adresowych nie zmieniono.

## Osobne pytania o adres — 10 grudnia 2026

Rozmowa pyta kolejno o miasto, nazwę ulicy, numer budynku i numer mieszkania.
Przy mieszkaniu informuje: „Jeśli nie ma numeru mieszkania, proszę powiedzieć
«Brak»”. Następnie zbiera opis awarii i odczytuje adres do potwierdzenia klawiszem.
Wersja angielska zachowuje tę samą kolejność i przyjmuje odpowiedź „none”.
Gdy rozmówca mimo pytania o samą ulicę powtórzy również numer budynku,
bot może zaproponować znany adres do potwierdzenia tylko wtedy, gdy zgadza się
on z numerem podanym w następnym pytaniu. Oryginalna wypowiedź pozostaje w logach.

Numery podane cyframi lub słownie są odczytywane osobno, bez udziału AI.
„4 b” staje się „4b”, „sześćdziesiąt trzy” staje się „63”. Cisza ponawia to samo
pytanie. Nierozpoznany lub niejednoznaczny numer również wymaga ponownego podania;
„Brak” jest dozwolone dla mieszkania. AI nie może zmienić numeru budynku,
dopisać mieszkania ani przenieść liczby z nazwy „11 Listopada” do numeru budynku.
Oryginalne odpowiedzi są zachowywane w oddzielnych polach logów.

W Telegramie i SMS adres ma zapis `Ruda Śląska ul. Warsztatowa 4b / 10`.
Gdy nie ma mieszkania: `Świętochłowice ul. Hajduki 12`, bez ukośnika i słowa „Brak”.
Pozostawiono starą trasę odbioru wspólnej wypowiedzi o ulicy i numerach, żeby
dotychczasowe callbacki nadal miały obsługę.

W temacie Telegrama „Logi Awarie” odczytano zgłoszenia błędnie oznaczone NIE.
Warsztatowa 4b, Hajduki 12, Nowa 2, Wiejska 2a i Radoszowska 139c istnieją
na aktualnych listach produkcyjnych. Rozdzielona litera („4 b”), końcowy przecinek
i wariant rozpoznawania mowy „przed” zamiast „przez” powodowały błędny podział
ulicy i numerów. Deterministyczny parser uwzględnia teraz te przypadki, zanim AI
mogłoby potraktować numer mieszkania jak budynek. Rębaczy 27 również jest na liście;
starszy zapis z mieszkaniem jest objęty regresją parsera.

Barlickiego 20, Granitowej 4 i Polaka 30 w Świętochłowicach nie ma w żadnej
z porównanych list. Nie dopisano ich. Produkcyjna lista jest nowsza od lokalnego
głównego katalogu: zawiera m.in. Radoszowską 139c. Nie zastąpiono jej starszą kopią.

## Co zmienia kod

- Początek połączenia: „Aby rozmawiać po polsku, naciśnij 1. For English, press 2.”
  Dwie części są odczytywane właściwymi głosami. Jeden błędny klawisz lub cisza
  powtarza menu; drugi taki wynik wybiera polski.
- Język jest przechowywany przy `CallSid`. Dotyczy wszystkich komunikatów,
  parametrów rozpoznawania mowy, ponownego podawania danych i SMS do rozmówcy.
  Dotychczasowe menu awaria/konsultant pojawia się po wyborze języka.
- Twilio nadal rozpoznaje mowę przez `<Gather>`. OpenAI nadal korzysta z
  `POST /v1/chat/completions`, modelu `gpt-4o-mini`; otrzymuje ścisły schemat JSON.
  AI wyodrębnia dane i tłumaczy opis awarii na polski. Nazwy ulic nie są tłumaczone.
- `9/13` oznacza budynek 9 i mieszkanie 13. Nazwy typu „11 Listopada” zachowują
  liczby. Dosłowne nazwy i numery z transkrypcji mają pierwszeństwo przed propozycją AI.
- Dopasowanie obejmuje istniejące adresy, znaki diakrytyczne, skrócone/pełne nazwy,
  ograniczoną tolerancję literówek i wybrane odmiany nazw miejscowości.
  „Chorzów, Sabika 9/13” proponuje Stabika 9, mieszkanie 13 do potwierdzenia.
- Bot odczytuje adres i oczekuje DTMF: 1 potwierdza, 2 wybiera następny możliwy
  adres lub rozpoczyna jedną poprawkę, 3 zapisuje zgłoszenie jako niepewne.
  Po dwóch pustych/błędnych odpowiedziach zapisuje niepewne zgłoszenie.
- Firma zostaje przypisana dopiero po potwierdzeniu. Obecność tego samego adresu
  przy kilku firmach nie oznacza niepewnej obsługi: poprawny, potwierdzony adres
  z dowolnej listy ma status TAK i trafia do ALL oraz WORKERS. Informacja
  o kilku przypisaniach firm jest tylko uwagą do zgłoszenia.
- Telegram zachowuje pola Firma, Telefon, Adres, Awaria i Obsługiwany.
  Dla niepotwierdzonych/niepełnych danych: Firma NIEZNANA, Obsługiwany NIEUSTALONE,
  dodatkowo przyczyna niepewności. Zachowywana jest również oryginalna treść
  wypowiedzi/SMS, która przy angielskiej rozmowie pozostaje po angielsku.
  Podstawowy opis awarii i etykiety są po polsku. Przy błędzie tłumaczenia opis
  zawiera polską informację o błędzie oraz oryginał, zamiast zmyślonego tłumaczenia.
- Zachowane: przekierowanie EXCLUDED_NUMBERS, konsultant, przyjmowanie SMS,
  SMSAPI, tematy Telegram ALL/WORKERS, przewidywany dojazd w czasie Warszawy.
  Zgłoszenia niepewne trafiają tylko do ALL. Błąd SMSAPI nie blokuje Telegrama.
  Długie wiadomości Telegram są dzielone na części.
- Dodano brakującą wcześniej trasę `/voice/po_polaczeniu` oraz `/health`.

## Kierowanie zgłoszeń według list obsługi

- Potwierdzony adres znajdujący się w którejkolwiek z czterech list jest obsługiwany,
  również gdy ten sam budynek wpisano przy kilku firmach. Zgłoszenie trafia do tematu
  awarii/pracowników (`TELEGRAM_THREAD_WORKERS`) i do logów (`TELEGRAM_THREAD_ALL`).
- Przy SMS-ie kilka wpisów tej samej nieruchomości nie oznacza kilku różnych adresów.
  Jednoznaczny, dosłowny adres jest przyjmowany niezależnie od liczby przypisań firmy.
  Dokładny zapis z listy ma pierwszeństwo przed innymi, tylko podobnymi nazwami ulic.
- Kompletne adresy poza listami zachowują status NIE. Dane niepełne, niepotwierdzone
  lub pasujące do różnych nieruchomości zachowują status NIEUSTALONE.
- Nie zmieniono żadnego wpisu w plikach `adresy/`, czasu dojazdu ani konfiguracji tematów.

## Testy lokalne

Poprawka rozpoznawania adresów SM Barbara:

- Odmiana nazw ulic jest rozpoznawana również dla form takich jak „Katowickiej”,
  „Krótkiej”, „Lipińskiej” i „Nowej”. Potwierdzenie adresu przez rozmówcę pozostaje.
- Przecinek pomiędzy numerem budynku i mieszkaniem nie zmienia mieszkania w numer
  budynku: „Stabika 9, mieszkanie 13” oraz „11 Listopada 47, mieszkanie 5” są rozdzielane
  poprawnie także w deterministycznym odczycie rozpoznanej mowy.
- Obsługiwane są też formy „mieszkania”, „mieszkaniu”, „mieszkaniem”, „lokalu”
  i dopisek „numer”/„nr”. Przykład „Kalidego 87, mieszkania 18.” oznacza budynek 87
  i mieszkanie 18; trafia do SM Barbara jako obsługiwany adres.
- Zachowano wszystkie 952 wpisy na listach, w tym 155 wpisów SM Barbara, oraz zmianę
  kierowania poprawnych adresów z kilku list do pracowników.

Wymagany Node.js 22 lub nowszy; użyto Node.js 24.14.0.

```powershell
npm ci --ignore-scripts
npm test
```

Testy uruchamiają prawdziwy Express i generator TwiML na lokalnym porcie.
Wywołania OpenAI, Telegram i SMSAPI zastępuje wstrzyknięta atrapa HTTP,
która odrzuca nieoczekiwane usługi. Nie jest tworzony klient wykonujący połączenia
Twilio. Testy nie wymagają sekretów ani pliku `.env`.

Zakres: wybór 1/2; błędne klawisze i cisza; język w całej rozmowie i przy poprawkach;
równoległe CallSid i numery telefonów; format polskiego zgłoszenia; adres bez i z
mieszkaniem, ulica z liczbą, litera budynku, literówka, skrócona/pełna nazwa,
kilka dopasowań i konflikt firm; niepotwierdzone adresy; rozłączenia przed i podczas
przetwarzania AI; odmowa/nieprawidłowy wynik AI; wielokrotne webhooki potwierdzenia;
SMS, przekierowania i błąd SMSAPI; długi Telegram; healthcheck.

Wynik po poprawce z 11 grudnia: **172 testy, 172 zaliczone,
0 błędów, 0 pominiętych**. Obejmuje telefon i SMS dla adresu z kilku list,
skrócone/pełne nazwy ulic, pierwszeństwo dokładnego adresu nad podobną ulicą,
155 wpisów SM Barbara w pełnych rozmowach, 47 problematycznych odmian z 13 ulic
oraz przecinki i słowne numery budynku przy podawaniu mieszkania.
Dokładny przypadek „Chorzów., Kalidego 87, mieszkania 18.” ma osobny test pełnej
rozmowy, również z błędną propozycją AI: wynik to SM BARBARA, budynek 87,
mieszkanie 18, Obsługiwany TAK, zgłoszenie dla pracowników i logów.
Nowa rozmowa z osobnymi pytaniami została przeprowadzona przez lokalny HTTP
dla wszystkich 952 wpisów produkcyjnych, z celowo błędną propozycją adresu AI.
Każdy wpis po potwierdzeniu otrzymał TAK oraz po jednej wiadomości do pracowników
i logów, z właściwym numerem budynku i bez dopisanego mieszkania. Dodatkowe testy
obejmują pięć rzeczywistych odrzuceń z Telegrama, „Brak” i „none”, numery słowne
PL/EN, ponawianie pytań po ciszy lub błędnym numerze, poprawkę adresu oraz rozłączenie.
Regresje z 11 grudnia obejmują też utrzymanie nowych danych podczas rozłączenia
w trakcie poprawki, naturalne odmiany adresów, deduplikację SMS, zgodność mieszkania
z SMS, błędy SMSAPI w HTTP 200, ograniczone ponawianie kanałów i części Telegrama
oraz logi menu bez danych osobowych.
Sprawdzono również składnię modułów (`node --check`) i `git diff --check`.
Parser wczytał 952 adresy z aktualnego `main`; pominięto wyłącznie nagłówek „ŚDSM”.

Testy atrap sprawdzają zachowanie aplikacji i wysyłane parametry. Nie dowodzą
jakości rzeczywistej transkrypcji ani głosu. Osobne kontrole produkcyjne opisane
na początku dokumentu korzystały z rzeczywistego OpenAI oraz istniejącego
połączenia Twilio i jego zgłoszenia w Telegramie. Nie wykonywano nowych
połączeń telefonicznych ani testowych wysyłek Telegram/SMS.

## Railway — wdrożenie

Sprawdzony stan 11 grudnia 2026 przed nowym wdrożeniem: projekt `content-nature`, środowisko
`production`, usługa `pogotowie`, źródło `chpogotowie/pogotowie@main`,
region `us-west2`, jedna replika, deployment `fc6a49f` ma status `SUCCESS`.
Publikacja na istniejącą gałąź `main` uruchamia autodeploy. Nie wymaga zmian
zmiennych ani konfiguracji usługi. Końcowy status nowego deploymentu i `/health`
należy sprawdzić po publikacji.

1. Sprawdź PR i po akceptacji połącz go do `main` repozytorium
   `chpogotowie/pogotowie`. Połączenie PR może uruchomić istniejący autodeploy;
   wcześniej ustal okno wdrożenia bez aktywnych połączeń.
2. W Railway otwórz istniejącą usługę tego bota. W ustawieniach źródła sprawdź
   repozytorium `chpogotowie/pogotowie`, gałąź `main`, katalog główny `/`.
   Kod nie wymaga nowej usługi ani bazy danych.
3. Użyj Node.js >=22, komendy instalacji `npm ci` oraz Start Command `npm start`.
   Jeśli istniejąca konfiguracja uruchamia `node server.js`, nadal jest poprawna.
   Aplikacja nasłuchuje na `PORT` przekazanym przez Railway.
4. Ustaw Healthcheck Path na `/health`. Ustaw jedną replikę w jednym regionie,
   jeden proces Node; wyłącz usypianie usługi (Serverless/App Sleeping).
   Sesje są w pamięci procesu, jak w oryginale. Restart, redeploy albo rozdzielenie
   webhooków na różne repliki traci kontekst rozmowy. Wiele równoległych rozmów
   w jednej instancji jest obsługiwane osobno przez CallSid i objęte testem.
5. W Variables zachowaj dotychczasowe wartości:
   `OPENAI_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
   `TELEGRAM_THREAD_ALL`, `TELEGRAM_THREAD_WORKERS`, `SMSAPI_TOKEN`,
   `EXCLUDED_NUMBERS`, `FORWARD_TO`, `CONSULTANT_PHONE`, `DOJAZD_MINUT`.
   `BASE_URL` musi być publicznym adresem HTTPS tej konkretnej usługi,
   np. `https://pogotowie-production.up.railway.app`.
   Nie wpisuj sekretów do repozytorium. Dotychczasowe `TWILIO_SID` i
   `TWILIO_AUTH_TOKEN` mogą pozostać; ta zmiana nie wykonuje Twilio REST calls.
6. Jeśli autodeploy jest wyłączony, wdroż najnowszy commit `main` z panelu Railway.
   Sprawdź status Active i `GET https://<domena>/health` → `200 {"ok":true}`.
   Healthcheck nie wysyła wiadomości ani nie potwierdza dostępności usług zewnętrznych.
7. Sprawdź log startu i brak błędów wczytania plików adresowych. Nazwy wszystkich
   czterech plików muszą zachować wielkość liter i ścieżkę `adresy/`.

Nie dodano nowego `railway.json`: ustawienia można zastosować w istniejącej usłudze,
bez narzucania nowej konfiguracji infrastruktury.

## Twilio — wymagane ustawienia

W Console otwórz **Phone Numbers → Manage → Active numbers → numer bota**.
Jeśli numer korzysta z TwiML App zamiast bezpośrednich webhooków, zmień odpowiednie
ustawienia w tej aplikacji.

1. Voice / A call comes in: Webhook, `https://<BASE_URL>/voice`, metoda **HTTP POST**.
   Jeśli dotychczasowy URL wskazuje już tę trasę i domena się nie zmienia,
   pozostaw go.
2. **Call status changes / Status callback URL**:
   `https://<BASE_URL>/voice/status`, metoda **HTTP POST**. To nowe ustawienie jest
   konieczne, żeby zachować niepotwierdzone zgłoszenie po rozłączeniu.
   Bez callbacku działają timeouty menu, ale serwer nie dowie się o wcześniejszym
   rozłączeniu. Nie zastępuj istniejącego callbacku bez uwzględnienia jego odbiorcy;
   jeżeli jest już wykorzystywany, zapewnij przekazanie zdarzenia także do tej trasy.
3. Messaging / A message comes in: dotychczasowy `https://<BASE_URL>/sms`, **POST**.
4. Nie potrzeba Media Streams, Realtime ani ConversationRelay. `Gather` otrzymuje
   `language=pl-PL` albo `en-US`, `speechTimeout=2`, poprawne `action` i
   `actionOnEmptyResult=true`. Głosy: `Polly.Ewa` i `Polly.Joanna`.
   Początkowe menu językowe zawiera oba języki; dalsze komunikaty wyłącznie wybrany.
5. Faktycznie zakończony przebieg połączenia i dostarczenie do obu tematów Telegrama
   potwierdzono dla zgłoszenia z 10 grudnia, 19:36. Dodatkowe kontrole HTTP
   zatrzymują się na potwierdzeniu i nie tworzą testowych zgłoszeń.

## Ograniczenia operacyjne i cofnięcie

Powiadomienia są wysyłane asynchronicznie. Zachowano istniejący model bez trwałej
kolejki i trwałego magazynu sesji. Nie ma gwarancji dostarczenia przy restarcie
procesu lub awarii wszystkich usług; błędy są zapisywane bez URL-i z tokenami.
Idempotencja potwierdzeń działa w obrębie aktualnego procesu i sesji (24 godziny).
Połączenia przez konsultanta mogą odbywać się w języku używanym przez człowieka.

W razie problemów wróć w Railway do poprzedniego działającego deploymentu
(lub cofnij commit zmiany na `main` i wdroż). Przy powrocie do starego kodu usuń
callback `/voice/status`, którego stara wersja nie obsługuje, lub przywróć poprzedni.
Nie zmieniaj list adresowych w ramach rollbacku.

## Dokumentacja sprawdzona 26 listopada 2026

- [Twilio Gather: DTMF, język, hints, speechTimeout, actionOnEmptyResult](https://www.twilio.com/docs/voice/twiml/gather)
- [Twilio Say i dobór głosu](https://www.twilio.com/docs/voice/twiml/say/text-speech)
- [Twilio: zamiana Alice na Polly.Ewa dla pl-PL](https://www.twilio.com/en-us/changelog/end-support-alice-text-to-speech-voice-2023)
- [Twilio Voice Webhooks i callback końca rozmowy](https://www.twilio.com/docs/usage/webhooks/voice-webhooks)
- [OpenAI Structured Outputs; wsparcie gpt-4o-mini i json_schema](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat)
- [Railway Start Command](https://docs.railway.com/deployments/start-command)
- [Railway Healthchecks](https://docs.railway.com/deployments/healthchecks)
