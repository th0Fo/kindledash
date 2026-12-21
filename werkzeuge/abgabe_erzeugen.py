"""Erzeugt node-red/gestufte-abgabe-flow.json für Node-RED auf dem Victron GX.

Aufruf: python -I werkzeuge/abgabe_erzeugen.py node-red/gestufte-abgabe-flow.json

Der Ablauf »Gestufte Abgabe« stellt im Steckerbetrieb den ESS-Sollwert Netz
nach Akkustand und Solarleistung. Er schreibt nur diesen einen Wert und nur,
wenn er sich ändert. Ab Version 3 hat der Akku Vorrang: tagsüber lädt die Sonne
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

MERKEN = "flow.set('st_{k}', {{ w: msg.payload, t: Date.now() }});\nreturn null;"

STUFE_WAEHLEN = r"""// Gestufte Abgabe: wählt den Sollwert Netz nach Akkustand und Solarleistung.
// Der Akku hat Vorrang: Tagsüber lädt die Sonne ihn zuerst voll.
// Alle Werte hier oben anpassen, dann "Übernahme (Deploy)" klicken.
const K = {
    laden:  { watt: 0 },                      // Tag, Akku nicht voll: alles in den Akku
    sonne:  { ab: 800, bis: 600, watt: 300 }, // Solarleistung in W, Mittel über 5 Minuten: Rest lädt weiter
    voll:   { ab: 95, bis: 90, watt: 600 },   // Akkustand in %: Stufe beginnt ab, endet unter
    nacht:  { unter: 10, ende: 30,            // Solarleistung in W
              // Abgabe nach Akkustand in %, von oben nach unten
              stufen: [{ ab: 70, watt: 400 }, { ab: 45, watt: 300 }, { ab: 0, watt: 200 }],
              hysterese: 3 },
    obergrenze: 600,     // mehr wird nie geschrieben
    haltezeitMin: 5,     // so lange bleibt eine Stufe mindestens stehen
    datenMaxAlterMin: 5, // ältere Messwerte gelten als fehlend
    ersatzWatt: 200      // Abgabe ohne gültige Messwerte oder bei ausgeschalteter Regelung
};

const jetzt = Date.now();
if (msg.topic === 'ein' || msg.topic === 'aus') {
    flow.set('st_aktiv', msg.topic === 'ein');
    flow.set('st_seit', 0);
}
const aktiv = flow.get('st_aktiv') !== false;
const soc = flow.get('st_soc'), pv = flow.get('st_pv');
const frisch = v => v && typeof v.w === 'number' && jetzt - v.t < K.datenMaxAlterMin * 60000;

// Solarleistung glätten: Mittel der letzten fünf Minutenwerte (nur aus dem Minutentakt)
let reihe = flow.get('st_pvReihe') || [];
if (frisch(pv) && msg.topic !== 'hand') { reihe.push(pv.w); }
reihe = reihe.slice(-5);
flow.set('st_pvReihe', reihe);
const pvMittel = reihe.length ? reihe.reduce((a, b) => a + b, 0) / reihe.length : null;

let stufe = flow.get('st_stufe') || 'laden';
let neu = stufe, grund = '';
if (!aktiv) {
    neu = 'fest'; grund = 'Regelung aus';
} else if (!frisch(soc) || pvMittel === null) {
    neu = 'ersatz'; grund = 'keine Messwerte';
} else {
    const warVoll = stufe === 'voll', warSonne = stufe === 'sonne', warNacht = stufe === 'nacht';
    if (pvMittel < K.nacht.unter || (warNacht && pvMittel < K.nacht.ende)) { neu = 'nacht'; }
    else if (soc.w >= K.voll.ab || (warVoll && soc.w >= K.voll.bis)) { neu = 'voll'; }
    else if (pvMittel >= K.sonne.ab || (warSonne && pvMittel >= K.sonne.bis)) { neu = 'sonne'; }
    else { neu = 'laden'; }
    grund = 'Akku ' + Math.round(soc.w) + ' %, Solar ' + Math.round(pvMittel) + ' W';
}

// Haltezeit: Wechsel zwischen den Regelstufen erst nach Ablauf, Aus und Ersatz sofort
const seit = flow.get('st_seit') || 0;
const sofort = !K[neu] || !K[stufe];
if (neu !== stufe && !sofort && jetzt - seit < K.haltezeitMin * 60000) { neu = stufe; }
if (neu !== stufe) { flow.set('st_stufe', neu); flow.set('st_seit', jetzt); }

// Abgabe der Automatik. Nachts richtet sie sich nach dem Akkustand: sinkt er unter eine
// Schwelle, geht es eine Stufe tiefer, hinauf erst ein paar Prozent darüber.
let auto = K[neu] ? K[neu].watt : K.ersatzWatt;
if (neu === 'nacht') {
    const n = K.nacht.stufen;
    let i = stufe === 'nacht' ? flow.get('st_nachtStufe') : undefined;
    if (i === undefined || !n[i]) { i = 0; }
    while (i < n.length - 1 && soc.w < n[i].ab) { i++; }
    while (i > 0 && soc.w >= n[i - 1].ab + K.nacht.hysterese) { i--; }
    flow.set('st_nachtStufe', i);
    auto = n[i].watt;
}

// Vorgabe von Hand: gilt genau bis die Automatik die Stufe wechselt, höchstens 24 Stunden,
// und nur, solange die Regelung an ist. Laden und Sonne zählen als eine Stufe, sonst
// beendet schon eine Wolke die Vorgabe.
const phase = s => s === 'laden' || s === 'sonne' ? 'tag' : s;
let hand = flow.get('st_hand');
if (hand && (!aktiv || phase(neu) !== phase(hand.stufe) || jetzt - hand.seit > 24 * 3600000)) {
    flow.set('st_hand', null);
    hand = null;
}

const watt = Math.min(K.obergrenze, hand ? hand.watt : auto);
node.status({ fill: neu === 'ersatz' ? 'red' : (neu === 'fest' ? 'grey' : (hand ? 'yellow' : 'green')), shape: 'dot',
    text: neu + ': ' + watt + ' W' + (hand ? ' von Hand' : '') + ' (' + grund + ')' });

// Für andere Abläufe (KindleDash) sichtbar machen
global.set('abgabe', { stufe: neu, watt: watt, seit: flow.get('st_seit') || jetzt, aktiv: aktiv, zeit: jetzt,
    hand: hand ? hand.watt : null, handSeit: hand ? hand.seit : null });

// Nur schreiben, wenn sich der Sollwert ändert. Das schont den Speicher des GX.
const soll = 0 - watt; // nicht -watt, das ergäbe bei 0 W eine negative Null
if (flow.get('st_geschrieben') === soll) { return null; }
flow.set('st_geschrieben', soll);
msg.payload = soll;
return msg;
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
          "info": "Stellt den Sollwert Netz (ESS) nach Akkustand und Solarleistung. Version 3, der Akku hat Vorrang. "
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
         "outputs": 1, "noerr": 0, "initialize": "flow.set('st_geschrieben', undefined);", "finalize": "",
         "libs": [], "x": 520, "y": 280, "wires": [["stschreiben", "stdebug"]]},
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
    ]
    return k


def main(ziel):
    with open(ziel, "w", encoding="utf-8", newline="\n") as f:
        json.dump(knoten(), f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(len(knoten()), "Knoten")


if __name__ == "__main__":
    main(sys.argv[1])
