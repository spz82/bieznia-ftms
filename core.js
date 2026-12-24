/* Rdzeń sterownika bieżni FTMS: parser programu, kodowanie komend, parsowanie danych.
   Bez zależności od przeglądarki, testowany w Node (test.js). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Core = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_LIMITS = { maxSpeed: 15, maxIncline: 13 };
  const DEVICE_MAX = { speed: 20, incline: 15 }; // zakresy Paragon X z logu 23.12.2026

  function parseTime(s) {
    const m = /^(\d+):([0-5]?\d)$/.exec(s);
    if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    if (/^\d+$/.test(s)) return parseInt(s, 10); // same sekundy
    return NaN;
  }
  function num(s) { return parseFloat(String(s).replace(',', '.')); }

  /* Format programu (tekst):
       # komentarz
       name: Nazwa treningu
       warmup 10:00 10.0 1.0      <- etykieta czas(mm:ss) prędkość(km/h) nachylenie(%)
       repeat 6
         up 5:00 9.5 9.0
         rec 2:00 10.0 1.0
       end
       cooldown 10:00 10.0 1.0
     Zagnieżdżanie repeat nie jest obsługiwane. Przecinek dziesiętny dozwolony. */
  function parseProgram(text) {
    const errors = [];
    const steps = [];
    let name = 'Program';
    let rep = null; // {n, steps:[]}
    const lines = String(text).replace(/\r/g, '').split('\n');
    lines.forEach((raw, i) => {
      const ln = i + 1;
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) return;
      let m;
      if ((m = /^name\s*:\s*(.+)$/i.exec(line))) { name = m[1].trim(); return; }
      if ((m = /^repeat\s+(\d+)$/i.exec(line))) {
        if (rep) { errors.push(`linia ${ln}: zagnieżdżone repeat nie jest obsługiwane`); return; }
        const n = parseInt(m[1], 10);
        if (n < 1 || n > 100) errors.push(`linia ${ln}: liczba powtórzeń 1-100`);
        rep = { n, steps: [] };
        return;
      }
      if (/^end$/i.test(line)) {
        if (!rep) { errors.push(`linia ${ln}: end bez repeat`); return; }
        for (let k = 0; k < rep.n; k++) rep.steps.forEach(s => steps.push(Object.assign({}, s, { round: k + 1, rounds: rep.n })));
        rep = null;
        return;
      }
      const p = line.split(/\s+/);
      if (p.length !== 4) { errors.push(`linia ${ln}: oczekiwano "etykieta mm:ss km/h nachylenie%", jest: "${line}"`); return; }
      const dur = parseTime(p[1]), speed = num(p[2]), incl = num(p[3]);
      if (!(dur > 0)) { errors.push(`linia ${ln}: zły czas "${p[1]}"`); return; }
      if (!(speed >= 0)) { errors.push(`linia ${ln}: zła prędkość "${p[2]}"`); return; }
      if (!(incl >= 0)) { errors.push(`linia ${ln}: złe nachylenie "${p[3]}"`); return; }
      const step = { label: p[0], dur, speed: Math.round(speed * 10) / 10, incl: Math.round(incl * 10) / 10 };
      (rep ? rep.steps : steps).push(step);
    });
    if (rep) errors.push('brak "end" na końcu bloku repeat');
    if (!steps.length && !errors.length) errors.push('program jest pusty');
    steps.forEach((s, i) => { s.idx = i; });
    const total = steps.reduce((a, s) => a + s.dur, 0);
    return { name, steps, total, errors };
  }

  // Zwraca listę naruszeń limitów (pusta = OK). Prędkość 0 oznacza stop taśmy (dozwolone).
  function validateProgram(prog, limits) {
    const L = Object.assign({}, DEFAULT_LIMITS, limits || {});
    const out = [];
    prog.steps.forEach(s => {
      if (s.speed > L.maxSpeed) out.push(`krok ${s.idx + 1} (${s.label}): ${s.speed} km/h > limit ${L.maxSpeed}`);
      if (s.speed > 0 && s.speed < 0.8) out.push(`krok ${s.idx + 1} (${s.label}): prędkość ${s.speed} poniżej minimum bieżni 0,8`);
      if (s.incl > L.maxIncline) out.push(`krok ${s.idx + 1} (${s.label}): ${s.incl}% > limit ${L.maxIncline}%`);
    });
    return out;
  }

  // Który krok jest aktywny po t sekundach od startu programu.
  function stepAt(prog, t) {
    let acc = 0;
    for (const s of prog.steps) {
      if (t < acc + s.dur) return { step: s, idx: s.idx, elapsedInStep: t - acc, remaining: acc + s.dur - t, next: prog.steps[s.idx + 1] || null, done: false };
      acc += s.dur;
    }
    return { step: null, idx: prog.steps.length, elapsedInStep: 0, remaining: 0, next: null, done: true };
  }

  // Kodowanie komend Fitness Machine Control Point (specyfikacja FTMS; potwierdzone logiem 23.12.2026).
  const OP = { REQUEST_CONTROL: 0x00, SET_SPEED: 0x02, SET_INCLINE: 0x03, START: 0x07, STOP: 0x08 };
  function cmdRequestControl() { return [OP.REQUEST_CONTROL]; }
  function cmdStart() { return [OP.START]; }
  function cmdStop() { return [OP.STOP, 0x01]; }
  function cmdPause() { return [OP.STOP, 0x02]; }
  function cmdSpeed(kmh) {
    const v = Math.round(kmh * 100); // 0,01 km/h
    return [OP.SET_SPEED, v & 0xff, (v >> 8) & 0xff];
  }
  function cmdIncline(pct) {
    let v = Math.round(pct * 10); // 0,1%
    if (v < 0) v += 0x10000;
    return [OP.SET_INCLINE, v & 0xff, (v >> 8) & 0xff];
  }
  const hex = a => Array.from(a).map(b => b.toString(16).padStart(2, '0')).join(' ');

  const RESULT = { 1: 'sukces', 2: 'nieobsługiwane', 3: 'zły parametr', 4: 'niepowodzenie', 5: 'niedozwolone' };
  // Odpowiedź (indication): 80 <opcode> <result>
  function parseControlResponse(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0x80) return { op: bytes[1], result: bytes[2], text: RESULT[bytes[2]] || ('kod ' + bytes[2]), ok: bytes[2] === 1 };
    return null;
  }

  // Treadmill Data (0x2ACD). Flagi uint16 LE; bit0 = "więcej danych" (ODWROTNIE: prędkość jest, gdy bit0 = 0).
  // data: Uint8Array
  function parseTreadmillData(data) {
    let o = 0;
    const u8 = () => data[o++];
    const u16 = () => { const v = data[o] | (data[o + 1] << 8); o += 2; return v; };
    const s16 = () => { const v = u16(); return v > 0x7fff ? v - 0x10000 : v; };
    const u24 = () => { const v = data[o] | (data[o + 1] << 8) | (data[o + 2] << 16); o += 3; return v; };
    const r = {};
    const f = u16();
    if (!(f & 0x0001)) r.speed = u16() / 100;           // km/h
    if (f & 0x0002) r.avgSpeed = u16() / 100;
    if (f & 0x0004) r.distance = u24();                  // m
    if (f & 0x0008) { r.incline = s16() / 10; r.ramp = s16() / 10; } // %, stopnie
    if (f & 0x0010) { r.elevPos = u16() / 10; r.elevNeg = u16() / 10; }
    if (f & 0x0020) r.pace = u8() / 10;                  // min/km
    if (f & 0x0040) r.avgPace = u8() / 10;
    if (f & 0x0080) { r.energy = u16(); u16(); u8(); }
    if (f & 0x0100) r.hr = u8();
    if (f & 0x0200) r.met = u8() / 10;
    if (f & 0x0400) r.elapsed = u16();
    if (f & 0x0800) r.remaining = u16();
    if (f & 0x1000) { r.force = s16(); r.power = s16(); }
    return r;
  }

  function toCSV(rows) {
    const head = ['t_s', 'cel_km_h', 'cel_nach_proc', 'krok', 'bieznia_km_h', 'bieznia_nach_proc', 'bieznia_dystans_m', 'bieznia_hr'];
    const q = v => (v === undefined || v === null ? '' : v);
    return [head.join(',')].concat(rows.map(r => [r.t, r.tSpeed, r.tIncl, r.step, r.speed, r.incline, r.distance, r.hr].map(q).join(','))).join('\n');
  }

  function fmtTime(s) {
    s = Math.max(0, Math.round(s));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  function kmhToPace(kmh) { if (!kmh) return '-'; const sec = 3600 / kmh; return Math.floor(sec / 60) + ':' + String(Math.round(sec % 60)).padStart(2, '0'); }

  // Data z początku nazwy pliku: "2026-12-28-rozruch.txt" -> "2026-12-28" (inaczej null).
  function dateFromName(name) {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(name).split('/').pop());
    return m ? m[1] : null;
  }
  function localYmd(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  // Wybór programu z biblioteki (lista {date, ...}): dzisiejszy, inaczej najbliższy przyszły, inaczej najnowszy, inaczej null.
  function pickProgram(lib, ymd) {
    const dated = lib.filter(x => x.date).sort((a, b) => a.date.localeCompare(b.date));
    const today = dated.filter(x => x.date === ymd);
    if (today.length) return today[0];
    const up = dated.filter(x => x.date > ymd);
    if (up.length) return up[0];
    if (dated.length) return dated[dated.length - 1];
    return lib.length ? lib[lib.length - 1] : null;
  }

  return { dateFromName, localYmd, pickProgram, DEFAULT_LIMITS, DEVICE_MAX, parseProgram, validateProgram, stepAt, cmdRequestControl, cmdStart, cmdStop, cmdPause, cmdSpeed, cmdIncline, parseControlResponse, parseTreadmillData, toCSV, hex, fmtTime, kmhToPace };
});
