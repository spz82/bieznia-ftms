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
