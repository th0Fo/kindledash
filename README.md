# KindleDash

E-Ink-Dashboard auf einem Kindle Paperwhite 3 für das Victron-Hauskraftwerk.

| Ordner | Inhalt |
|---|---|
| `kindle/web` | App für den Kindle-Browser (ES5) |
| `kindle/*.sh` | Scriptlets für die Kindle-Bibliothek |
| `node-red` | Abläufe für Node-RED auf dem GX, erzeugt von `werkzeuge/*_erzeugen.py` |
| `werkzeuge` | Hilfsskripte am PC |
| `entwurf` | Entwürfe und Bildschirmfotos |

## Betrieb: Stecker oder Notstrom

In den Einstellungen unter **Betrieb**, abgelegt bei den Anlagendaten (Vorgabe: Stecker).

**Stecker**: Der MultiPlus hängt mit einem Schuko-Stecker an der Wand und gibt eine begrenzte Leistung ins Haus ab. Ohne Netzzähler kennt der GX den Hausverbrauch nicht, statt dessen zeigt die Kachel die **Abgabe ins Haus** (minus Netzleistung am Stecker). Dazu Tagessummen (Abgabe, Solar, Prognose) und der Tagesverlauf von 0 bis 24 Uhr: Abgabe als Treppenlinie, Solar als dünne Linie, Prognose als Fläche, darüber die Stufen der »Gestuften Abgabe«. Die Restzeit gilt bis zur Mindestladung. Ist kein Netz am Stecker, steht in der Kopfzeile »Stecker getrennt seit …«, ohne Stromausfall-Ansicht.

**Notstrom**: die bisherige Ansicht mit Hausverbrauch, Stromausfall und Reichweite. Gilt wieder, sobald Netzzähler und Notstrombereich angeschlossen sind.

Die Tagessummen rechnet der Kindle aus den Verlaufspunkten des Ablaufs (alle 5 Minuten ein Mittelwert). Nach einem Neustart von Node-RED fehlt der Verlauf bis dahin.

**Sommer und Winter** (Gestufte Abgabe ab Version 4): Gewählt im Fenster »Abgabe ins Haus« oder mit den Knöpfen in Node-RED. Ohne Wahl gilt der Monat, November bis Februar Winter. Die Wahl steht in `/data/home/nodered/.node-red/kindledash-betrieb.json` und übersteht einen Neustart.

**Stufen im Sommer** (ab Version 3): Der Akku hat Vorrang.

| Stufe | Wann | Abgabe |
|---|---|---|
| Laden | Tag, Akku unter 95 % | 0 W, alles in den Akku |
| Sonne | Tag, Akku unter 95 %, Solar ab 800 W (bis unter 600 W) | 300 W, der Rest lädt |
| Voll | Tag, Akku ab 95 % (bis unter 90 %) | 600 W |
| Nacht | Solar unter 10 W (bis 30 W) | 400 W ab 70 % Akkustand, 300 W ab 45 %, darunter 200 W |

**Winter**: Im Winter reicht der Ertrag nie für einen vollen Akku, der Umweg über den Akku kostet nur. Stufe »Durchleiten«: Die Abgabe folgt der Solarleistung (Solar × 0,9 − 15 W, in 50-W-Schritten, höchstens 600 W), mehr lädt den Akku. Liegt der Akku mehr als 3 % über dem Ziel (Mindestladung + 2 %), gehen mindestens 200 W ab, auch nachts, bis er wieder am Ziel ist. Im Jahreslauf mit dem Wetter aus Hamm 2025 bringt das von November bis Februar rund 10 % mehr ins Haus (drei Module 161 statt 147 kWh, fünf Module 278 statt 257 kWh), angenommen, ESS leitet an der Mindestladung die Solarleistung weiter durch.

**Winter, Akku voll halten**: Stellt den ESS-Zustand auf 9, die Anlage lädt den Akku aus dem Netz (rund 700 W, von 20 auf 100 % etwa 5 bis 6 Stunden) und hält ihn voll. Zurück auf Winter stellt 10 ein, dann geht der Überschuss mit 200 W ins Haus. Ob voll gehalten wird, liest der Ablauf am ESS-Zustand ab, nicht aus seinem Gedächtnis. Der Wechsel auf Sommer beendet es. Kopfzeile: »Winter, lädt aus dem Netz«, ab 99 % »Winter, Akku bleibt voll«. Im Verlauf liegt der Netzbezug unter der Nulllinie. War der Akku 30 Tage nicht voll, steht das unter dem Ladestand und im Fenster: Ein Akku, der lange nicht voll war, zeigt seinen Ladestand ungenau.

Die Schwellen gelten für drei und für fünf Module. Kommen Module dazu, reicht die neue Anzahl in der Einrichtung am Kindle, sie bestimmt nur die Prognose. Die Schwellen stehen in Node-RED im Baustein »Stufe wählen«.

**Abgabe von Hand**: Ein Tipp auf die Kachel »Abgabe ins Haus« oder die Stufe in der Kopfzeile öffnet die Wahl von 0 bis 600 W. Die Vorgabe gilt bis zum nächsten Stufenwechsel der Automatik (höchstens 24 Stunden), dann regelt wieder die Gestufte Abgabe. Laden und Sonne zählen dabei als eine Stufe, sonst beendet schon eine Wolke die Vorgabe. »Automatik« hebt sie vorher auf. Im Winter gilt sie bis zu 24 Stunden, dort gibt es nur die Stufe Durchleiten. Die Kopfzeile zeigt »Von Hand: … W«. Der Weg: App → Signaldatei → `dienst.sh` → `GET https://GX:1881/kindledash/abgabe?watt=…` → Gestufte Abgabe. An der Mindestladung pausiert ESS die Abgabe trotzdem.

## Node-RED auf dem GX

| Datei | Ablauf | Schreibt |
|---|---|---|
| `node-red/kindledash-flow.json` | KindleDash, Version 4: `GET /kindledash/werte` mit Stufe, Sollwert, Vorgabe von Hand, Sommer oder Winter, Akku voll halten, Verlauf | nichts |
| `node-red/gestufte-abgabe-flow.json` | Gestufte Abgabe, Version 4: Sommer (Akku zuerst) und Winter (Durchleiten), `GET /kindledash/abgabe` für die Vorgabe von Hand, `GET /kindledash/betrieb?saison=sommer\|winter&vollhalten=1\|0` | `/Settings/CGwacs/AcPowerSetPoint` nur bei Wechsel des Sollwerts, `/Settings/CGwacs/BatteryLife/State` (9 oder 10) nur beim Schalten von »Akku voll halten«, die Datei mit der Betriebsart |

Beide werden aus `werkzeuge/flow_erzeugen.py` und `werkzeuge/abgabe_erzeugen.py` erzeugt, nicht von Hand ändern. Lese-Bausteine vertragen den Dienst mit `/0`, Schreib-Bausteine nicht (sie zeigen dann »disconnected«).

Ein Update am Kindle spielt die Abläufe nicht ein. Dafür in Node-RED (VRM → Venus OS Large → Node-RED) den alten Reiter löschen, die neue Datei importieren und übernehmen. Die App läuft auch mit dem Ablauf Version 1 weiter, dann bleiben Stufe, Summen und Verlauf leer.

Zum Testen am PC: `index.html#stecker`, `#notstrom`, `#normal` (Demo), `#netzausfall` (Demo mit Störung), `#offline`, `#hell`, `#dunkel`, `#quer-rechts`, `#einstellungen`, `#abgabe` (Fenster »Abgabe ins Haus«), `#sommer`, `#winter`, `#netzladen` (Demo: Akku wird seit drei Stunden aus dem Netz geladen).

## Dunkel und Beleuchtung

**Dunkel**: Nie, Nachts (Vorgabe, von Sonnenuntergang bis Sonnenaufgang laut Open-Meteo) oder Immer. Alle Farben sind invertiert. Sie stehen in `kindle/web/dunkel.css`, erzeugt aus `app.css` mit `python werkzeuge/kindle_dunkel.py` (aus PiHome übernommen). Nach jeder Änderung an `app.css` neu erzeugen, `--pruefen` meldet einen veralteten Stand. Beim Wechsel frischt der Bildschirm einmal komplett auf.

**Beleuchtung aus nach**: nie, 2, 5 (Vorgabe) oder 15 Minuten ohne Berührung. Dann setzt der Dienst die Beleuchtung per `lipc` auf 0. Der nächste Tipp schaltet sie wieder ein und löst sonst nichts aus. Die Helligkeit davor merkt sich `/mnt/us/kindledash/licht.txt`.

## Updates

Der Kindle bietet nur Releases an, keine Zwischenstände von `main`.

1. Änderung committen und pushen
2. Release anlegen: `gh release create v1.0.2 --title v1.0.2 --notes "…"`
3. Der Kindle prüft alle sechs Stunden, in den Einstellungen erscheint oben rechts „Update auf v1.0.2“

Die Version vor dem Update liegt auf dem Kindle unter `/mnt/us/kindledash/vorher`. Das Scriptlet „KindleDash zurücksetzen“ in der Bibliothek holt sie zurück.

Im Heimnetz geht es direkt per SSH: `sh werkzeuge/aufspielen.sh [IP]`.

## Datenquellen

- Wetter, Einstrahlung und Ortssuche: [Open-Meteo](https://open-meteo.com/), CC BY 4.0
- Postleitzahlen: [GeoNames](https://www.geonames.org/), CC BY 4.0, aufbereitet mit `werkzeuge/plz_erzeugen.py`
