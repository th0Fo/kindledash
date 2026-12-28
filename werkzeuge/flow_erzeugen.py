"""Erzeugt node-red/kindledash-flow.json für Node-RED auf dem Victron GX.

Aufruf: python -I werkzeuge/flow_erzeugen.py node-red/kindledash-flow.json

Der Ablauf liest nur. Er merkt sich die Werte der Victron-Eingänge im
Flow-Kontext und beantwortet GET /kindledash/werte mit JSON. Der Dienst auf
dem Kindle fragt das alle 30 Sekunden über https://GX:1881 ab.

Die Victron-Bausteine folgen dem Format aus den Beispielen von
node-red-contrib-victron (Dienst mit /0, wie dort; für Lese-Bausteine geht das).

Version 2 (Steckerbetrieb) bringt dazu:
- stufe, stufeW, stufeSeit, regelung aus dem Ablauf »Gestufte Abgabe«
  (global 'abgabe'), fehlen, wenn der nicht läuft
- sollW und maxW, eingestellter Sollwert Netz und Grenze der Abgabe
- verlauf: alle 5 Minuten ein Punkt [Startzeit in ms, Abgabe ins Haus in W,
  Solar in W, Stufe], Mittel aus den Minutenwerten, die letzten 24 Stunden.
  Die Tagessummen und den Tageswechsel rechnet der Kindle in seiner Ortszeit,
  dann hängt nichts an der Zeitzone von Node-RED. Nach einem Neustart von
  Node-RED fehlt der Verlauf bis dahin, der Kindle zeigt eine Lücke.

Version 3: hand und handSeit, die Vorgabe von Hand aus der Gestuften Abgabe.
Gesetzt wird sie dort (GET /kindledash/abgabe), dieser Ablauf liest weiter nur.
"""
import json
import sys

TAB = "kd0000000000tab"
VERSION = 4

# Schlüssel, D-Bus-Dienst, Pfad, Typ, Anzeigename, Knotentyp
EINGAENGE = [
    ("soc", "com.victronenergy.system/0", "/Dc/Battery/Soc", "float", "Battery State of Charge (%)", "victron-input-system"),
    ("akkuW", "com.victronenergy.system/0", "/Dc/Battery/Power", "float", "Battery Power (W)", "victron-input-system"),
    ("pvW", "com.victronenergy.system/0", "/Dc/Pv/Power", "float", "PV - DC-coupled power (W)", "victron-input-system"),
    ("hausW", "com.victronenergy.system/0", "/Ac/Consumption/L1/Power", "float", "AC Consumption L1 (W)", "victron-input-system"),
    ("netzW", "com.victronenergy.system/0", "/Ac/Grid/L1/Power", "float", "Grid L1 (W)", "victron-input-system"),
    ("netzQuelle", "com.victronenergy.system/0", "/Ac/ActiveIn/Source", "enum", "Active input source", "victron-input-system"),
    ("zustand", "com.victronenergy.system/0", "/SystemState/State", "enum", "System state", "victron-input-system"),
    ("minSoc", "com.victronenergy.settings/0", "/Settings/CGwacs/BatteryLife/MinimumSocLimit", "float",
     "ESS Minimum SoC (unless grid fails) (%)", "victron-input-settings"),
    # ab Version 2, Pfade aus der Victron-Dokumentation, an der Anlage beim Import gegenprüfen
    ("sollW", "com.victronenergy.settings/0", "/Settings/CGwacs/AcPowerSetPoint", "float",
     "ESS control loop setpoint (W)", "victron-input-settings"),
    ("maxW", "com.victronenergy.settings/0", "/Settings/CGwacs/MaxDischargePower", "float",
     "ESS max discharge power (W)", "victron-input-settings"),
]

MERKEN = "flow.set('kd_{k}', {{ w: msg.payload, t: Date.now() }});\nreturn null;"

# Wechselt die Netzquelle zwischen 240 (kein Netz) und etwas anderem, beginnt ein neuer Zeitraum
NETZ = (
    "const alt = flow.get('kd_netzQuelle');\n"
    "if (!alt || (alt.w === 240) !== (msg.payload === 240)) {\n"
    "    flow.set('kd_netzSeit', Date.now());\n"
    "}\n"
    "flow.set('kd_netzQuelle', { w: msg.payload, t: Date.now() });\n"
    "return null;"
)

# Jede Minute: Abgabe (minus Netzleistung am Stecker) und Solar in den laufenden
# 5-Minuten-Eimer, ein voller Eimer wird ein Punkt im Verlauf
VERLAUF = (
    "const jetzt = Date.now();\n"
    "const netz = flow.get('kd_netzW'), pv = flow.get('kd_pvW');\n"
    "const frisch = v => v && typeof v.w === 'number' && jetzt - v.t < 5 * 60000;\n"
    "const nr = Math.floor(jetzt / 300000);\n"
    "let e = flow.get('kd_eimer');\n"
    "if (e && e.nr !== nr) {\n"
    "    if (e.n > 0) {\n"
    "        const v = flow.get('kd_verlauf') || [];\n"
    "        v.push([e.nr * 300000, Math.round(e.abgabe / e.n), e.pn ? Math.round(e.pv / e.pn) : null, e.stufe || '']);\n"
    "        while (v.length && v[0][0] < jetzt - 24 * 3600000) { v.shift(); }\n"
    "        flow.set('kd_verlauf', v);\n"
    "    }\n"
    "    e = null;\n"
    "}\n"
    "if (!e) { e = { nr: nr, abgabe: 0, n: 0, pv: 0, pn: 0, stufe: '' }; }\n"
    "if (frisch(netz)) { e.abgabe += -netz.w; e.n++; }\n"
    "if (frisch(pv)) { e.pv += pv.w; e.pn++; }\n"
    "const a = global.get('abgabe');\n"
    "if (a && a.stufe) { e.stufe = a.stufe; }\n"
    "flow.set('kd_eimer', e);\n"
    "return null;"
)

ANTWORT = (
    "const schluessel = " + json.dumps([e[0] for e in EINGAENGE]) + ";\n"
    "const out = { kindledash: " + str(VERSION) + ", zeit: Date.now() };\n"
    "let neuste = 0;\n"
    "for (const k of schluessel) {\n"
    "    const v = flow.get('kd_' + k);\n"
    "    if (v && v.w !== null && v.w !== undefined) { out[k] = v.w; neuste = Math.max(neuste, v.t); }\n"
    "}\n"
    "// 240 heißt: kein Netz am AC-Eingang (Wechselrichterbetrieb)\n"
    "if (out.netzQuelle !== undefined) { out.netz = out.netzQuelle === 240 ? 'aus' : 'ein'; }\n"
    "out.netzSeit = flow.get('kd_netzSeit') || null;\n"
    "out.alter = neuste ? Math.round((Date.now() - neuste) / 1000) : null;\n"
    "// Stand der Gestufte Abgabe, nur wenn sie läuft\n"
    "const a = global.get('abgabe');\n"
    "if (a && a.stufe) {\n"
    "    out.stufe = a.stufe; out.stufeW = a.watt; out.stufeSeit = a.seit; out.regelung = a.aktiv;\n"
    "    // Vorgabe von Hand, ab Gestufte Abgabe Version 2, sonst null\n"
    "    out.hand = a.hand === undefined ? null : a.hand; out.handSeit = a.handSeit || null;\n"
    "    // Betriebsart und Akku voll halten, ab Gestufte Abgabe Version 4, sonst null\n"
    "    out.saison = a.saison || null; out.vollhalten = a.vollhalten === undefined ? null : a.vollhalten === true;\n"
    "}\n"
    "out.verlauf = flow.get('kd_verlauf') || [];\n"
    "msg.payload = out;\n"
    "msg.headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };\n"
    "return msg;"
)


def main(ziel):
    knoten = [{"id": TAB, "type": "tab", "label": "KindleDash", "disabled": False,
               "info": "Liefert Werte für das Kindle-Dashboard (Version %d). Liest nur, schreibt nichts an der Anlage."
                       % VERSION}]
    for i, (k, dienst, pfad, typ, name, art) in enumerate(EINGAENGE):
        ein, fn = "kd%02dein" % i, "kd%02dfn" % i
        knoten.append({
            "id": ein, "type": art, "z": TAB, "service": dienst, "path": pfad,
            "serviceObj": {"service": dienst, "name": "Venus system" if "system" in dienst else "Venus settings"},
            "pathObj": {"path": pfad, "type": typ, "name": name},
            "name": "", "onlyChanges": False, "x": 220, "y": 60 + i * 60, "wires": [[fn]],
        })
        knoten.append({
            "id": fn, "type": "function", "z": TAB, "name": "merken " + k,
            "func": NETZ if k == "netzQuelle" else MERKEN.format(k=k),
            "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [],
            "x": 560, "y": 60 + i * 60, "wires": [[]],
        })
    y = 60 + len(EINGAENGE) * 60 + 40
    knoten += [
        {"id": "kdtakt", "type": "inject", "z": TAB, "name": "jede Minute",
         "props": [{"p": "topic", "vt": "str"}], "repeat": "60", "crontab": "", "once": True, "onceDelay": "20",
         "topic": "verlauf", "x": 200, "y": y, "wires": [["kdverlauf"]]},
        {"id": "kdverlauf", "type": "function", "z": TAB, "name": "Verlauf sammeln", "func": VERLAUF,
         "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [], "x": 460, "y": y, "wires": [[]]},
        {"id": "kdhttpin", "type": "http in", "z": TAB, "name": "GET /kindledash/werte", "url": "/kindledash/werte",
         "method": "get", "upload": False, "swaggerDoc": "", "x": 200, "y": y + 60, "wires": [["kdantwort"]]},
        {"id": "kdantwort", "type": "function", "z": TAB, "name": "Werte als JSON", "func": ANTWORT,
         "outputs": 1, "noerr": 0, "initialize": "", "finalize": "", "libs": [], "x": 460, "y": y + 60,
         "wires": [["kdhttpout"]]},
        {"id": "kdhttpout", "type": "http response", "z": TAB, "name": "", "statusCode": "", "headers": {},
         "x": 680, "y": y + 60, "wires": []},
    ]
    with open(ziel, "w", encoding="utf-8", newline="\n") as f:
        json.dump(knoten, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(len(knoten), "Knoten")


if __name__ == "__main__":
    main(sys.argv[1])
