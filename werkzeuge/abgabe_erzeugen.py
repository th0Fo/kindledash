"""Erzeugt node-red/gestufte-abgabe-flow.json für Node-RED auf dem Victron GX.

Aufruf: python -I werkzeuge/abgabe_erzeugen.py node-red/gestufte-abgabe-flow.json

Der Ablauf »Gestufte Abgabe« stellt im Steckerbetrieb den ESS-Sollwert Netz
nach Akkustand und Solarleistung. Er schreibt nur diesen einen Wert und nur bei
einem Stufenwechsel. Die Schwellen stehen als Konstanten K oben im Baustein
»Stufe wählen«. Seinen Stand legt er im globalen Kontext ab (global 'abgabe'),
dort liest ihn der Ablauf KindleDash.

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
// Alle Werte hier oben anpassen, dann "Übernahme (Deploy)" klicken.
const K = {
    voll:   { ab: 95, bis: 90, watt: 600 },   // Akkustand in %: Stufe beginnt ab, endet unter
    sonne:  { ab: 300, bis: 200, watt: 500 }, // Solarleistung in W, Mittel über 5 Minuten
    normal: { watt: 300 },
    nacht:  { unter: 10, ende: 30, watt: 200 }, // Solarleistung in W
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

// Solarleistung glätten: Mittel der letzten fünf Minutenwerte
let reihe = flow.get('st_pvReihe') || [];
if (frisch(pv)) { reihe.push(pv.w); }
reihe = reihe.slice(-5);
flow.set('st_pvReihe', reihe);
const pvMittel = reihe.length ? reihe.reduce((a, b) => a + b, 0) / reihe.length : null;

let stufe = flow.get('st_stufe') || 'normal';
let neu = stufe, grund = '';
if (!aktiv) {
    neu = 'fest'; grund = 'Regelung aus';
} else if (!frisch(soc) || pvMittel === null) {
    neu = 'ersatz'; grund = 'keine Messwerte';
} else {
    const warVoll = stufe === 'voll', warSonne = stufe === 'sonne', warNacht = stufe === 'nacht';
    if (soc.w >= K.voll.ab || (warVoll && soc.w >= K.voll.bis)) { neu = 'voll'; }
    else if (pvMittel >= K.sonne.ab || (warSonne && pvMittel >= K.sonne.bis)) { neu = 'sonne'; }
    else if (pvMittel < K.nacht.unter || (warNacht && pvMittel < K.nacht.ende)) { neu = 'nacht'; }
    else { neu = 'normal'; }
    grund = 'Akku ' + Math.round(soc.w) + ' %, Solar ' + Math.round(pvMittel) + ' W';
}

// Haltezeit: Wechsel zwischen den Regelstufen erst nach Ablauf, Aus und Ersatz sofort
const seit = flow.get('st_seit') || 0;
const sofort = neu === 'fest' || neu === 'ersatz' || stufe === 'fest' || stufe === 'ersatz';
if (neu !== stufe && !sofort && jetzt - seit < K.haltezeitMin * 60000) { neu = stufe; }
if (neu !== stufe) { flow.set('st_stufe', neu); flow.set('st_seit', jetzt); }

const watt = Math.min(K.obergrenze, (K[neu] && K[neu].watt) || K.ersatzWatt);
node.status({ fill: neu === 'ersatz' ? 'red' : (neu === 'fest' ? 'grey' : 'green'), shape: 'dot',
    text: neu + ': ' + watt + ' W (' + grund + ')' });

// Für andere Abläufe (KindleDash) sichtbar machen
global.set('abgabe', { stufe: neu, watt: watt, seit: flow.get('st_seit') || jetzt, aktiv: aktiv, zeit: jetzt });

// Nur schreiben, wenn sich der Sollwert ändert. Das schont den Speicher des GX.
if (flow.get('st_geschrieben') === -watt) { return null; }
flow.set('st_geschrieben', -watt);
msg.payload = -watt;
return msg;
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
          "info": "Stellt den Sollwert Netz (ESS) nach Akkustand und Solarleistung. Schreibt nur diesen "
                  "einen Wert und nur bei einem Stufenwechsel. Werte oben im Baustein 'Stufe wählen' anpassen."}]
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
    ]
    return k


def main(ziel):
    with open(ziel, "w", encoding="utf-8", newline="\n") as f:
        json.dump(knoten(), f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(len(knoten()), "Knoten")


if __name__ == "__main__":
    main(sys.argv[1])
