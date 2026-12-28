/*
 * KindleDash Startseite. Nur ES5: der Kindle-Browser kennt kein let,
 * keine Pfeilfunktionen, keine Template-Strings, kein Promise und kein fetch.
 */
(function () {
  "use strict";

  var AKKU_KWH = 4.8;
  var LADELEISTUNG_W = 1800;
  // Untergrenzen fürs Entladen: im Netzbetrieb hält ESS die Mindestladung (der GX
  // meldet sie, 70 % gilt nur ohne Meldung), ohne Netz läuft der Akku bis zur Abschaltung.
  var MIN_SOC_NETZ = 70;
  var MIN_SOC_AUSFALL = 10;
  // Steckerbetrieb: unter dieser Ladung stoppt die Abgabe (der GX meldet den Wert, 20 % gilt nur ohne Meldung)
  var MIN_SOC_STECKER = 20;

  // Stufen des Node-RED-Ablaufs »Gestufte Abgabe«
  var STUFEN = { voll: "Voll", laden: "Laden", sonne: "Sonne", durchleiten: "Durchleiten", netzladen: "Netzladen",
    vollhalten: "Voll halten", normal: "Normal", nacht: "Nacht", ersatz: "Ersatzwert", fest: "Regelung aus" };

  // Der Dienst auf dem Kindle (dienst.sh) legt die Werte vom GX hier ab
  var WERTE_DATEI = "file:///tmp/kindledash/werte.js";
  // Werte gelten als veraltet, wenn der Dienst so lange nichts geholt hat oder
  // der GX so lange keine neuen Messwerte hatte (Sekunden)
  var WERTE_HOECHSTALTER = 180;

  // Standort und Anlage aus dem Einrichtungsassistenten. Die Vorgaben passen zur
  // Anlage in Hamm, nur die Modulleistung ist geschätzt (Typenschild offen).
  var ANLAGE_VORGABE = {
    ort: "Hamm", region: "Nordrhein-Westfalen", lat: 51.68, lon: 7.82,
    module: 3, wp: 400, neigung: 35, richtung: "S", netzAngeschlossen: false,
    // "stecker": MultiPlus am Schuko-Stecker, gibt fest ins Haus ab; "notstrom": mit Netzzähler und Notstrombereich
    betrieb: "stecker"
  };
  var WIRKUNGSGRAD = 0.8;
  var WETTER_MINUTEN = 30;
  var anlage = null;
  var eingerichtet = false;

  // Open-Meteo zählt den Azimut von Süden: Osten -90, Westen 90
  var RICHTUNGEN = {
    N: [180, "Nord"], NO: [-135, "Nordost"], O: [-90, "Ost"], SO: [-45, "Südost"],
    S: [0, "Süd"], SW: [45, "Südwest"], W: [90, "West"], NW: [135, "Nordwest"]
  };
  function kwp(a) { return a.module * a.wp / 1000; }
  var WOCHENTAGE = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
  var MONATE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli",
    "August", "September", "Oktober", "November", "Dezember"];

  // Was gerade angezeigt wird, aus der Anlage oder aus der Demo
  var daten = { soc: 0, akkuW: 0, pvW: 0, hausW: 0, netzW: null, netz: null, netzSeit: null, minSoc: null,
    stufe: null, stufeW: null, regelung: null, verlauf: null, hand: null,
    saison: null, vollhalten: null };
  var werte = { letzte: null, letzteFrisch: 0, gx: "", fehler: "Dienst läuft nicht" };
  var demo = null;

  // Wetter und Prognose von Open-Meteo, aufbereitet von prognoseAufbereiten()
  var prognose = null;

  // WMO-Wettercodes zu Symbol und Text
  var WETTER = {
    0: ["sonne", "klar"], 1: ["sonne", "überwiegend klar"], 2: ["sonne-wolke", "teils bewölkt"],
    3: ["wolke", "bedeckt"], 45: ["nebel", "Nebel"], 48: ["nebel", "Reifnebel"],
    51: ["niesel", "leichter Niesel"], 53: ["niesel", "Niesel"], 55: ["niesel", "starker Niesel"],
    56: ["niesel", "gefrierender Niesel"], 57: ["niesel", "gefrierender Niesel"],
    61: ["regen", "leichter Regen"], 63: ["regen", "Regen"], 65: ["regen", "starker Regen"],
    66: ["regen", "gefrierender Regen"], 67: ["regen", "gefrierender Regen"],
    71: ["schnee", "leichter Schnee"], 73: ["schnee", "Schnee"], 75: ["schnee", "starker Schnee"],
    77: ["schnee", "Schneegriesel"], 80: ["regen", "Regenschauer"], 81: ["regen", "Regenschauer"],
    82: ["regen", "starke Schauer"], 85: ["schnee", "Schneeschauer"], 86: ["schnee", "Schneeschauer"],
    95: ["gewitter", "Gewitter"], 96: ["gewitter", "Gewitter mit Hagel"], 99: ["gewitter", "Gewitter mit Hagel"]
  };
  function wetterCode(c) { return WETTER[c] || ["wolke", ""]; }

  // quelle: "anlage", "demo" oder "demo-ausfall"; takt in Minuten
  // dunkel: "aus", "sonne" (von Sonnenuntergang bis Sonnenaufgang) oder "immer"
  // lichtAus: Minuten ohne Berührung, bis die Beleuchtung ausgeht (0 = nie)
  var einstellungen = { ausrichtung: "hoch", quelle: "anlage", takt: 1, dunkel: "sonne", lichtAus: 5 };
  var netzladung = false;
  var oeffneLaden = false;

  function $(id) { return document.getElementById(id); }

  function laden() {
    try {
      var s = JSON.parse(localStorage.getItem("kindledash.einstellungen") || "{}"), k;
      for (k in einstellungen) { if (einstellungen.hasOwnProperty(k) && s[k] !== undefined) { einstellungen[k] = s[k]; } }
    } catch (e) { /* ohne Speicher gelten die Vorgaben */ }
    var m = /[#&](hoch|quer-links|quer-rechts)/.exec(location.hash);
    if (m) { einstellungen.ausrichtung = m[1]; }
    // zum Testen am PC: #dunkel (immer dunkel), #hell (nie dunkel)
    if (/[#&]dunkel/.test(location.hash)) { einstellungen.dunkel = "immer"; }
    if (/[#&]hell/.test(location.hash)) { einstellungen.dunkel = "aus"; }
    // Testansichten am PC: #normal und #netzausfall zeigen die Demo, #offline die Anlage ohne Werte
    var z = /[#&](normal|netzausfall|offline|laden)/.exec(location.hash);
    if (z) {
      einstellungen.quelle = { normal: "demo", laden: "demo", netzausfall: "demo-ausfall", offline: "anlage" }[z[1]];
      oeffneLaden = z[1] === "laden";
    }

    anlage = kopie(ANLAGE_VORGABE);
    try {
      var a = JSON.parse(localStorage.getItem("kindledash.anlage") || "null");
      if (a) { anlage = kopie(a); eingerichtet = true; }
    } catch (e2) { /* Vorgaben gelten */ }
    // Anlagen von vor v1.1.0 kennen den Betrieb noch nicht, die Anlage läuft seit 20.12.2026 am Stecker
    if (anlage.betrieb !== "stecker" && anlage.betrieb !== "notstrom") { anlage.betrieb = "stecker"; }
    // zum Testen am PC: #stecker, #notstrom
    var b = /[#&](stecker|notstrom)/.exec(location.hash);
    if (b) { anlage.betrieb = b[1]; }
  }

  function stecker() { return anlage.betrieb === "stecker"; }

  function kopie(o) { return JSON.parse(JSON.stringify(o)); }

  function speichern() {
    try {
      localStorage.setItem("kindledash.einstellungen", JSON.stringify(einstellungen));
    } catch (e) { /* nicht kritisch */ }
  }

  function komma(x, stellen) { return x.toFixed(stellen).replace(".", ","); }
  function icon(name, klasse) {
    return '<svg class="i' + (klasse ? " " + klasse : "") + '"><use xlink:href="#' + name + '"/></svg>';
  }

  // "quer-rechts" und "quer-links" sagen, wo der USB-Anschluss liegt, wenn der
  // Kindle quer hängt. Anschluss rechts heißt: Inhalt im Uhrzeigersinn drehen.
  function ausrichtung() {
    return einstellungen.ausrichtung === "hoch" ? "hoch" : "quer";
  }

  function steckerGrenze() { return daten.minSoc !== null ? daten.minSoc : MIN_SOC_STECKER; }

  // Notstrom: normal, netzausfall (Netz weg, obwohl angeschlossen), insel (ohne Netzanschluss).
  // Stecker: abgabe, pausiert (Akku an der Untergrenze), getrennt (Stecker gezogen oder Netz weg).
  // Beide: offline.
  function zustand() {
    if (einstellungen.quelle === "anlage" && !werteFrisch()) { return "offline"; }
    if (stecker()) {
      if (daten.netz === "aus") { return "getrennt"; }
      var abgabe = daten.netzW !== null ? -daten.netzW : 0;
      // in der Stufe Laden sind 0 W gewollt, das ist keine Pause
      if (/^(laden|durchleiten|netzladen|vollhalten)$/.test(daten.stufe || "") && daten.hand === null) { return "abgabe"; }
      return daten.soc <= steckerGrenze() + 0.5 && abgabe < 30 ? "pausiert" : "abgabe";
    }
    if (daten.netz === "aus") { return anlage.netzAngeschlossen || einstellungen.quelle === "demo-ausfall" ? "netzausfall" : "insel"; }
    return "normal";
  }

  // --- Dunkel und Beleuchtung --------------------------------------------------

  function minutenVon(hhmm) {
    var m = /^(\d{1,2}):(\d{2})/.exec(hhmm || "");
    return m ? +m[1] * 60 + +m[2] : null;
  }

  // Dunkel von Sonnenuntergang bis Sonnenaufgang, die Zeiten kommen mit dem Wetter.
  // Ohne Wetter gilt 19 bis 7 Uhr.
  function dunkelJetzt() {
    if (einstellungen.dunkel === "immer") { return true; }
    if (einstellungen.dunkel !== "sonne") { return false; }
    var t = prognose && prognose.tage[0], auf = t ? minutenVon(t.auf) : null, unter = t ? minutenVon(t.unter) : null;
    if (auf === null || unter === null) { auf = 7 * 60; unter = 19 * 60; }
    var d = new Date(), n = d.getHours() * 60 + d.getMinutes();
    return n >= unter || n < auf;
  }

  // Die App kann das Licht nicht selbst schalten, das macht dienst.sh per lipc (Signaldatei)
  var lichtAn = true, letzteBeruehrung = new Date().getTime(), warDunkel = null;

  function lichtAusschalten() {
    if (!lichtAn) { return; }
    lichtAn = false;
    befehl("licht-aus");
  }

  function lichtEinschalten() {
    lichtAn = true;
    befehl("licht-an");
  }

  function ruhePruefen() {
    var ruhe = new Date().getTime() - letzteBeruehrung;
    if (einstellungen.lichtAus && ruhe >= einstellungen.lichtAus * 60000) { lichtAusschalten(); }
  }

  function koerperKlasse() {
    var c = [ausrichtung(), zustand()];
    if (stecker()) { c.push("stecker"); }
    var d = dunkelJetzt();
    if (d) { c.push("dunkel"); }
    // Beim Wechsel hell und dunkel bliebe sonst das alte Bild als Geist stehen
    if (warDunkel !== null && d !== warDunkel) { befehl("auffrischen"); }
    warDunkel = d;
    if (ausrichtung() === "quer" && window.innerWidth < window.innerHeight) {
      c.push("gedreht");
      c.push(einstellungen.ausrichtung === "quer-links" ? "ccw" : "cw");
    }
    if (document.querySelector(".dialog.offen")) { c.push("dialog-offen"); }
    if (as.entwurf) { c.push("assistent-offen"); }
    document.body.className = c.join(" ");
  }

  function kopf() {
    var jetzt = new Date();
    $("datum").innerHTML = WOCHENTAGE[jetzt.getDay()] + ", " + jetzt.getDate() + ". " + MONATE[jetzt.getMonth()];
    var mm = jetzt.getMinutes();
    $("uhr").innerHTML = jetzt.getHours() + ":" + (mm < 10 ? "0" : "") + mm;

    var z = zustand();
    if (z === "getrennt") {
      $("status").innerHTML = icon("stecker-aus") + "Stecker getrennt" + (daten.netzSeit ? " seit " + uhrzeit(daten.netzSeit) : "");
    } else if (z === "pausiert") {
      $("status").innerHTML = icon("stecker") + "Abgabe pausiert";
    } else if (z === "abgabe") {
      // ohne den Ablauf »Gestufte Abgabe« (oder mit dem Ablauf Version 1) fehlt die Stufe
      $("status").innerHTML = icon("stecker") + steckerStatus();
    } else if (z === "netzausfall") {
      $("status").innerHTML = icon("stecker-aus") + "Stromausfall" + (daten.netzSeit ? " seit " + uhrzeit(daten.netzSeit) : "");
    } else if (z === "insel") {
      $("status").innerHTML = icon("stecker-aus") + "ohne Stromnetz";
    } else if (z === "offline") {
      $("status").innerHTML = icon("wlan-aus") + "keine Verbindung";
    } else {
      $("status").innerHTML = icon("stecker") + "Stromnetz verbunden";
    }
    $("laden-knopf").className = "knopf-icon" + (netzladung ? " aktiv" : "");
  }

  // Kopfzeile im Steckerbetrieb: Betriebsart und Stufe
  function steckerStatus() {
    if (daten.hand !== null) { return "Von Hand: " + daten.hand + " W"; }
    if (!daten.stufe) { return "Abgabe ins Haus"; }
    if (daten.stufe === "netzladen") { return "Winter, lädt aus dem Netz"; }
    if (daten.stufe === "vollhalten") { return "Winter, Akku bleibt voll"; }
    if (daten.stufe === "durchleiten") {
      // mehr als die Sonne hergibt: der Akku baut einen Überschuss ab
      return daten.stufeW > daten.pvW * 0.9 + 40 ? "Winter, Akku gibt " + daten.stufeW + " W ab" :
        "Winter, leitet " + (daten.stufeW || 0) + " W durch";
    }
    return (daten.saison === "sommer" ? "Sommer, " : "Stufe ") + (STUFEN[daten.stufe] || daten.stufe) +
      (daten.stufeW !== null ? ", " + daten.stufeW + " W" : "");
  }

  function uhrzeit(ms) {
    var d = new Date(ms), m = d.getMinutes();
    return d.getHours() + ":" + (m < 10 ? "0" : "") + m;
  }

  // --- Anlagenwerte vom Dienst -----------------------------------------------

  function werteFrisch() {
    var w = werte.letzte;
    if (!w || !w.ok) { return false; }
    if (new Date().getTime() / 1000 - w.geholt > WERTE_HOECHSTALTER) { return false; }
    return !(w.daten.alter !== null && w.daten.alter > WERTE_HOECHSTALTER);
  }

  // dienst.sh schreibt kindledashWerte({...}) in eine Datei, die hier als Skript geladen wird
  window.kindledashWerte = function (w) {
    werte.letzte = w;
    werte.gx = w.gx || "";
    werte.fehler = w.ok ? "" : (w.fehler || "");
    if (werteFrisch()) {
      werte.letzteFrisch = new Date().getTime();
      if (w.daten.netz === "ein" && !anlage.netzAngeschlossen) {
        // einmal Netz gesehen heißt: die Anlage ist angeschlossen
        anlage.netzAngeschlossen = true;
        anlageSpeichern();
      }
    }
  };

  function werteHolen(weiter) {
    var alt = $("werte-skript"), s = document.createElement("script");
    if (alt) { alt.parentNode.removeChild(alt); }
    s.id = "werte-skript";
    s.src = WERTE_DATEI + "?t=" + new Date().getTime();
    s.onload = weiter;
    s.onerror = function () { werte.letzte = null; werte.fehler = "Dienst läuft nicht"; weiter(); };
    document.body.appendChild(s);
  }

  function anlageWerte() {
    var w = werte.letzte && werte.letzte.ok ? werte.letzte.daten : null;
    if (!w) { return; }
    daten.soc = Math.round(w.soc || 0);
    daten.akkuW = Math.round(w.akkuW || 0);
    daten.pvW = Math.max(0, Math.round(w.pvW || 0));
    daten.hausW = Math.max(0, Math.round(w.hausW || 0));
    daten.netz = w.netz || null;
    daten.netzSeit = w.netzSeit || null;
    daten.minSoc = typeof w.minSoc === "number" ? w.minSoc : null;
    // ab Ablauf Version 2, sonst leer
    daten.netzW = typeof w.netzW === "number" ? Math.round(w.netzW) : null;
    daten.stufe = w.stufe || null;
    daten.stufeW = typeof w.stufeW === "number" ? Math.round(w.stufeW) : null;
    daten.regelung = typeof w.regelung === "boolean" ? w.regelung : null;
    daten.verlauf = w.verlauf && w.verlauf.length !== undefined ? w.verlauf : null;
    daten.hand = typeof w.hand === "number" ? Math.round(w.hand) : null;
    // ab Gestufte Abgabe Version 4 und KindleDash-Ablauf Version 4
    daten.saison = w.saison === "sommer" || w.saison === "winter" ? w.saison : null;
    daten.vollhalten = typeof w.vollhalten === "boolean" ? w.vollhalten : null;
    vollMerken();
  }

  // Ein Akku, der lange nicht voll war, zeigt seinen Ladestand ungenau. Wann er zuletzt voll war,
  // merkt sich der Kindle; ohne Eintrag zählt er ab dem ersten Wert.
  function vollMerken() {
    var jetzt = new Date().getTime(), alt;
    try {
      alt = +localStorage.getItem("kindledash.zuletztVoll") || 0;
      if (daten.soc >= 99 || !alt) { localStorage.setItem("kindledash.zuletztVoll", String(jetzt)); }
    } catch (e) { /* nicht kritisch */ }
  }

  function tageNichtVoll() {
    if (einstellungen.quelle !== "anlage") { return 0; }
    var t = 0;
    try { t = +localStorage.getItem("kindledash.zuletztVoll") || 0; } catch (e) { return 0; }
    return t ? Math.floor((new Date().getTime() - t) / 86400000) : 0;
  }

  // --- Demo ------------------------------------------------------------------
  // Ein glaubwürdiger Tag: die Sonne folgt der echten Prognose, der Haushalt
  // schwankt mit gelegentlichen Spitzen, der Akku gleicht aus.

  // zufall zwischen 0 und 1, ohne Angabe echter Zufall
  function demoSonne(jetzt, zufall) {
    var h = jetzt.getHours() + jetzt.getMinutes() / 60, w;
    if (prognose) {
      var st = prognose.tage[0].stunden, a = Math.floor(h + 0.5), f = h + 0.5 - a;
      w = (st[a] || 0) * (1 - f) + (st[a + 1] || 0) * f;
    } else {
      w = 600 * Math.exp(-Math.pow(h - 13, 2) / 8);
    }
    return Math.max(0, Math.round(w * (0.85 + (zufall === undefined ? Math.random() : zufall) * 0.2)));
  }

  // fester Zufall je Schritt, damit der Verlauf bei jedem Takt gleich bleibt
  function demoZufall(i) {
    var r = Math.sin(i * 12.9898 + 4.1414) * 43758.5453;
    return r - Math.floor(r);
  }

  // Steckerbetrieb: der Tag ab Mitternacht in 5-Minuten-Schritten nach den Regeln der Gestuften Abgabe
  function demoSteckerTag(jetzt, getrennt, winter, vollSeit) {
    var mitternacht = new Date(jetzt.getFullYear(), jetzt.getMonth(), jetzt.getDate()).getTime();
    var WATT = { voll: 600, sonne: 300, laden: 0 }, watt = 0;
    var soc = winter ? 24 : 88, stufe = winter ? "durchleiten" : "nacht", seit = mitternacht, netzSeit = jetzt.getTime() - 35 * 60000;
    var dl = 0, abbau = false;
    var verlauf = [], t, i = 0, pv = 0, abgabe = 0, akku = 0, neu, pause = false;
    for (t = mitternacht; t <= jetzt.getTime(); t += 300000, i++) {
      pv = demoSonne(new Date(t + 150000), demoZufall(i));
      if (vollSeit && t >= vollSeit) { neu = soc >= 99 ? "vollhalten" : "netzladen"; }
      else if (winter) { neu = "durchleiten"; }
      else if (pv < 10 || (stufe === "nacht" && pv < 30)) { neu = "nacht"; }
      else if (soc >= 95 || (stufe === "voll" && soc >= 90)) { neu = "voll"; }
      else if (pv >= 800 || (stufe === "sonne" && pv >= 600)) { neu = "sonne"; }
      else { neu = "laden"; }
      if (neu !== stufe) { stufe = neu; seit = t; }
      // wie ESS: an der Untergrenze Pause, weiter erst ein paar Prozent darüber
      if (soc <= MIN_SOC_STECKER) { pause = true; } else if (soc >= MIN_SOC_STECKER + 3) { pause = false; }
      watt = stufe === "nacht" ? (soc >= 70 ? 400 : (soc >= 45 ? 300 : 200)) : (WATT[stufe] || 0);
      if (stufe === "durchleiten") {
        // wie auf dem GX: Solar mal 0,9 minus 15 W in 50-W-Schritten, ein Überschuss im Akku geht mit 200 W ab
        var roh = Math.max(0, Math.min(600, pv * 0.9 - 15));
        if (Math.abs(roh - dl) >= 35) { dl = Math.round(roh / 50) * 50; }
        if (soc > MIN_SOC_STECKER + 5) { abbau = true; } else if (soc <= MIN_SOC_STECKER + 2) { abbau = false; }
        watt = abbau ? Math.max(dl, 200) : dl;
      }
      abgabe = pause && stufe !== "durchleiten" ? 0 : watt;
      // an der Mindestladung leitet ESS nur noch durch, was die Sonne liefert
      if (pause && stufe === "durchleiten") { abgabe = Math.min(watt, Math.max(0, Math.round(pv - 15))); }
      if (getrennt && t >= netzSeit) { abgabe = 0; }
      akku = pv - abgabe - 15;
      // Akku voll halten: lädt mit rund 700 W aus dem Netz, voll hält er nur
      if (stufe === "netzladen") { akku = 700; abgabe = -(700 - pv + 15); }
      if (stufe === "vollhalten") { akku = 0; abgabe = Math.min(0, pv - 15); }
      if (akku > 0 && soc >= 100) { akku = 0; }
      soc = Math.max(0, Math.min(100, soc + akku * (5 / 60) / (AKKU_KWH * 1000) * 100));
      verlauf.push([t, abgabe, pv, stufe]);
    }
    return { soc: soc, stufe: stufe, watt: watt, pause: pause, seit: seit, abgabe: abgabe, pv: pv, akku: akku, verlauf: verlauf, netzSeit: netzSeit };
  }

  function demoSchritt() {
    var jetzt = new Date(), ausfall = einstellungen.quelle === "demo-ausfall";
    if (stecker()) {
      var winter = demoBetrieb !== "sommer";
      var tag = demoSteckerTag(jetzt, ausfall, winter, demoBetrieb === "voll" ? demoVollSeit : 0);
      daten.soc = Math.round(tag.soc);
      daten.akkuW = Math.round(tag.akku);
      daten.pvW = tag.pv;
      daten.hausW = 13;
      daten.netzW = -tag.abgabe;
      daten.netz = ausfall ? "aus" : "ein";
      daten.netzSeit = ausfall ? tag.netzSeit : null;
      daten.minSoc = MIN_SOC_STECKER;
      daten.stufe = tag.stufe;
      daten.stufeW = tag.watt;
      daten.regelung = true;
      daten.verlauf = tag.verlauf;
      daten.saison = winter ? "winter" : "sommer";
      daten.vollhalten = demoBetrieb === "voll";
      // Vorgabe von Hand in der Demo: gilt wie auf dem GX bis zum nächsten Stufenwechsel
      if (demoHand && stufenPhase(demoHand.stufe) !== stufenPhase(tag.stufe)) { demoHand = null; }
      daten.hand = demoHand ? demoHand.watt : null;
      // an der Mindestladung pausiert ESS die Abgabe auch bei einer Vorgabe von Hand
      if (demoHand && !ausfall && !tag.pause) {
        daten.netzW = -demoHand.watt;
        daten.akkuW = Math.round(tag.pv - demoHand.watt - 15);
      }
      return;
    }
    if (!demo || demo.ausfall !== ausfall) {
      demo = { soc: 78, zeit: jetzt.getTime(), ausfall: ausfall, seit: jetzt.getTime() - 35 * 60000 };
    }
    var stunden = Math.min(0.5, (jetzt.getTime() - demo.zeit) / 3600000);
    demo.zeit = jetzt.getTime();
    var h = jetzt.getHours();
    var haus = 180 + (h >= 6 && h <= 22 ? 140 : 0) + Math.round(Math.random() * 90);
    if (Math.random() < 0.08) { haus += 1200 + Math.round(Math.random() * 800); }
    var pv = demoSonne(jetzt), akku = pv - haus, grenze = ausfall ? MIN_SOC_AUSFALL : MIN_SOC_NETZ;
    if (netzladung && !ausfall) { akku = LADELEISTUNG_W; }
    if (akku > 0 && demo.soc >= 100) { akku = 0; pv = Math.min(pv, haus); }
    if (akku < 0 && demo.soc <= grenze && !ausfall) { akku = 0; }
    demo.soc = Math.max(0, Math.min(100, demo.soc + akku * stunden / (AKKU_KWH * 1000) * 100));
    if (netzladung && demo.soc >= 100) { netzladung = false; }
    daten.soc = Math.round(demo.soc);
    daten.akkuW = Math.round(akku);
    daten.pvW = pv;
    daten.hausW = haus;
    daten.netz = ausfall ? "aus" : "ein";
    daten.netzSeit = ausfall ? demo.seit : null;
    daten.minSoc = MIN_SOC_NETZ;
    daten.netzW = null;
    daten.stufe = null;
    daten.stufeW = null;
    daten.regelung = null;
    daten.verlauf = null;
    daten.hand = null;
    daten.saison = null;
    daten.vollhalten = null;
  }

  // --- Abgabe von Hand (Steckerbetrieb) ----------------------------------------
  // Die Vorgabe geht über den Dienst an die Gestufte Abgabe auf dem GX und gilt dort bis
  // zum nächsten Stufenwechsel der Automatik. Die Demo spielt das nur nach.

  var demoHand = null, abgabeWahl = null, abgabeWarten = null, betriebWahl = null;
  // Betriebsart der Demo: #sommer, #winter, sonst der Monat wie auf dem GX (November bis Februar Winter)
  var demoBetrieb = /[#&]sommer/.test(location.hash) ? "sommer" : (/[#&]winter/.test(location.hash) ? "winter" :
    ([10, 11, 0, 1].indexOf(new Date().getMonth()) >= 0 ? "winter" : "sommer"));
  // Testansicht #netzladen: Akku wird seit drei Stunden aus dem Netz geladen
  var demoVollSeit = /[#&]netzladen/.test(location.hash) ? Math.floor(new Date().getTime() / 300000 - 36) * 300000 : 0;
  if (demoVollSeit) { demoBetrieb = "voll"; }

  function betriebJetzt() {
    if (!daten.saison) { return null; }
    return daten.saison === "winter" && daten.vollhalten ? "voll" : daten.saison;
  }

  // Laden und Sonne zählen für die Vorgabe als eine Stufe, sonst beendet schon eine Wolke sie
  function stufenPhase(s) { return s === "laden" || s === "sonne" ? "tag" : s; }

  function stufeText() {
    return daten.stufe ? "Stufe " + (STUFEN[daten.stufe] || daten.stufe) +
      (daten.stufeW !== null && daten.hand === null ? ", " + daten.stufeW + " W" : "") : "";
  }

  function dialogAbgabe(meldung) {
    var s = stufeText(), kinder = $("abgabe-wahl").getElementsByTagName("div"), i, tage = tageNichtVoll();
    var b = betriebWahl || betriebJetzt(), voll = b === "voll";
    $("abgabe-text").innerHTML = voll ? (daten.vollhalten ? steckerStatus() + "." : "Lädt den Akku aus dem Netz voll und hält ihn voll, bis du wieder Winter wählst.") :
      (daten.hand !== null ?
        "Von Hand: " + daten.hand + " W. Beim nächsten Stufenwechsel übernimmt wieder die Automatik" + (s ? ", jetzt " + s : "") + "." :
        (s ? "Automatik: " + steckerStatus() + ". " : "") + "Eine Vorgabe gilt bis zum nächsten Stufenwechsel.") +
      (tage >= 30 && !daten.vollhalten ? " Der Akku war seit " + tage + " Tagen nicht voll, einmal voll laden ist empfohlen." : "");
    // Betriebsart erst ab Gestufte Abgabe Version 4
    kinder = $("betrieb-wahl").getElementsByTagName("div");
    for (i = 0; i < kinder.length; i++) { kinder[i].className = (kinder[i].getAttribute("data-betrieb") === b ? "an" : "") + (i === 2 ? " zwei" : ""); }
    $("betrieb-wahl").className = "segment betrieb-wahl" + (b ? "" : " weg");
    // eine Vorgabe von Hand gibt es nicht, solange der Akku voll gehalten wird
    kinder = $("abgabe-wahl").getElementsByTagName("div");
    var zeige = abgabeWahl !== null ? abgabeWahl : (daten.hand !== null ? daten.hand : daten.stufeW);
    for (i = 0; i < kinder.length; i++) { kinder[i].className = +kinder[i].getAttribute("data-abgabe") === zeige ? "an" : ""; }
    $("abgabe-wahl").className = "segment wahl" + (voll ? " weg" : "");
    $("abgabe-einheit").className = "wahl-einheit" + (voll ? " weg" : "");
    $("abgabe-status").innerHTML = meldung || "";
    $("abgabe-auto").className = "knopf" + (daten.hand !== null && !voll ? "" : " weg");
  }

  // Was »Übernehmen« schickt: zuerst die Betriebsart, dann die Vorgabe von Hand, nur was geändert wurde
  function abgabeUebernehmen() {
    var jetzt = betriebJetzt(), b = betriebWahl && betriebWahl !== jetzt ? betriebWahl : null;
    var w = abgabeWahl !== null && (betriebWahl || jetzt) !== "voll" ? abgabeWahl : null;
    if (b === null && w === null) { schliesseAlle(); return; }
    if (einstellungen.quelle !== "anlage") {
      if (b) {
        demoBetrieb = b;
        demoVollSeit = b === "voll" ? Math.floor(new Date().getTime() / 300000) * 300000 : 0;
        demoHand = null;
        demoSchritt();
      }
      // die Vorgabe gilt ab der Stufe, die nach dem Wechsel der Betriebsart gilt
      if (w !== null) { demoHand = { watt: w, stufe: daten.stufe }; }
      schliesseAlle();
      demoSchritt();
      alles();
      return;
    }
    // von »voll halten« auf Winter heißt nur: Vollhalten aus, sonst die gewählte Betriebsart
    if (b) { befehl(b === "winter" && jetzt === "voll" ? "vollhalten-aus" : "betrieb-" + b); }
    if (w !== null) { befehl("abgabe-" + w); }
    warteAufGx(function () {
      return (b === null || betriebJetzt() === b) && (w === null || daten.hand === w);
    });
  }

  // »Automatik«: hebt die Vorgabe von Hand auf
  function abgabeAutomatik() {
    if (einstellungen.quelle !== "anlage") {
      demoHand = null;
      schliesseAlle();
      demoSchritt();
      alles();
      return;
    }
    befehl("abgabe-auto");
    warteAufGx(function () { return daten.hand === null; });
  }

  // der Dienst holt nach dem Befehl gleich frische Werte, die App fragt alle zwei Sekunden nach
  function warteAufGx(bestaetigt) {
    dialogAbgabe("Wird an den GX übertragen");
    var versuche = 0;
    if (abgabeWarten) { clearInterval(abgabeWarten); }
    abgabeWarten = setInterval(function () {
      versuche++;
      werteHolen(function () {
        anlageWerte();
        if (bestaetigt()) {
          clearInterval(abgabeWarten); abgabeWarten = null;
          schliesseAlle();
          alles();
        } else if (versuche >= 8) {
          clearInterval(abgabeWarten); abgabeWarten = null;
          dialogAbgabe("Keine Bestätigung vom GX");
        }
      });
    }, 2000);
  }

  // Ein Takt: neue Werte holen (Anlage) oder weiterrechnen (Demo), dann zeichnen
  var startVersuche = 0;
  function takt() {
    // auch in der Demo holen, die Datei trägt Version und Update-Stand
    werteHolen(function () {
      if (einstellungen.quelle === "anlage") { anlageWerte(); } else { demoSchritt(); }
      alles();
      updateErgebnisMelden();
      // direkt nach dem Start kann der Dienst noch fehlen, dann gleich nochmal statt erst im nächsten Takt
      if (!werte.letzte && startVersuche < 10) { startVersuche++; setTimeout(takt, 3000); }
      if ($("dialog-einstellungen").className.indexOf("offen") >= 0) { versionKnopf(); }
      if ($("dialog-update").className.indexOf("offen") >= 0) { dialogUpdate(); }
    });
  }

  // --- Updates ----------------------------------------------------------------
  // Der Dienst prüft alle sechs Stunden GitHub und meldet Version und Update in werte.js.
  // Anfragen an den Kindle selbst sperrt der Browser. Ein Befehl ist deshalb das Laden
  // einer Signaldatei, den Lesezugriff bemerkt dienst.sh.

  var BEFEHL_ORDNER = "file:///tmp/kindledash/befehl/";
  var UPDATE_DATEI = "file:///tmp/kindledash/update.js";
  var updateGestartet = false;
  window.kindledashBefehl = function () { /* nur das Lesen zählt */ };
  window.kindledashUpdate = function (s) {
    if (werte.letzte) { werte.letzte.update = s; }
    if ($("dialog-update").className.indexOf("offen") >= 0) { dialogUpdate(); }
  };

  function skriptLaden(id, url, weiter) {
    var alt = $(id), s = document.createElement("script");
    if (alt) { alt.parentNode.removeChild(alt); }
    s.id = id;
    s.src = url + "?t=" + new Date().getTime();
    s.onload = function () { if (weiter) { weiter(true); } };
    s.onerror = function () { if (weiter) { weiter(false); } };
    document.body.appendChild(s);
  }

  function stand() {
    var w = werte.letzte;
    return w ? { version: w.version || "", neu: w.neu || "", update: w.update || "" } : null;
  }

  function updateDa() {
    var s = stand();
    return !!(s && s.neu && s.neu !== s.version);
  }

  // je Befehl ein eigenes Skript-Element, sonst bricht ein schneller zweiter Befehl den ersten ab
  function befehl(name, weiter) {
    skriptLaden("befehl-" + name, BEFEHL_ORDNER + name + ".js", weiter);
  }

  function versionKnopf() {
    var s = stand(), k = $("version-knopf");
    if (!s) { k.innerHTML = ""; return; }
    if (updateDa()) {
      k.innerHTML = "Update auf " + esc(s.neu);
      k.className = "version neu";
    } else {
      k.innerHTML = s.update === "laeuft: pruefe" ? "wird geprüft" : "Version " + esc(s.version || "unbekannt");
      k.className = "version";
    }
  }

  // Update-Stand aus dem Dienst lesen. Neues Format: laeuft|50|Text, fertig|v1.0.2|Sekunden,
  // fehler|Text. Ältere Fassungen schrieben "laeuft: lade", "fertig: v1.0.1", "fehler: Text".
  function updateZustand() {
    var u = (stand() || {}).update || "", t = u.split("|"), m;
    if (t.length > 1) {
      if (t[0] === "laeuft") { return { art: "laeuft", prozent: +t[1] || 0, text: t[2] || "" }; }
      if (t[0] === "fertig") { return { art: "fertig", version: t[1], zeit: +t[2] || 0 }; }
      if (t[0] === "fehler") { return { art: "fehler", text: t[1] }; }
    }
    m = /^(laeuft|fertig|fehler): ?(.*)$/.exec(u);
    if (m) { return { art: m[1], prozent: 50, text: m[2], version: m[2], zeit: 0 }; }
    return { art: u ? "geprueft" : "" };
  }

  var updateAbfrage = null, updateStartZeit = 0, updateErgebnis = false;

  // Während des Updates den Stand jede Sekunde aus update.js lesen,
  // werte.js wird nur alle 30 Sekunden neu geschrieben
  function updateVerfolgen() {
    if (updateAbfrage) { return; }
    updateAbfrage = setInterval(function () { skriptLaden("update-skript", UPDATE_DATEI); }, 1000);
  }

  function updateNichtVerfolgen() {
    if (updateAbfrage) { clearInterval(updateAbfrage); updateAbfrage = null; }
  }

  function dialogUpdate() {
    var s = stand() || { version: "", neu: "", update: "" }, z = updateZustand(), t, prozent = -1, schrittText = "";
    var start = $("update-start"), schliessen = $("update-schliessen");
    var laeuft = z.art === "laeuft" || (updateGestartet && z.art !== "fehler");
    // kommt nach 30 Sekunden keine Meldung vom Dienst, hat der Start nicht geklappt
    if (updateGestartet && z.art !== "laeuft" && z.art !== "fehler" && new Date().getTime() - updateStartZeit > 30000) {
      z = { art: "fehler", text: "der Dienst hat das Update nicht gestartet" };
      laeuft = false;
    }
    if (updateErgebnis) {
      t = "Update installiert. Jetzt läuft Version " + esc(s.version) + ".";
      prozent = 100; schrittText = "Fertig";
    } else if (laeuft) {
      t = "Das Update wird installiert. Das Dashboard startet danach von selbst neu, das dauert etwa eine halbe Minute.";
      prozent = z.art === "laeuft" ? z.prozent : 1;
      schrittText = z.art === "laeuft" ? z.text : "Starte das Update";
    } else if (z.art === "fehler") {
      t = "Das Update hat nicht geklappt: " + esc(z.text) + ". Version " + esc(s.version) + " läuft weiter.";
    } else if (!updateDa()) {
      t = "Kein Update verfügbar. Installiert ist " + esc(s.version || "eine unbekannte Version") + ".";
    } else {
      t = "Version " + esc(s.neu) + " ist verfügbar, installiert ist " + esc(s.version) +
        ". Das Dashboard lädt sie von GitHub und startet danach neu. Die Einstellungen bleiben erhalten.";
    }
    $("update-text").innerHTML = t;
    $("update-fortschritt").className = prozent >= 0 ? "an" : "";
    if (prozent >= 0) {
      $("update-balken").style.width = Math.max(0, Math.min(100, prozent)) + "%";
      $("update-prozent").innerHTML = Math.round(prozent) + " %";
      $("update-schritt").innerHTML = esc(schrittText);
    }
    if (laeuft) { updateVerfolgen(); } else { updateNichtVerfolgen(); }
    if (z.art === "fehler") { updateGestartet = false; }
    // während des Updates gibt es nichts zu tun, danach nur noch OK
    start.className = "knopf primaer" + (laeuft ? " weg" : (updateErgebnis || !updateDa() ? " weg" : ""));
    start.innerHTML = z.art === "fehler" ? "Nochmal versuchen" : "Installieren";
    schliessen.innerHTML = laeuft ? "Ausblenden" : (updateErgebnis || !updateDa() ? "OK" : "Abbrechen");
    schliessen.className = "knopf" + (updateErgebnis || (!laeuft && !updateDa()) ? " primaer" : "");
  }

  // Nach dem Neustart durch ein Update einmal melden, dass es geklappt hat
  function updateErgebnisMelden() {
    var z = updateZustand(), schluessel;
    if (updateErgebnis || z.art !== "fertig" || !z.zeit) { return; }
    if (new Date().getTime() / 1000 - z.zeit > 600) { return; }
    schluessel = z.version + "|" + z.zeit;
    try {
      if (localStorage.getItem("kindledash.updateGemeldet") === schluessel) { return; }
      localStorage.setItem("kindledash.updateGemeldet", schluessel);
    } catch (e) { /* dann eben jedes Mal in den zehn Minuten */ }
    // oeffne() schließt vorher alles und setzt dabei updateErgebnis zurück, also erst danach setzen
    oeffne("dialog-update");
    updateErgebnis = true;
    dialogUpdate();
  }

  var taktUhr = null;
  function taktStarten() {
    if (taktUhr) { clearInterval(taktUhr); }
    taktUhr = setInterval(takt, einstellungen.takt * 60000);
  }

  // Grob reicht: ab 2 Stunden ganze Stunden, darunter Minuten in Zehnern
  function dauer(stunden) {
    if (stunden > 48) { return "über 2 Tage"; }
    if (stunden >= 2) { return Math.round(stunden) + " Std"; }
    return Math.max(10, Math.round(stunden * 6) * 10) + " Min";
  }

  // Wie lange reicht der Akku, oder wann ist er voll
  function restzeit() {
    var w = daten.akkuW, kwh;
    if (stecker()) {
      var unten = steckerGrenze();
      if (zustand() === "pausiert") { return "Abgabe pausiert bei " + Math.round(unten) + " %"; }
      if (daten.stufe === "vollhalten") { return "wird voll gehalten"; }
      if (tageNichtVoll() >= 30 && !(w > 30)) { return "seit " + tageNichtVoll() + " Tagen nicht voll"; }
      if (w > 30 && daten.soc < 100) { return "voll in etwa " + dauer((100 - daten.soc) / 100 * AKKU_KWH * 1000 / w); }
      // ohne Netz am Stecker gibt der Akku nichts ab, eine Reichweite gibt es dann nicht
      if (w < -30 && daten.netz !== "aus") {
        kwh = (daten.soc - unten) / 100 * AKKU_KWH;
        return kwh > 0 ? "noch etwa " + dauer(kwh * 1000 / -w) + " bis " + Math.round(unten) + " %" : "";
      }
      return "";
    }
    if (netzladung) {
      kwh = (100 - daten.soc) / 100 * AKKU_KWH;
      return kwh > 0 ? "voll in etwa " + dauer(kwh * 1000 / LADELEISTUNG_W) : "";
    }
    if (w > 30 && daten.soc < 100) {
      kwh = (100 - daten.soc) / 100 * AKKU_KWH;
      return "voll in etwa " + dauer(kwh * 1000 / w);
    }
    if (w < -30) {
      var grenze = daten.netz === "aus" ? MIN_SOC_AUSFALL : (daten.minSoc !== null ? daten.minSoc : MIN_SOC_NETZ);
      kwh = (daten.soc - grenze) / 100 * AKKU_KWH;
      if (kwh <= 0) { return "Reserve erreicht"; }
      return "noch etwa " + dauer(kwh * 1000 / -w);
    }
    return "";
  }

  function hauptwerte() {
    $("soc").innerHTML = daten.soc + "<span>%</span>";
    var zellen = "", i, voll = daten.soc / 10;
    for (i = 0; i < 10; i++) {
      zellen += "<i class=\"" + (i + 1 <= voll ? "voll" : (i < voll ? "halb" : "")) + "\"></i>";
    }
    $("zellen").innerHTML = zellen;
    if (netzladung) {
      $("richtung").innerHTML = icon("pfeil-hoch") + "lädt aus dem Netz";
    } else if (daten.akkuW >= 0) {
      $("richtung").innerHTML = icon("pfeil-hoch") + "lädt mit " + daten.akkuW + " W";
    } else {
      $("richtung").innerHTML = icon("pfeil-runter") + "entlädt mit " + (-daten.akkuW) + " W";
    }
    $("restzeit").innerHTML = restzeit();
    // ab vier Stellen kleiner setzen, damit nichts über den Rand läuft
    $("pv").innerHTML = daten.pvW + "<span>W</span>";
    $("pv").className = "wert" + (daten.pvW >= 1000 ? " lang" : "");
    if (stecker()) {
      // Ohne Netzzähler kennt der GX den Hausverbrauch nicht. Statt dessen die Leistung am Stecker,
      // negativ heißt Abgabe ins Haus. Mit dem Ablauf Version 1 fehlt sie, dann bleibt die Kachel leer.
      var n = daten.netzW, bezug = n !== null && n > 20;
      $("haus-label").innerHTML = bezug ? "Lädt aus dem Netz" : "Abgabe ins Haus";
      $("haus").innerHTML = n === null ? "" : (bezug ? n : Math.max(0, -n)) + "<span>W</span>";
      $("haus").className = "wert" + (n !== null && Math.abs(n) >= 1000 ? " lang" : "");
      // dass der Stecker getrennt ist, steht schon in der Kopfzeile
      $("haus-zusatz").innerHTML = "";
    } else {
      $("haus-label").innerHTML = "Verbrauch Haus";
      $("haus").innerHTML = daten.hausW + "<span>W</span>";
      $("haus").className = "wert" + (daten.hausW >= 1000 ? " lang" : "");
      $("haus-zusatz").innerHTML = "";
    }
    var grund = werte.fehler === "startet" || (!werte.letzte && startVersuche < 10) ? "Verbindung wird aufgebaut" :
      werte.fehler === "kein GX gefunden" ? "Kein GX im WLAN gefunden" :
      (werte.fehler === "Dienst läuft nicht" ? "Der Dienst auf dem Kindle läuft nicht" :
        (werte.gx ? "GX " + werte.gx + " antwortet nicht" : ""));
    $("letzte-werte").innerHTML = (werte.letzteFrisch ? "letzte Werte um " + uhrzeit(werte.letzteFrisch) + "<br>" : "") + grund;
  }

  // --- Wetter und Prognose ---------------------------------------------------

  function wetterUrl() {
    return "https://api.open-meteo.com/v1/forecast?latitude=" + anlage.lat + "&longitude=" + anlage.lon +
      "&current=temperature_2m,weather_code" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset" +
      "&hourly=global_tilted_irradiance&tilt=" + anlage.neigung + "&azimuth=" + RICHTUNGEN[anlage.richtung][0] +
      "&timezone=Europe%2FBerlin&forecast_days=7";
  }

  // Erzeugung je Stunde in W: Einstrahlung auf die Modulfläche mal Leistung mal Verluste
  function watt(gti) { return kwp(anlage) * gti * WIRKUNGSGRAD; }

  function prognoseAufbereiten(r) {
    var tage = [], stunden = {}, i, datum, stunde;
    for (i = 0; i < r.hourly.time.length; i++) {
      datum = r.hourly.time[i].substr(0, 10);
      stunde = parseInt(r.hourly.time[i].substr(11, 2), 10);
      if (!stunden[datum]) { stunden[datum] = []; }
      stunden[datum][stunde] = watt(r.hourly.global_tilted_irradiance[i] || 0);
    }
    for (i = 0; i < r.daily.time.length; i++) {
      datum = r.daily.time[i];
      var summe = 0, s, w = stunden[datum] || [];
      for (s = 0; s < w.length; s++) { summe += w[s] || 0; }
      tage.push({
        datum: datum,
        code: r.daily.weather_code[i],
        max: Math.round(r.daily.temperature_2m_max[i]),
        min: Math.round(r.daily.temperature_2m_min[i]),
        regen: r.daily.precipitation_probability_max[i],
        // "2026-10-27T07:19" wird zu "07:19"
        auf: r.daily.sunrise ? String(r.daily.sunrise[i]).substr(11, 5) : "",
        unter: r.daily.sunset ? String(r.daily.sunset[i]).substr(11, 5) : "",
        kwh: summe / 1000,
        stunden: w
      });
    }
    return {
      geholt: new Date().getTime(),
      schluessel: wetterUrl(),
      temp: Math.round(r.current.temperature_2m),
      code: r.current.weather_code,
      tage: tage
    };
  }

  function wetterHolen() {
    var x = new XMLHttpRequest();
    x.open("GET", wetterUrl(), true);
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      if (x.status === 200) {
        try {
          prognose = prognoseAufbereiten(JSON.parse(x.responseText));
          localStorage.setItem("kindledash.prognose", JSON.stringify(prognose));
        } catch (e) { /* alte Prognose bleibt stehen */ }
        wetter(); kurve(); tagesverlauf(); woche();
      }
    };
    x.send();
  }

  function wetterAusSpeicher() {
    try {
      var p = JSON.parse(localStorage.getItem("kindledash.prognose") || "null");
      // älter als 12 Stunden zeigen wir nicht mehr
      if (p && p.schluessel === wetterUrl() && new Date().getTime() - p.geholt < 12 * 3600000) { prognose = p; }
    } catch (e) { /* ohne Speicher eben ohne */ }
  }

  function wetter() {
    if (!prognose) { return; }
    var h = prognose.tage[0], c = wetterCode(prognose.code);
    // innerHTML in einem svg-Element kann der alte Browser nicht, also das ganze Symbol ersetzen
    $("wetter-icon").innerHTML = icon(c[0]);
    $("temp").innerHTML = prognose.temp + "°";
    $("wetter-text").innerHTML = c[1] + "<br>" + h.min + "° bis " + h.max + "°<br>" +
      (h.regen >= 20 ? "Regen " + h.regen + " %" : "trocken");
    $("kwh-heute").innerHTML = komma(h.kwh, 1) + "<span>kWh</span>";
    $("anteil").innerHTML = Math.min(100, Math.round(h.kwh / AKKU_KWH * 100)) + " %";
  }

  // Tageskurve: erwartete Leistung je Stunde als Fläche, dazu die aktuelle Uhrzeit.
  // Die gemessene Linie kommt dazu, sobald der GX Werte liefert.
  function kurve() {
    if (!prognose) { return; }
    var quer = ausrichtung() === "quer";
    var W = quer ? 676 : 590, H = quer ? 160 : 170, unten = H - 30;
    var w = prognose.tage[0].stunden, von = 24, bis = 0, spitze = 100, s;
    for (s = 0; s < 24; s++) {
      if ((w[s] || 0) > 5) { von = Math.min(von, s - 1); bis = Math.max(bis, s); }
      spitze = Math.max(spitze, (w[s] || 0) * 1.15);
    }
    if (von >= bis) { von = 8; bis = 17; }
    von = Math.floor(von / 2) * 2; bis = Math.ceil(bis / 2) * 2;
    function x(stunde) { return (stunde - von) / (bis - von) * W; }
    function y(wert) { return unten - wert / spitze * (unten - 8); }
    // Open-Meteo gibt den Mittelwert der vorangegangenen Stunde, also eine halbe Stunde früher zeichnen
    var flaeche = "M0 " + unten;
    for (s = von; s <= bis; s++) { flaeche += " L" + x(Math.max(von, s - 0.5)).toFixed(1) + " " + y(w[s] || 0).toFixed(1); }
    flaeche += " L" + W + " " + unten + " Z";
    var achse = "", k;
    for (k = von; k <= bis; k += 2) {
      achse += '<text class="sv-text" x="' + x(k) + '" y="' + (H - 4) + '" font-size="22" text-anchor="' +
        (k === von ? "start" : (k === bis ? "end" : "middle")) + '">' + k + "</text>";
    }
    var jetzt = new Date(), jh = jetzt.getHours() + jetzt.getMinutes() / 60, marke = "";
    if (jh > von && jh < bis) {
      marke = '<line class="sv-jetzt" x1="' + x(jh) + '" y1="8" x2="' + x(jh) + '" y2="' + unten +
        '" stroke-width="2" stroke-dasharray="4 5"/>';
    }
    // Farben über Klassen in app.css, damit dunkel.css sie mit umdreht
    $("kurve").innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
      '<path class="sv-flaeche" d="' + flaeche + '" stroke-width="2"/>' +
      '<line class="sv-achse" x1="0" y1="' + unten + '" x2="' + W + '" y2="' + unten + '" stroke-width="2"/>' +
      marke + achse + "</svg>";
  }

  // Steckerbetrieb: Tagessummen und Verlauf von 0 bis 24 Uhr. Die Punkte kommen alle fünf Minuten
  // aus Node-RED: [Startzeit in ms, Abgabe in W, Solar in W, Stufe]. Fehlen sie (Ablauf Version 1),
  // bleiben die Summen leer und die Kurve zeigt nur die Prognose.
  function tagesverlauf() {
    if (!stecker()) { return; }
    var quer = ausrichtung() === "quer", W = quer ? 676 : 590, H = quer ? 170 : 200;
    var band = 26, oben = band + 8, unten = H - 30, i, p, s;
    var jetzt = new Date(), mitternacht = new Date(jetzt.getFullYear(), jetzt.getMonth(), jetzt.getDate()).getTime();
    var punkte = [], abWh = 0, solarWh = 0;
    for (i = 0; daten.verlauf && i < daten.verlauf.length; i++) {
      p = daten.verlauf[i];
      if (p[0] >= mitternacht && p[0] < mitternacht + 86400000) {
        punkte.push(p);
        abWh += Math.max(0, p[1]) * 5 / 60;
        if (p[2] !== null) { solarWh += Math.max(0, p[2]) * 5 / 60; }
      }
    }
    $("tv-abgabe").innerHTML = daten.verlauf ? komma(abWh / 1000, 1) + "<span>kWh</span>" : "";
    $("tv-solar").innerHTML = daten.verlauf ? komma(solarWh / 1000, 1) + "<span>kWh</span>" : "";
    $("tv-prognose").innerHTML = prognose ? komma(prognose.tage[0].kwh, 1) + "<span>kWh</span>" : "";

    var spitze = 600, st = prognose ? prognose.tage[0].stunden : [];
    for (i = 0; i < punkte.length; i++) { spitze = Math.max(spitze, punkte[i][1], punkte[i][2] || 0); }
    for (s = 0; s < 24; s++) { spitze = Math.max(spitze, st[s] || 0); }
    spitze = Math.ceil(spitze * 1.1 / 200) * 200;
    // Laden aus dem Netz (Akku voll halten) zählt als negative Abgabe und liegt unter der Nulllinie
    var tief = 0;
    for (i = 0; i < punkte.length; i++) { tief = Math.min(tief, punkte[i][1]); }
    tief = tief < 0 ? -Math.ceil(-tief * 1.1 / 200) * 200 : 0;
    function x(h) { return (h / 24 * W).toFixed(1); }
    function y(w) { return (unten - (Math.max(tief, w) - tief) / (spitze - tief) * (unten - oben)).toFixed(1); }
    function stunde(t) { return (t - mitternacht) / 3600000; }
    var null0 = y(0);

    var svg = "";
    if (prognose) {
      // Open-Meteo gibt den Mittelwert der vorangegangenen Stunde, also eine halbe Stunde früher zeichnen
      var f = "M0 " + null0;
      for (s = 0; s <= 24; s++) { f += " L" + x(Math.max(0, s - 0.5)) + " " + y(st[s] || 0); }
      svg += '<path class="sv-flaeche" d="' + f + " L" + W + " " + null0 + ' Z" stroke-width="2"/>';
    }
    svg += '<line class="sv-achse" x1="0" y1="' + null0 + '" x2="' + W + '" y2="' + null0 + '" stroke-width="2"/>';
    if (tief < 0) {
      svg += '<line class="sv-achse" x1="0" y1="' + unten + '" x2="' + W + '" y2="' + unten + '" stroke-width="1"/>' +
        '<text class="sv-text" x="4" y="' + (unten - 6) + '" font-size="20">' + tief + " W</text>";
    }

    // Solar als dünne Linie, Lücken über zehn Minuten bleiben offen
    var pfad = "", vor = null;
    for (i = 0; i < punkte.length; i++) {
      p = punkte[i];
      if (p[2] === null) { vor = null; continue; }
      pfad += (vor === null || p[0] - vor > 600000 ? " M" : " L") + x(stunde(p[0] + 150000)) + " " + y(p[2]);
      vor = p[0];
    }
    if (pfad) { svg += '<path class="sv-solar" d="' + pfad + '" stroke-width="2" fill="none"/>'; }

    // Abgabe als Treppenlinie: je Punkt waagerecht über seine fünf Minuten
    pfad = ""; vor = null;
    for (i = 0; i < punkte.length; i++) {
      p = punkte[i];
      pfad += (vor === null || p[0] - vor > 300000 ? " M" : " L") + x(stunde(p[0])) + " " + y(p[1]) +
        " L" + x(stunde(p[0] + 300000)) + " " + y(p[1]);
      vor = p[0];
    }
    if (pfad) { svg += '<path class="sv-abgabe" d="' + pfad + '" stroke-width="4" fill="none"/>'; }

    // Stufen als Band oben: Name, wo Platz ist, sonst der Anfangsbuchstabe
    svg += '<line class="sv-achse" x1="0" y1="' + band + '" x2="' + W + '" y2="' + band + '" stroke-width="1"/>';
    function abschnitt(l) {
      var x0 = +x(stunde(l.von)), x1 = +x(stunde(l.bis)), name = STUFEN[l.stufe] || l.stufe || "";
      var text = x1 - x0 >= name.length * 11 + 10 ? name : (x1 - x0 >= 16 ? name.charAt(0) : "");
      return '<line class="sv-achse" x1="' + x0 + '" y1="2" x2="' + x0 + '" y2="' + band + '" stroke-width="1"/>' +
        (text ? '<text class="sv-text" x="' + ((x0 + x1) / 2).toFixed(1) + '" y="19" font-size="20" text-anchor="middle">' +
          text + "</text>" : "");
    }
    var lauf = null;
    for (i = 0; i < punkte.length; i++) {
      p = punkte[i];
      if (lauf && lauf.stufe === p[3] && p[0] - lauf.bis <= 0) { lauf.bis = p[0] + 300000; continue; }
      if (lauf && lauf.stufe) { svg += abschnitt(lauf); }
      lauf = { stufe: p[3], von: p[0], bis: p[0] + 300000 };
    }
    if (lauf && lauf.stufe) { svg += abschnitt(lauf); }

    var jx = x(stunde(jetzt.getTime()));
    svg += '<line class="sv-jetzt" x1="' + jx + '" y1="' + band + '" x2="' + jx + '" y2="' + unten +
      '" stroke-width="2" stroke-dasharray="4 5"/>';
    var marken = [0, 6, 12, 18, 24], k;
    for (k = 0; k < marken.length; k++) {
      svg += '<text class="sv-text" x="' + x(marken[k]) + '" y="' + (H - 6) + '" font-size="22" text-anchor="' +
        (k === 0 ? "start" : (k === marken.length - 1 ? "end" : "middle")) + '">' + marken[k] + "</text>";
    }
    svg += '<text class="sv-text" x="4" y="' + (oben + 18) + '" font-size="20">' + spitze + " W</text>";
    $("tv-kurve").innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' + svg + "</svg>";
  }

  function woche() {
    if (!prognose) { return; }
    var html = "", i, t, d;
    for (i = 0; i < prognose.tage.length; i++) {
      t = prognose.tage[i];
      // der alte Browser liest ISO-Datumsangaben nicht zuverlässig, also selbst zerlegen
      d = new Date(+t.datum.substr(0, 4), +t.datum.substr(5, 2) - 1, +t.datum.substr(8, 2), 12);
      html += '<div class="tag' + (i === 0 ? " heute-tag" : "") + '">' +
        '<div class="name">' + WOCHENTAGE[d.getDay()] + "</div>" + icon(wetterCode(t.code)[0]) +
        '<div class="t">' + t.max + "°<span>" + t.min + "°</span></div>" +
        '<div class="saeule"><i style="height:' + Math.min(100, Math.round(t.kwh / AKKU_KWH * 100)) + '%"></i></div>' +
        '<div class="e">' + komma(t.kwh, 1) + "</div></div>";
    }
    $("woche").innerHTML = html;
  }

  function dialogLaden() {
    $("laden-soc").innerHTML = daten.soc + " %";
    var minuten = Math.round((100 - daten.soc) / 100 * AKKU_KWH * 1000 / LADELEISTUNG_W * 60 / 5) * 5;
    $("laden-dauer").innerHTML = minuten + " Minuten";
    // Laden aus dem Netz schreibt an der Anlage und ist noch nicht freigegeben, nur die Demo spielt es durch
    var frei = einstellungen.quelle !== "anlage";
    $("laden-start").innerHTML = !frei ? "Noch nicht freigegeben" : (netzladung ? "Vollladen beenden" : "Jetzt vollladen");
    $("laden-start").className = "knopf primaer" + (frei ? "" : " gesperrt");
  }

  function segmente() {
    var gruppen = ["ausrichtung", "quelle", "betrieb", "takt", "dunkel", "lichtAus"], g, el, kinder, i, wert;
    // die Störung der Demo heißt je nach Betrieb anders
    $("demo-stoerung").innerHTML = stecker() ? "Demo<br>getrennt" : "Demo<br>Stromausfall";
    for (g = 0; g < gruppen.length; g++) {
      el = $(gruppen[g]);
      kinder = el.getElementsByTagName("div");
      // der Betrieb gehört zur Anlage, alles andere zu den Einstellungen des Kindle
      wert = gruppen[g] === "betrieb" ? anlage.betrieb : einstellungen[gruppen[g]];
      for (i = 0; i < kinder.length; i++) {
        kinder[i].className = (kinder[i].innerHTML.indexOf("<br") >= 0 ? "zwei " : "") +
          (kinder[i].getAttribute("data-wert") === String(wert) ? "an" : "");
      }
    }
  }

  function oeffne(id) {
    schliesseAlle();
    if (id === "dialog-laden") { dialogLaden(); }
    if (id === "dialog-einstellungen") { segmente(); versionKnopf(); }
    if (id === "dialog-update") { dialogUpdate(); }
    if (id === "dialog-abgabe") { abgabeWahl = null; betriebWahl = null; dialogAbgabe(); }
    $(id).className = "dialog offen";
    koerperKlasse();
  }

  function schliesseAlle() {
    var d = document.querySelectorAll(".dialog"), i;
    updateNichtVerfolgen();
    updateErgebnis = false;
    for (i = 0; i < d.length; i++) { d[i].className = "dialog"; }
    koerperKlasse();
  }

  function alles() {
    koerperKlasse();
    kopf();
    hauptwerte();
    wetter();
    kurve();
    tagesverlauf();
    woche();
    // offenes Fenster »Abgabe ins Haus« mit frischen Werten, die Wahl bleibt stehen
    if ($("dialog-abgabe").className === "dialog offen" && !abgabeWarten) { dialogAbgabe(); }
  }

  // --- Einrichtungsassistent -------------------------------------------------

  var SCHRITTE = ["standort", "module", "neigung", "richtung", "gx", "uebersicht"];
  var as = { schritt: 0, entwurf: null, suche: "", treffer: null, suchStatus: "" };

  function assistentOeffnen() {
    schliesseAlle();
    as.schritt = 0;
    as.entwurf = kopie(anlage);
    as.suche = "";
    as.treffer = null;
    as.suchStatus = "";
    if (as.entwurf.netzAngeschlossen === undefined) { as.entwurf.netzAngeschlossen = false; }
    koerperKlasse();
    assistent();
  }

  function assistentSchliessen() {
    as.entwurf = null;
    koerperKlasse();
  }

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function regler(name, label, wert, einheit) {
    return '<div class="regler"><span class="label">' + label + '</span>' +
      '<div class="minus" data-as="' + name + '-minus">&minus;</div>' +
      '<div class="zahl">' + wert + (einheit ? "<span>" + einheit + "</span>" : "") + "</div>" +
      '<div class="plus" data-as="' + name + '-plus">+</div></div>';
  }

  // Seitenansicht eines Dachs mit Modul, Winkel nach Eingabe
  function dachbild(grad) {
    var r = grad * Math.PI / 180, L = 380, x0 = 140, y0 = 300;
    var x1 = x0 + L * Math.cos(r), y1 = y0 - L * Math.sin(r);
    var bogen = 110, bx = x0 + bogen * Math.cos(r), by = y0 - bogen * Math.sin(r);
    return '<svg class="dach" width="640" height="340" viewBox="0 0 640 340">' +
      '<line class="sv-boden" x1="40" y1="300" x2="600" y2="300" stroke-width="4"/>' +
      '<line class="sv-modul" x1="' + x0 + '" y1="' + y0 + '" x2="' + x1.toFixed(1) + '" y2="' + y1.toFixed(1) + '" stroke-width="16" stroke-linecap="round"/>' +
      (grad > 0 ? '<path class="sv-bogen" d="M' + (x0 + bogen) + " " + y0 + " A" + bogen + " " + bogen + " 0 0 0 " + bx.toFixed(1) + " " + by.toFixed(1) +
        '" stroke-width="3"/>' : "") +
      '<text class="sv-wert" x="' + (x0 + bogen + 24) + '" y="' + (y0 - 18) + '" font-size="40" font-weight="bold">' + grad + "°</text></svg>";
  }

  function trefferListe() {
    if (as.suchStatus) { return '<div class="hinweis-zeile">' + as.suchStatus + "</div>"; }
    if (!as.treffer) { return ""; }
    var html = '<div class="treffer">', i, t, e = as.entwurf;
    for (i = 0; i < as.treffer.length; i++) {
      t = as.treffer[i];
      html += '<div data-as="treffer" data-nr="' + i + '"' +
        (Math.abs(t.latitude - e.lat) < 1e-4 && Math.abs(t.longitude - e.lon) < 1e-4 ? ' class="an"' : "") + ">" +
        "<b>" + esc(t.name) + "</b><span>" + esc([t.admin3, t.admin1].filter(function (x) { return x && x !== t.name; }).join(", ")) +
        "</span></div>";
    }
    return html + "</div>";
  }

  function assistent() {
    var e = as.entwurf, s = SCHRITTE[as.schritt], html = "", i;
    $("as-schritt").innerHTML = "Schritt " + (as.schritt + 1) + " von " + SCHRITTE.length;
    var f = "";
    for (i = 0; i < SCHRITTE.length; i++) { f += "<i" + (i <= as.schritt ? ' class="an"' : "") + "></i>"; }
    $("as-fortschritt").innerHTML = f;

    if (s === "standort") {
      html = "<h2>Wo steht die Anlage?</h2>" +
        '<div class="unter">Gewählt: <b>' + esc(e.ort) + "</b>" + (e.region ? ", " + esc(e.region) : "") + "</div>" +
        '<div class="eingabe-zeile"><input class="eingabe" id="as-suche" type="text" placeholder="Postleitzahl oder Ort" value="' + esc(as.suche) + '">' +
        '<div class="knopf" data-as="suchen">Suchen</div></div>' +
        '<div id="as-treffer">' + trefferListe() + "</div>";
    } else if (s === "module") {
      html = "<h2>Wie viele Module, mit welcher Leistung?</h2>" +
        regler("anzahl", "Anzahl Module", e.module, "") +
        regler("wp", "Leistung je Modul", e.wp, "W") +
        '<div class="ergebnis">Gesamtleistung<b>' + komma(kwp(e), 2) + " kWp</b></div>";
    } else if (s === "neigung") {
      html = "<h2>Wie steil stehen die Module?</h2>" + dachbild(e.neigung) +
        regler("neigung", "Neigung", e.neigung, "°");
    } else if (s === "richtung") {
      var reihen = [["NW", "N", "NO"], ["W", "", "O"], ["SW", "S", "SO"]], r, k, c;
      html = "<h2>Wohin zeigen die Module?</h2>" + '<div class="kompass">';
      for (r = 0; r < 3; r++) {
        for (k = 0; k < 3; k++) {
          c = reihen[r][k];
          html += c ? '<div data-as="richtung" data-wert="' + c + '"' + (e.richtung === c ? ' class="an"' : "") + "><b>" + c + "</b><span>" +
            RICHTUNGEN[c][1] + "</span></div>" : '<div class="mitte">' + icon("haus-symbol") + "</div>";
        }
      }
      html += "</div>";
    } else if (s === "gx") {
      // Den GX sucht der Dienst selbst im WLAN, hier steht nur, was er gefunden hat
      var gefunden = werte.letzte && werte.letzte.ok;
      html = "<h2>Ist der Wechselrichter am Stromnetz angeschlossen?</h2>" +
        '<div class="segment gross" style="margin-top:40px">' +
        '<div data-as="netz-ja"' + (e.netzAngeschlossen ? ' class="an"' : "") + ">Ja</div>" +
        '<div data-as="netz-nein"' + (!e.netzAngeschlossen ? ' class="an"' : "") + ">Noch nicht</div></div>" +
        '<div class="gx-status"><span class="label">Verbindung zum GX</span><b>' +
        (gefunden ? icon("haken") + " verbunden mit " + esc(werte.gx) :
          (werte.fehler === "kein GX gefunden" ? "wird im WLAN gesucht" :
            (werte.gx ? esc(werte.gx) + " antwortet nicht" : "Dienst läuft nicht"))) + "</b></div>";
    } else {
      html = "<h2>Alles richtig?</h2>" + '<div class="uebersicht">' +
        "<div><span>Ort</span><b>" + esc(e.ort) + "</b></div>" +
        "<div><span>Module</span><b>" + e.module + " × " + e.wp + " W = " + komma(kwp(e), 2) + " kWp</b></div>" +
        "<div><span>Neigung</span><b>" + e.neigung + "°</b></div>" +
        "<div><span>Ausrichtung</span><b>" + RICHTUNGEN[e.richtung][1] + "</b></div>" +
        "<div><span>Stromnetz</span><b>" + (e.netzAngeschlossen ? "angeschlossen" : "noch nicht angeschlossen") + "</b></div></div>";
    }
    $("as-inhalt").innerHTML = html;
    $("as-zurueck").innerHTML = as.schritt === 0 ? "Abbrechen" : "Zurück";
    $("as-weiter").innerHTML = as.schritt === SCHRITTE.length - 1 ? "Speichern" : "Weiter";
  }

  function eingabenUebernehmen() {
    var s = $("as-suche");
    if (s) { as.suche = s.value; }
  }

  function anlageSpeichern() {
    try { localStorage.setItem("kindledash.anlage", JSON.stringify(anlage)); } catch (e) { /* nur bis zum Neustart */ }
  }

  // Die Postleitzahlen liegen als plz.js auf dem Kindle (GeoNames). Sie werden
  // erst bei der ersten Suche geladen, weil die Datei gut 300 KB groß ist.
  function plzLaden(weiter) {
    if (window.PLZ_DE) { weiter(); return; }
    var s = document.createElement("script");
    s.src = "plz.js";
    s.onload = weiter;
    s.onerror = function () { as.suchStatus = "Postleitzahlen fehlen"; $("as-treffer").innerHTML = trefferListe(); };
    document.body.appendChild(s);
  }

  function plzSuchen(anfang) {
    plzLaden(function () {
      var t = [], k, p;
      for (k in window.PLZ_DE) {
        if (window.PLZ_DE.hasOwnProperty(k) && k.indexOf(anfang) === 0) {
          p = window.PLZ_DE[k];
          t.push({ name: k + " " + p[2], admin1: "", admin3: "", latitude: p[0], longitude: p[1] });
          if (t.length >= 6) { break; }
        }
      }
      as.suchStatus = t.length ? "" : "Postleitzahl nicht gefunden";
      as.treffer = t;
      if (as.entwurf && SCHRITTE[as.schritt] === "standort") { $("as-treffer").innerHTML = trefferListe(); }
    });
  }

  function ortSuchen() {
    eingabenUebernehmen();
    var name = as.suche.replace(/^\s+|\s+$/g, "");
    if (name.length < 2) { return; }
    as.suchStatus = "Suche läuft";
    as.treffer = null;
    $("as-treffer").innerHTML = trefferListe();
    if (/^\d{2,5}$/.test(name)) { plzSuchen(name); return; }
    var x = new XMLHttpRequest();
    x.open("GET", "https://geocoding-api.open-meteo.com/v1/search?count=5&language=de&countryCode=DE&name=" +
      encodeURIComponent(name), true);
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      as.suchStatus = "";
      if (x.status === 200) {
        try { as.treffer = JSON.parse(x.responseText).results || []; } catch (e) { as.treffer = []; }
        if (!as.treffer.length) { as.suchStatus = "Nichts gefunden"; }
      } else {
        as.suchStatus = "Suche nicht erreichbar";
      }
      if (SCHRITTE[as.schritt] === "standort") { $("as-treffer").innerHTML = trefferListe(); }
    };
    x.send();
  }

  function assistentAktion(a, el) {
    var e = as.entwurf;
    if (a === "suchen") { ortSuchen(); return; }
    if (a === "treffer") {
      var t = as.treffer[+el.getAttribute("data-nr")];
      e.ort = t.name; e.region = t.admin1 || ""; e.lat = t.latitude; e.lon = t.longitude;
      eingabenUebernehmen(); assistent(); return;
    }
    if (a === "netz-ja") { e.netzAngeschlossen = true; }
    if (a === "netz-nein") { e.netzAngeschlossen = false; }
    if (a === "richtung") { e.richtung = el.getAttribute("data-wert"); assistent(); return; }
    if (a === "anzahl-minus") { e.module = Math.max(1, e.module - 1); }
    if (a === "anzahl-plus") { e.module = Math.min(60, e.module + 1); }
    if (a === "wp-minus") { e.wp = Math.max(50, e.wp - 5); }
    if (a === "wp-plus") { e.wp = Math.min(800, e.wp + 5); }
    if (a === "neigung-minus") { e.neigung = Math.max(0, e.neigung - 5); }
    if (a === "neigung-plus") { e.neigung = Math.min(90, e.neigung + 5); }
    assistent();
  }

  function assistentWeiter() {
    eingabenUebernehmen();
    if (as.schritt < SCHRITTE.length - 1) { as.schritt++; assistent(); return; }
    anlage = kopie(as.entwurf);
    eingerichtet = true;
    anlageSpeichern();
    prognose = null;
    assistentSchliessen();
    alles();
    wetterHolen();
  }

  function assistentZurueck() {
    eingabenUebernehmen();
    if (as.schritt === 0) { assistentSchliessen(); return; }
    as.schritt--;
    assistent();
  }

  // Ohne Titelleiste gibt es kein X, also zurück zur Kindle-Startseite
  function zumKindle() {
    var k = window.kindle;
    if (!k || !k.appmgr) { return; }
    // die Kindle-Oberfläche soll nicht im Dunkeln bleiben
    if (!lichtAn) { lichtEinschalten(); }
    try { k.appmgr.start("app://com.lab126.booklet.home"); } catch (e) {
      try { k.appmgr.back(); } catch (e2) { /* nichts zu tun */ }
    }
  }

  function klick(e) {
    letzteBeruehrung = new Date().getTime();
    // Ist die Beleuchtung aus, macht der erste Tipp nur das Licht an. Im Dunkeln sieht man sonst nicht, was man trifft.
    if (!lichtAn) { lichtEinschalten(); return; }
    var t = e.target;
    while (t && t !== document.body) {
      if (t.getAttribute && t.getAttribute("data-as")) { assistentAktion(t.getAttribute("data-as"), t); return; }
      if (t.id === "as-weiter") { assistentWeiter(); return; }
      if (t.id === "as-zurueck") { assistentZurueck(); return; }
      if (t.id === "einrichtung-knopf") { assistentOeffnen(); return; }
      if (t.id === "laden-knopf") { oeffne("dialog-laden"); return; }
      // Steckerbetrieb: Kachel »Abgabe ins Haus« oder die Stufe in der Kopfzeile öffnen die Vorgabe von Hand
      if ((t.id === "haus-block" || t.id === "status") && stecker() &&
          (zustand() === "abgabe" || zustand() === "pausiert")) { oeffne("dialog-abgabe"); return; }
      if (t.getAttribute && t.getAttribute("data-abgabe")) { abgabeWahl = +t.getAttribute("data-abgabe"); dialogAbgabe(); return; }
      if (t.getAttribute && t.getAttribute("data-betrieb")) { betriebWahl = t.getAttribute("data-betrieb"); dialogAbgabe(); return; }
      if (t.id === "abgabe-setzen") { abgabeUebernehmen(); return; }
      if (t.id === "abgabe-auto") { abgabeAutomatik(); return; }
      if (t.id === "einstellungen-knopf") { oeffne("dialog-einstellungen"); return; }
      if (t.id === "beenden") { zumKindle(); return; }
      if (t.id === "version-knopf") {
        if (updateDa()) { oeffne("dialog-update"); } else {
          $("version-knopf").innerHTML = "wird geprüft";
          befehl("pruefen", function () { setTimeout(function () { werteHolen(versionKnopf); }, 35000); });
        }
        return;
      }
      if (t.id === "update-start") {
        if (!updateGestartet) {
          updateGestartet = true;
          updateStartZeit = new Date().getTime();
          if (werte.letzte) { werte.letzte.update = "laeuft|1|Starte das Update"; }
          dialogUpdate();
          befehl("aktualisieren", function (ok) {
            if (!ok && werte.letzte) { werte.letzte.update = "fehler|der Dienst läuft nicht"; dialogUpdate(); }
          });
        }
        return;
      }
      if (t.id === "laden-start") {
        if (einstellungen.quelle !== "anlage") { netzladung = !netzladung; schliesseAlle(); takt(); }
        return;
      }
      if (t.id === "schleier" || t.getAttribute("data-schliessen")) { schliesseAlle(); return; }
      if (t.getAttribute("data-wert") && t.parentNode && t.parentNode.className === "segment") {
        var gruppe = t.parentNode.id, wert = t.getAttribute("data-wert");
        if (gruppe === "betrieb") {
          anlage.betrieb = wert;
          anlageSpeichern();
          demo = null;
          takt();
        } else {
          einstellungen[gruppe] = gruppe === "takt" || gruppe === "lichtAus" ? +wert : wert;
          speichern();
        }
        if (gruppe === "takt") { taktStarten(); }
        if (gruppe === "quelle") { netzladung = false; takt(); }
        alles();
        segmente();
        koerperKlasse();
        return;
      }
      t = t.parentNode;
    }
  }

  laden();
  wetterAusSpeicher();
  alles();
  takt();
  taktStarten();
  // Testansichten am PC: #laden und #einstellungen öffnen das Fenster, sobald die ersten Werte da sind
  if (oeffneLaden) { setTimeout(function () { oeffne("dialog-laden"); }, 1500); }
  if (/[#&]einstellungen/.test(location.hash)) { setTimeout(function () { oeffne("dialog-einstellungen"); }, 1500); }
  if (/[#&]abgabe/.test(location.hash)) { setTimeout(function () { oeffne("dialog-abgabe"); }, 1500); }
  document.addEventListener("click", klick, false);
  document.addEventListener("keyup", function (e) {
    letzteBeruehrung = new Date().getTime();
    if (e.keyCode === 13 && e.target && e.target.id === "as-suche") { ortSuchen(); }
  }, false);
  setInterval(ruhePruefen, 15000);
  // hell oder dunkel kann auch ohne neue Werte wechseln, etwa bei Sonnenuntergang
  setInterval(koerperKlasse, 60000);
  // Beim ersten Start fragt der Assistent die Anlage ab. #assistent-3 öffnet ihn zum Testen bei Schritt 3.
  var at = /[#&]assistent-?(\d)?/.exec(location.hash);
  var testansicht = /[#&](normal|netzausfall|offline|laden)/.test(location.hash);
  if ((!eingerichtet && !testansicht) || at) {
    assistentOeffnen();
    if (at && at[1]) { as.schritt = Math.min(SCHRITTE.length, +at[1]) - 1; assistent(); }
  }
  // Uhr jede volle Minute, öfter zeichnet E-Ink nur Geisterbilder
  setTimeout(function () { kopf(); setInterval(kopf, 60000); }, (60 - new Date().getSeconds()) * 1000);
  setInterval(function () { kurve(); tagesverlauf(); }, 10 * 60000);
  wetterHolen();
  setInterval(wetterHolen, WETTER_MINUTEN * 60000);
})();
