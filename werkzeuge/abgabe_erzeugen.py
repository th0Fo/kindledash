"""Erzeugt node-red/gestufte-abgabe-flow.json für Node-RED auf dem Victron GX.

Aufruf: python -I werkzeuge/abgabe_erzeugen.py node-red/gestufte-abgabe-flow.json

Der Ablauf »Gestufte Abgabe« stellt im Steckerbetrieb den ESS-Sollwert Netz
nach Akkustand und Solarleistung. Den Sollwert schreibt er nur, wenn er sich
ändert. Ab Version 4 gibt es zwei Betriebsarten: Sommer (wie Version 3) und Winter
(der Akku bleibt an der Mindestladung, die Abgabe folgt der Solarleistung bis zur
Obergrenze, der Rest lädt den Akku). Dazu der Schalter "Akku voll halten": er stellt
den ESS-Zustand auf 9 (lädt aus dem Netz und hält voll), zurück auf 10.
Umschalten: Knöpfe im Ablauf oder GET /kindledash/betrieb?saison=winter|sommer
und ?vollhalten=1|0. Die Betriebsart steht zusätzlich in einer Datei, damit sie
einen Neustart übersteht; ohne Wahl gilt der Monat (November bis Februar Winter). Ab Version 3 hat der Akku Vorrang: tagsüber lädt die Sonne
zuerst den Akku, abgegeben wird bei vollem Akku, bei viel Sonne und nachts. Die Schwellen stehen als Konstanten K oben im Baustein
»Stufe wählen«. Seinen Stand legt er im globalen Kontext ab (global 'abgabe'),
dort liest ihn der Ablauf KindleDash.

Vorgabe von Hand (ab Version 2): GET /kindledash/abgabe?watt=500 setzt eine
Abgabe, die genau bis zum nächsten Stufenwechsel der Automatik gilt (höchstens
24 Stunden; Laden und Sonne zählen dabei als eine Stufe, sonst beendet schon
eine Wolke die Vorgabe), ?auto=1 hebt sie auf. Der Kindle schickt das über seinen Dienst.
Die Obergrenze gilt auch für die Vorgabe.

Wichtig aus dem Betrieb am GX (20.12.2026): Lese-Bausteine (victron-input-*)
vertragen den Dienst mit /0, Schreib-Bausteine (victron-output-*) nicht. Die
zeigen dann »disconnected« und schreiben nichts. Darum steht der Dienst beim
Schreiben ohne /0.
"""
import json
import sys

TAB = "st0000000000tab"

# Schlüssel, Pfad, Anzeigename
EINGAENGE = [
    ("soc", "/Dc/Battery/Soc", "Battery State of Charge (%)"),
    ("pv", "/Dc/Pv/Power", "PV - DC-coupled power (W)"),
]

# Einstellungen des GX, die der Ablauf nur liest: Schlüssel, Pfad, Typ, Anzeigename
EINSTELLUNGEN = [
    ("minSoc", "/Settings/CGwacs/BatteryLife/MinimumSocLimit", "float", "ESS Minimum SoC (unless grid fails) (%)"),
    ("ess", "/Settings/CGwacs/BatteryLife/State", "enum", "ESS BatteryLife state"),
]

BETRIEB_DATEI = "/data/home/nodered/.node-red/kindledash-betrieb.json"

BETRIEB_SETZEN = r"""// Betriebsart vom Kindle: ?saison=winter|sommer, ?vollhalten=1|0. Gewählt wird in 'Stufe wählen'.
const q = msg.req.query || {};
const antwort = { ok: false }, weiter = [];
if (q.saison === 'winter' || q.saison === 'sommer') { weiter.push({ topic: q.saison }); antwort.saison = q.saison; }
if (q.vollhalten === '1' || q.vollhalten === '0') {
    weiter.push({ topic: q.vollhalten === '1' ? 'vollhalten-ein' : 'vollhalten-aus' });
    antwort.vollhalten = q.vollhalten === '1';
}
antwort.ok = weiter.length > 0;
if (!antwort.ok) { antwort.fehler = 'saison oder vollhalten fehlt'; }
msg.payload = antwort;
msg.statusCode = antwort.ok ? 200 : 400;
msg.headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
return [msg, weiter];
"""

BETRIEB_LADEN = r"""// Beim Start: zuletzt gewählte Betriebsart aus der Datei holen
try {
    const b = JSON.parse(msg.payload);
    if (b.saison === 'sommer' || b.saison === 'winter') { flow.set('st_saison', b.saison); }
} catch (e) { /* ohne Datei gilt der Monat */ }
return null;
"""

MERKEN = "flow.set('st_{k}', {{ w: msg.payload, t: Date.now() }});\nreturn null;"

STUFE_WAEHLEN = r"""// Gestufte Abgabe: wählt den Sollwert Netz nach Akkustand und Solarleistung.
// Sommer: Der Akku hat Vorrang, tagsüber lädt die Sonne ihn zuerst voll.
// Winter: Der Akku bleibt an der Untergrenze, die Sonne wird durchgeleitet.
// Alle Werte hier oben anpassen, dann "Übernahme (Deploy)" klicken.
const K = {
    laden:  { watt: 0 },                      // Sommer, Tag, Akku nicht voll: alles in den Akku
    sonne:  { ab: 800, bis: 600, watt: 300 }, // Sommer: Solarleistung in W, Mittel über 5 Minuten: Rest lädt weiter
    voll:   { ab: 95, bis: 90, watt: 600 },   // Sommer: Akkustand in %: Stufe beginnt ab, endet unter
    nacht:  { unter: 10, ende: 30,            // Sommer: Solarleistung in W
              // Abgabe nach Akkustand in %, von oben nach unten
              stufen: [{ ab: 70, watt: 400 }, { ab: 45, watt: 300 }, { ab: 0, watt: 200 }],
              hysterese: 3 },
    winter: { wirkungsgrad: 0.9, eigenbedarf: 15, // Abgabe = Solar x Wirkungsgrad - Eigenbedarf
              raster: 50, totband: 35,            // in 50-W-Schritten, kleine Schwankungen bleiben ohne Wirkung
              zielUeber: 2,                       // Ziel-Akkustand = Mindestladung + 2 %
              abbauAb: 3, abbauWatt: 200,         // mehr als 3 % über dem Ziel: mindestens 200 W, bis das Ziel erreicht ist
              mindestladung: 20 },                // gilt, solange die Mindestladung des GX nicht gelesen ist
    winterMonate: [11, 12, 1, 2], // Vorgabe, solange noch nie von Hand gewählt wurde
    obergrenze: 600,     // mehr wird nie geschrieben
    haltezeitMin: 5,     // so lange bleibt eine Stufe mindestens stehen
    datenMaxAlterMin: 5, // ältere Messwerte gelten als fehlend
    ersatzWatt: 200      // Abgabe ohne gültige Messwerte oder bei ausgeschalteter Regelung
};
const REGELSTUFEN = ['laden', 'sonne', 'voll', 'nacht', 'durchleiten'];

const jetzt = Date.now();
if (msg.topic === 'ein' || msg.topic === 'aus') {
    flow.set('st_aktiv', msg.topic === 'ein');
    flow.set('st_seit', 0);
}
const aktiv = flow.get('st_aktiv') !== false;
const soc = flow.get('st_soc'), pv = flow.get('st_pv');
const frisch = v => v && typeof v.w === 'number' && jetzt - v.t < K.datenMaxAlterMin * 60000;

// Betriebsart: Sommer oder Winter, von Hand gewählt. Ohne Wahl gilt der Monat.
let saison = flow.get('st_saison');
let speichern = null, saisonWechsel = false;
if (saison !== 'sommer' && saison !== 'winter') {
    saison = K.winterMonate.indexOf(new Date(jetzt).getMonth() + 1) >= 0 ? 'winter' : 'sommer';
}
if ((msg.topic === 'sommer' || msg.topic === 'winter')) {
    saisonWechsel = msg.topic !== saison;
    saison = msg.topic;
    flow.set('st_saison', saison);
    speichern = { payload: JSON.stringify({ saison: saison }) };
}

// Akku voll halten: ESS-Zustand 9 lädt aus dem Netz und hält voll, 10 ist der Normalbetrieb.
// Was gilt, sagt der Zustand am GX. Kurz nach dem Schalten gilt der Wunsch, bis der GX ihn meldet.
const ess = flow.get('st_ess');
const essVoll = ess && ess.w === 9;
let wunsch = flow.get('st_vhWunsch'), essSoll = null;
if (msg.topic === 'vollhalten-ein') { wunsch = { an: true, t: jetzt }; essSoll = 9; }
if (msg.topic === 'vollhalten-aus' || (msg.topic === 'sommer' && (essVoll || (wunsch && wunsch.an)))) {
    wunsch = { an: false, t: jetzt }; essSoll = 10;
}
if (essSoll !== null) { flow.set('st_vhWunsch', wunsch); }
const vollhalten = wunsch && jetzt - wunsch.t < 120000 ? wunsch.an : !!essVoll;

// Solarleistung glätten: Mittel der letzten fünf Minutenwerte (nur aus dem Minutentakt)
let reihe = flow.get('st_pvReihe') || [];
if (frisch(pv) && msg.topic === 'takt') { reihe.push(pv.w); }
reihe = reihe.slice(-5);
flow.set('st_pvReihe', reihe);
const pvMittel = reihe.length ? reihe.reduce((a, b) => a + b, 0) / reihe.length : null;

let stufe = flow.get('st_stufe') || 'laden';
let neu = stufe, grund = '';
if (!aktiv) {
    neu = 'fest'; grund = 'Regelung aus';
} else if (vollhalten) {
    neu = frisch(soc) && soc.w >= 99 ? 'vollhalten' : 'netzladen';
    grund = 'Akku voll halten' + (frisch(soc) ? ', Akku ' + Math.round(soc.w) + ' %' : '');
} else if (!frisch(soc) || pvMittel === null) {
    neu = 'ersatz'; grund = 'keine Messwerte';
} else {
    const warVoll = stufe === 'voll', warSonne = stufe === 'sonne', warNacht = stufe === 'nacht';
    if (saison === 'winter') { neu = 'durchleiten'; }
    else if (pvMittel < K.nacht.unter || (warNacht && pvMittel < K.nacht.ende)) { neu = 'nacht'; }
    else if (soc.w >= K.voll.ab || (warVoll && soc.w >= K.voll.bis)) { neu = 'voll'; }
    else if (pvMittel >= K.sonne.ab || (warSonne && pvMittel >= K.sonne.bis)) { neu = 'sonne'; }
    else { neu = 'laden'; }
    grund = 'Akku ' + Math.round(soc.w) + ' %, Solar ' + Math.round(pvMittel) + ' W';
}

// Haltezeit: Wechsel zwischen den Regelstufen erst nach Ablauf. Aus, Ersatz, Vollhalten
// und ein Wechsel der Betriebsart wirken sofort.
const seit = flow.get('st_seit') || 0;
const sofort = saisonWechsel || REGELSTUFEN.indexOf(neu) < 0 || REGELSTUFEN.indexOf(stufe) < 0;
if (neu !== stufe && !sofort && jetzt - seit < K.haltezeitMin * 60000) { neu = stufe; }
if (neu !== stufe) { flow.set('st_stufe', neu); flow.set('st_seit', jetzt); }

// Abgabe der Automatik
let auto = K[neu] && typeof K[neu].watt === 'number' ? K[neu].watt : K.ersatzWatt;
if (neu === 'nacht') {
    // Nachts nach dem Akkustand: sinkt er unter eine Schwelle, geht es eine Stufe tiefer,
    // hinauf erst ein paar Prozent darüber.
    const n = K.nacht.stufen;
    let i = stufe === 'nacht' ? flow.get('st_nachtStufe') : undefined;
    if (i === undefined || !n[i]) { i = 0; }
    while (i < n.length - 1 && soc.w < n[i].ab) { i++; }
    while (i > 0 && soc.w >= n[i - 1].ab + K.nacht.hysterese) { i--; }
    flow.set('st_nachtStufe', i);
    auto = n[i].watt;
}
if (neu === 'durchleiten') {
    // Die Abgabe folgt der Solarleistung. Was über der Obergrenze liegt, lädt von selbst den Akku.
    const W = K.winter;
    const roh = Math.max(0, Math.min(K.obergrenze, pvMittel * W.wirkungsgrad - W.eigenbedarf));
    let dl = stufe === 'durchleiten' ? flow.get('st_dlWatt') : undefined;
    if (typeof dl !== 'number' || Math.abs(roh - dl) >= W.totband) { dl = Math.round(roh / W.raster) * W.raster; }
    flow.set('st_dlWatt', dl);
    // Liegt der Akku über dem Ziel, wird er mit einer Mindestabgabe wieder dorthin entladen.
    const min = flow.get('st_minSoc');
    const ziel = (min && typeof min.w === 'number' ? min.w : W.mindestladung) + W.zielUeber;
    let abbau = flow.get('st_abbau') === true;
    if (soc.w > ziel + W.abbauAb) { abbau = true; } else if (soc.w <= ziel) { abbau = false; }
    flow.set('st_abbau', abbau);
    auto = abbau ? Math.max(dl, W.abbauWatt) : dl;
    grund += abbau ? ', Akku über Ziel ' + ziel + ' %' : '';
}
if (neu === 'netzladen' || neu === 'vollhalten') { auto = 0; }

// Vorgabe von Hand: gilt genau bis die Automatik die Stufe wechselt, höchstens 24 Stunden,
// und nur, solange die Regelung an ist. Laden und Sonne zählen als eine Stufe, sonst
// beendet schon eine Wolke die Vorgabe.
const phase = s => s === 'laden' || s === 'sonne' ? 'tag' : s;
let hand = flow.get('st_hand');
if (hand && (!aktiv || vollhalten || phase(neu) !== phase(hand.stufe) || jetzt - hand.seit > 24 * 3600000)) {
    flow.set('st_hand', null);
    hand = null;
}

const watt = Math.min(K.obergrenze, hand ? hand.watt : auto);
node.status({ fill: neu === 'ersatz' ? 'red' : (neu === 'fest' ? 'grey' : (hand ? 'yellow' : (vollhalten ? 'blue' : 'green'))), shape: 'dot',
    text: saison + ', ' + neu + ': ' + watt + ' W' + (hand ? ' von Hand' : '') + ' (' + grund + ')' });

// Für andere Abläufe (KindleDash) sichtbar machen
global.set('abgabe', { stufe: neu, watt: watt, seit: flow.get('st_seit') || jetzt, aktiv: aktiv, zeit: jetzt,
    hand: hand ? hand.watt : null, handSeit: hand ? hand.seit : null, saison: saison, vollhalten: vollhalten });

// Ausgang 1: Sollwert Netz, nur wenn er sich ändert (schont den Speicher des GX) und nicht im Vollhalten,
// dort gilt er nicht. Ausgang 2: ESS-Zustand. Ausgang 3: Betriebsart in die Datei.
let schreiben = null;
const soll = 0 - watt; // nicht -watt, das ergäbe bei 0 W eine negative Null
if (!vollhalten && flow.get('st_geschrieben') !== soll) {
    flow.set('st_geschrieben', soll);
    schreiben = { payload: soll };
}
return [schreiben, essSoll === null ? null : { payload: essSoll }, speichern];
"""


HAND_SETZEN = r"""// Vorgabe von Hand vom Kindle: ?watt=500 setzt sie, ?auto=1 hebt sie auf.
// Sie gilt bis zum nächsten Stufenwechsel, das prüft 'Stufe wählen'. Dort gilt auch die Obergrenze.
const q = msg.req.query || {};
const antwort = { ok: false };
if (q.auto !== undefined) {
    flow.set('st_hand', null);
    antwort.ok = true; antwort.hand = null;
} else {
    const w = Math.round(Number(q.watt));
    if (flow.get('st_aktiv') === false) { antwort.fehler = 'Regelung aus'; }
    else if (!(w >= 0 && w <= 2000)) { antwort.fehler = 'watt fehlt oder ist unplausibel'; }
    else {
        flow.set('st_hand', { watt: w, stufe: flow.get('st_stufe') || 'laden', seit: Date.now() });
        antwort.ok = true; antwort.hand = w;
    }
}
msg.payload = antwort;
msg.statusCode = antwort.ok ? 200 : 400;
msg.headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
// zweiter Ausgang: sofort neu wählen und schreiben, nicht erst im nächsten Minutentakt
return [msg, antwort.ok ? { topic: 'hand' } : null];
"""


def inject(id_, name, topic, repeat, once, y):
    return {
        "id": id_, "type": "inject", "z": TAB, "name": name,
        "props": [{"p": "topic", "vt": "str"}],
        "repeat": repeat, "crontab": "", "once": once, "onceDelay": "30", "topic": topic,
        "x": 220, "y": y, "wires": [["stregel"]],
    }


def knoten():
    k = [{"id": TAB, "type": "tab", "label": "Gestufte Abgabe", "disabled": False,
          "info": "Stellt den Sollwert Netz (ESS) nach Akkustand und Solarleistung. Version 4: Sommer (Akku hat Vorrang) und Winter (Sonne durchleiten), dazu Akku voll halten. "
                  "Schreibt nur diesen einen Wert und nur, wenn er sich ändert. Werte oben im Baustein 'Stufe wählen' anpassen. "
                  "Eine Vorgabe von Hand vom Kindle gilt bis zum nächsten Stufenwechsel."}]
    for i, (s, pfad, name) in enumerate(EINGAENGE):
        ein, fn = "st%02dein" % i, "st%02dfn" % i
        k.append({
            "id": ein, "type": "victron-input-system", "z": TAB,
            "service": "com.victronenergy.system/0", "path": pfad,
            "serviceObj": {"service": "com.victronenergy.system/0", "name": "Venus system"},
            "pathObj": {"path": pfad, "type": "float", "name": name},
            "name": "", "onlyChanges": False, "x": 220, "y": 60 + i * 60, "wires": [[fn]],
        })
        k.append({
            "id": fn, "type": "function", "z": TAB, "name": "merken " + s, "func": MERKEN.format(k=s),
            "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [],
            "x": 560, "y": 60 + i * 60, "wires": [[]],
        })
    k += [
        inject("sttakt", "jede Minute", "takt", "60", True, 220),
        inject("stein", "Regelung EIN", "ein", "", False, 280),
        inject("staus", "Regelung AUS (fest 200 W)", "aus", "", False, 340),
        {"id": "stregel", "type": "function", "z": TAB, "name": "Stufe wählen", "func": STUFE_WAEHLEN,
         "outputs": 3, "noerr": 0, "initialize": "flow.set('st_geschrieben', undefined);", "finalize": "",
         "libs": [], "x": 520, "y": 280, "wires": [["stschreiben", "stdebug"], ["stess"], ["stdatei"]]},
        # Schreiben: Dienst ohne /0, sonst schreibt der Baustein nichts
        {"id": "stschreiben", "type": "victron-output-settings", "z": TAB,
         "service": "com.victronenergy.settings", "path": "/Settings/CGwacs/AcPowerSetPoint",
         "serviceObj": {"service": "com.victronenergy.settings", "name": "Venus settings"},
         "pathObj": {"path": "/Settings/CGwacs/AcPowerSetPoint", "type": "float",
                     "name": "ESS control loop setpoint (W)"},
         "name": "Sollwert Netz schreiben", "onlyChanges": False, "x": 820, "y": 260, "wires": []},
        {"id": "stdebug", "type": "debug", "z": TAB, "name": "geschriebener Sollwert", "active": True,
         "tosidebar": True, "console": False, "tostatus": False, "complete": "payload", "targetType": "msg",
         "x": 820, "y": 320, "wires": []},
        # Vorgabe von Hand vom Kindle
        {"id": "sthandin", "type": "http in", "z": TAB, "name": "GET /kindledash/abgabe", "url": "/kindledash/abgabe",
         "method": "get", "upload": False, "swaggerDoc": "", "x": 220, "y": 420, "wires": [["sthand"]]},
        {"id": "sthand", "type": "function", "z": TAB, "name": "Vorgabe von Hand", "func": HAND_SETZEN,
         "outputs": 2, "noerr": 0, "initialize": "", "finalize": "", "libs": [], "x": 460, "y": 420,
         "wires": [["sthandout"], ["stregel"]]},
        {"id": "sthandout", "type": "http response", "z": TAB, "name": "", "statusCode": "", "headers": {},
         "x": 680, "y": 420, "wires": []},
        # Betriebsart und Akku voll halten: Knöpfe, Endpunkt, ESS-Zustand, Datei
        inject("stsommer", "Betrieb SOMMER", "sommer", "", False, 500),
        inject("stwinter", "Betrieb WINTER", "winter", "", False, 560),
        inject("stvhein", "Akku voll halten EIN", "vollhalten-ein", "", False, 620),
        inject("stvhaus", "Akku voll halten AUS", "vollhalten-aus", "", False, 680),
        {"id": "stess", "type": "victron-output-settings", "z": TAB,
         "service": "com.victronenergy.settings", "path": "/Settings/CGwacs/BatteryLife/State",
         "serviceObj": {"service": "com.victronenergy.settings", "name": "Venus settings"},
         "pathObj": {"path": "/Settings/CGwacs/BatteryLife/State", "type": "enum", "name": "ESS BatteryLife state"},
         "name": "ESS-Zustand schreiben", "onlyChanges": False, "x": 820, "y": 380, "wires": []},
        {"id": "stdatei", "type": "file", "z": TAB, "name": "Betriebsart merken", "filename": BETRIEB_DATEI,
         "filenameType": "str", "appendNewline": False, "createDir": False, "overwriteFile": "true",
         "encoding": "utf8", "x": 820, "y": 440, "wires": [[]]},
        {"id": "ststart", "type": "inject", "z": TAB, "name": "beim Start", "props": [{"p": "payload"}],
         "repeat": "", "crontab": "", "once": True, "onceDelay": "5", "topic": "", "payload": "", "payloadType": "date",
         "x": 220, "y": 760, "wires": [["stlesen"]]},
        {"id": "stlesen", "type": "file in", "z": TAB, "name": "Betriebsart lesen", "filename": BETRIEB_DATEI,
         "filenameType": "str", "format": "utf8", "chunk": False, "sendError": False, "encoding": "utf8",
         "allProps": False, "x": 440, "y": 760, "wires": [["stladen"]]},
        {"id": "stladen", "type": "function", "z": TAB, "name": "Betriebsart übernehmen", "func": BETRIEB_LADEN,
         "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [], "x": 700, "y": 760, "wires": [[]]},
        {"id": "stfang", "type": "catch", "z": TAB, "name": "Datei fehlt noch", "scope": ["stlesen"], "uncaught": False,
         "x": 440, "y": 820, "wires": [[]]},
        {"id": "stbetriebin", "type": "http in", "z": TAB, "name": "GET /kindledash/betrieb", "url": "/kindledash/betrieb",
         "method": "get", "upload": False, "swaggerDoc": "", "x": 220, "y": 900, "wires": [["stbetrieb"]]},
        {"id": "stbetrieb", "type": "function", "z": TAB, "name": "Betrieb setzen", "func": BETRIEB_SETZEN,
         "outputs": 2, "noerr": 0, "initialize": "", "finalize": "", "libs": [], "x": 460, "y": 900,
         "wires": [["stbetriebout"], ["stregel"]]},
        {"id": "stbetriebout", "type": "http response", "z": TAB, "name": "", "statusCode": "", "headers": {},
         "x": 680, "y": 900, "wires": []},
    ]
    for i, (s, pfad, typ, name) in enumerate(EINSTELLUNGEN):
        ein, fn = "ste%dein" % i, "ste%dfn" % i
        k.append({
            "id": ein, "type": "victron-input-settings", "z": TAB,
            "service": "com.victronenergy.settings/0", "path": pfad,
            "serviceObj": {"service": "com.victronenergy.settings/0", "name": "Venus settings"},
            "pathObj": {"path": pfad, "type": typ, "name": name},
            "name": "", "onlyChanges": False, "x": 1120, "y": 60 + i * 60, "wires": [[fn]],
        })
        k.append({
            "id": fn, "type": "function", "z": TAB, "name": "merken " + s, "func": MERKEN.format(k=s),
            "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [],
            "x": 1420, "y": 60 + i * 60, "wires": [[]],
        })
    return k


def main(ziel):
    with open(ziel, "w", encoding="utf-8", newline="\n") as f:
        json.dump(knoten(), f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(len(knoten()), "Knoten")


if __name__ == "__main__":
    main(sys.argv[1])
