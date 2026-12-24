# Bieżnia FTMS

Strona do sterowania bieżnią przez Bluetooth (FTMS) z programu w pliku tekstowym. Działa w przeglądarce
z obsługą Web Bluetooth (Bluefy na iPhonie, Chrome na komputerze). Bez konta, bez serwera, dane zostają na telefonie.

Format programu (plik `.txt` lub wklejony tekst):

    name: Nazwa
    warmup 10:00 10.0 1.0      # etykieta  czas(mm:ss)  km/h  nachylenie%
    repeat 6
      podbieg 5:00 9.5 9.0
      przerwa 2:00 10.0 1.0
    end
    cooldown 10:00 10.0 1.0

Limity domyślne: 15 km/h i 13% (do 20 km/h i 15% po zmianie w ustawieniach). Przycisk STOP wysyła Stop do bieżni.
Test logiki: `node test.js` (rdzeń) oraz tryb "Symulacja" w aplikacji (bez bieżni).

## v9 (24.12.2026)
- Widok treningu na pełnym ekranie (bez przewijania): bieżący krok i czas do końca, duże kafle prędkości i nachylenia (cel i wartość z bieżni), następny krok z odliczaniem, wykres profilu programu ze znacznikiem, czas, dystans, pasek postępu. Przyciski +/- prędkość, nachylenie i zegar oraz STOP zawsze na dole.
- Lista programów: "Wczytaj pliki" przyjmuje kilka plików naraz (zapamiętywane w przeglądarce). Domyślnie wybierany jest program z dzisiejszą datą w nazwie pliku (`RRRR-MM-DD-nazwa.txt`), a gdy go nie ma, najbliższy przyszły. Inny program wybierasz z listy.
- Automatyczne łączenie z zapamiętaną bieżnią po otwarciu strony (jedna próba, bez listy). Jeśli się nie uda, przycisk "Połącz" (lista zawężona do JFTMParagon).
- Garmin Personal API nie ma kalendarza ani zaplanowanych treningów (sprawdzone w Swaggerze 24.12.2026), dlatego programy dalej przychodzą jako pliki.
