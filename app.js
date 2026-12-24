/* Sterownik bieżni FTMS (Web Bluetooth, Bluefy na iPhonie / Chrome). Logika w core.js. */
(function () {
  'use strict';
  const C = window.Core;
  const FTMS = 0x1826, CP = 0x2ad9, TM_DATA = 0x2acd;
  const COUNTDOWN_START = 5;     // s przed startem programu
  const END_SPEED = 3.0;         // km/h po końcu programu
  const CNT = { set textContent(v) { ['cnt', 'rCnt'].forEach(i => { const e = document.getElementById(i); if (e) e.textContent = v; }); } };
  const $ = id => (id === 'cnt' ? CNT : document.getElementById(id));

  // ---------- stan ----------
  const S = {
    transport: null, connected: false, sim: false,
    limits: Object.assign({}, C.DEFAULT_LIMITS),
    speedMode: 'mph', // bieżnia traktuje wysłaną liczbę jako mph w krokach 0,1 (log 23.12), 'raw' = bez korekty
    prog: null,
    run: null,               // {t0, offset, lastIdx, timer}
    last: {},                // ostatnie dane z bieżni
    target: { speed: null, incl: null },
    log: [], audio: null, wake: null, queue: Promise.resolve(), beltRunning: false,
  };
  try {
    if (localStorage.getItem('speedMode') === 'raw') S.speedMode = 'raw';
    const l = JSON.parse(localStorage.getItem('limits') || 'null');
    if (l && l.maxSpeed && l.maxIncline) S.limits = { maxSpeed: Math.min(l.maxSpeed, C.DEVICE_MAX.speed), maxIncline: Math.min(l.maxIncline, C.DEVICE_MAX.incline) };
  } catch (e) {}

  // ---------- diagnostyka ----------
  const VERSION = 'v9';
  function describe(e) {
    if (e === undefined || e === null) return 'nieznany błąd (brak szczegółów)';
    if (typeof e === 'string') return e;
    const parts = [e.name, e.message, e.code !== undefined ? 'kod ' + e.code : ''].filter(Boolean);
    if (parts.length) return parts.join(': ');
    try { return JSON.stringify(e); } catch (x) { return String(e); }
  }
  function dbg(msg) {
    const el = document.getElementById('dbg');
    const d = new Date(); const line = d.toLocaleTimeString() + '.' + String(d.getMilliseconds()).padStart(3, '0') + ' ' + msg;
    if (el) { el.textContent += line + '\n'; el.scrollTop = el.scrollHeight; }
  }
  window.addEventListener('error', ev => dbg('BŁĄD JS: ' + ev.message));
  window.addEventListener('unhandledrejection', ev => dbg('ODRZUCONA OBIETNICA: ' + describe(ev.reason)));

  // ---------- dźwięk ----------
  function beep(freq, ms) {
    try {
      if (!S.audio) return;
      const o = S.audio.createOscillator(), g = S.audio.createGain();
      o.frequency.value = freq; g.gain.value = 0.25;
      o.connect(g); g.connect(S.audio.destination);
      o.start(); o.stop(S.audio.currentTime + ms / 1000);
    } catch (e) {}
  }
  function initAudio() {
    if (!S.audio) { const A = window.AudioContext || window.webkitAudioContext; if (A) S.audio = new A(); }
    if (S.audio && S.audio.state === 'suspended') S.audio.resume();
  }
  async function wakeLock() {
    try { if (navigator.wakeLock) S.wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.run) wakeLock(); });

  // ---------- transport: BLE ----------
  function BleTransport() {
    const self = { dev: null, cp: null, pending: null, onData: null, onDisc: null, name: '' };
    function handleCP(ev) {
      const b = new Uint8Array(ev.target.value.buffer);
      const r = C.parseControlResponse(b);
      dbg('RX CP ' + C.hex(b) + (r ? ' (op ' + r.op + ': ' + r.text + ')' : ''));
      if (r && self.pending && self.pending.op === r.op) { const p = self.pending; self.pending = null; clearTimeout(p.to); p.resolve(r); }
    }
    let nData = 0, lastRaw = '';
    function handleData(ev) {
      const b = new Uint8Array(ev.target.value.buffer);
      const parsed = C.parseTreadmillData(b);
      const raw = C.hex(b); nData++;
      if (raw !== lastRaw && (nData <= 5 || nData % 10 === 0 || !lastRaw || raw.slice(6) !== lastRaw.slice(6))) dbg('RX DATA ' + raw + ' -> ' + JSON.stringify(parsed));
      lastRaw = raw;
      if (self.onData) self.onData(parsed);
    }
    const UUID = n => '0000' + n.toString(16).padStart(4, '0') + '-0000-1000-8000-00805f9b34fb';
    async function stage(name, fn) {
      dbg('etap: ' + name);
      try { const r = await fn(); dbg('ok: ' + name); return r; }
      catch (e) { const err = new Error(name + ' -> ' + describe(e)); err.stage = name; throw err; }
    }
    async function attach(tries) {
      let lastErr;
      for (let attempt = 1; attempt <= (tries || 3); attempt++) {
        try {
          if (attempt > 1) { dbg('ponowna próba ' + attempt); await new Promise(r => setTimeout(r, 1500)); }
          const server = await stage('gatt.connect', () => self.dev.gatt.connect());
          const svc = await stage('getPrimaryService FTMS', () => server.getPrimaryService(UUID(FTMS)));
          self.cp = await stage('characteristic Control Point', () => svc.getCharacteristic(UUID(CP)));
          const data = await stage('characteristic Treadmill Data', () => svc.getCharacteristic(UUID(TM_DATA)));
          self.cp.addEventListener('characteristicvaluechanged', handleCP);
          data.addEventListener('characteristicvaluechanged', handleData);
          await stage('startNotifications Control Point', () => self.cp.startNotifications());
          await stage('startNotifications Treadmill Data', () => data.startNotifications());
          return;
        } catch (e) { lastErr = e; try { self.dev.gatt.disconnect(); } catch (x) {} }
      }
      throw lastErr;
    }
    // Zapamiętana bieżnia (getDevices), jedna próba bez listy. Zwraca true po połączeniu.
    self.tryRemembered = async function () {
      if (!navigator.bluetooth || !navigator.bluetooth.getDevices) { dbg('getDevices niedostępne w tej przeglądarce'); return false; }
      const savedId = localStorage.getItem('devId');
      try {
        const devs = await stage('getDevices', () => navigator.bluetooth.getDevices());
        dbg('znane urządzenia: ' + devs.map(d => d.name + '/' + d.id).join(', '));
        self.dev = devs.find(d => d.id === savedId) || devs.find(d => /JFTMParagon/i.test(d.name || '')) || null;
        if (!self.dev) return false;
        self.name = self.dev.name || 'bieżnia';
        self.dev.addEventListener('gattserverdisconnected', () => { dbg('zdarzenie: gattserverdisconnected'); if (self.onDisc) self.onDisc(); });
        await attach(1); // jedna próba: błąd zwykle oznacza nieaktualny identyfikator, szybciej przejść do listy
        try { localStorage.setItem('devId', self.dev.id); } catch (x) {}
        return true;
      } catch (e) { dbg('połączenie z zapamiętaną bieżnią nie wyszło: ' + describe(e)); self.dev = null; return false; }
    };
    self.connect = async function () {
      dbg('Bluefy: navigator.bluetooth=' + !!navigator.bluetooth);
      self.dev = null;
      if (await self.tryRemembered()) return;
      // lista zawężona do bieżni (jedna pozycja), potem pełna lista
      try {
        self.dev = await stage('requestDevice (nazwa JFTMParagon)', () => navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'JFTMParagon' }], optionalServices: [UUID(FTMS)] }));
      } catch (e) {
        if (/cancel|Cancel/i.test(String(e.message))) throw e;
        dbg('próba z pełną listą');
        try {
          self.dev = await stage('requestDevice (wszystkie urządzenia)', () => navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [UUID(FTMS)] }));
        } catch (e2) {
          if (/NotFound|cancel|Cancel/i.test(String(e2.message))) throw e2;
          dbg('próba z filtrem usługi FTMS');
          self.dev = await stage('requestDevice (filtr FTMS)', () => navigator.bluetooth.requestDevice({ filters: [{ services: [UUID(FTMS)] }] }));
        }
      }
      self.name = self.dev.name || 'bieżnia';
      dbg('wybrano: ' + self.name);
      self.dev.addEventListener('gattserverdisconnected', () => { dbg('zdarzenie: gattserverdisconnected'); if (self.onDisc) self.onDisc(); });
      await attach();
      try { localStorage.setItem('devId', self.dev.id); } catch (x) {}
    };
    self.reconnect = async function () { await attach(); };
    self.write = function (bytes, wait) {
      const buf = Uint8Array.from(bytes);
      dbg('TX ' + C.hex(buf) + (wait === false ? ' (bez czekania)' : ''));
      const send = () => (self.cp.writeValueWithResponse ? self.cp.writeValueWithResponse(buf) : self.cp.writeValue(buf));
      if (wait === false) { send().catch(() => {}); return Promise.resolve({ ok: true, text: 'wysłano' }); }
      return new Promise((resolve) => {
        const to = setTimeout(() => { if (self.pending && self.pending.op === bytes[0]) self.pending = null; dbg('BRAK ODPOWIEDZI na op ' + bytes[0]); resolve({ ok: false, text: 'brak odpowiedzi bieżni' }); }, 3000);
        self.pending = { op: bytes[0], resolve, to };
        send().catch(err => { clearTimeout(to); self.pending = null; resolve({ ok: false, text: 'błąd zapisu: ' + err.message }); });
      });
    };
    self.disconnect = function () { try { if (self.dev && self.dev.gatt.connected) self.dev.gatt.disconnect(); } catch (e) {} };
    return self;
  }

  // ---------- transport: symulator (bez bieżni) ----------
  function SimTransport() {
    const self = { onData: null, onDisc: null, name: 'SYMULACJA' };
    let speed = 0, incl = 0, tgtS = 0, tgtI = 0, dist = 0, started = false, timer = null, el = 0;
    self.connect = async function () {
      timer = setInterval(() => {
        const dv = tgtS - speed; speed += Math.max(-0.5, Math.min(0.5, dv)); if (!started) speed = 0;
        const di = tgtI - incl; incl += Math.max(-0.5, Math.min(0.5, di));
        if (started) { dist += speed / 3.6; el++; }
        if (self.onData) self.onData({ speed: Math.round(speed * 10) / 10, incline: Math.round(incl * 10) / 10, distance: Math.round(dist), elapsed: el });
      }, 1000);
    };
    self.reconnect = async function () {};
    self.write = function (bytes) {
      const op = bytes[0];
      if (op === 0x07) { started = true; tgtS = 0.8; }
      if (op === 0x08) { started = false; tgtS = 0; }
      if (op === 0x02) tgtS = (bytes[1] | (bytes[2] << 8)) / 100;
      if (op === 0x03) { let v = bytes[1] | (bytes[2] << 8); if (v > 0x7fff) v -= 0x10000; tgtI = v / 10; }
      return Promise.resolve({ ok: true, text: 'sukces (symulacja)', op });
    };
    self.disconnect = function () { clearInterval(timer); };
    return self;
  }

  // ---------- komendy (kolejka; STOP omija kolejkę) ----------
  function cmd(bytes) {
    S.queue = S.queue.then(() => S.transport.write(bytes)).catch(() => ({ ok: false, text: 'błąd' }));
    return S.queue;
  }
  function applyTarget(speed, incl) {
    S.applyChain = (S.applyChain || Promise.resolve()).then(() => applyTargetNow(speed, incl)).catch(() => {});
    return S.applyChain;
  }
  // prędkość wysyłana do bieżni: tryb mph = cel w km/h przeliczony na mph, zaokrąglony do 0,1 (rozdzielczość bieżni)
  function devSpeed(kmh) {
    if (S.speedMode === 'raw') return Math.max(kmh, 0.8);
    return Math.max(Math.round(kmh / 1.609344 * 10) / 10, 0.5);
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Start z ponowieniem: pierwszy Start może tylko wybudzić bieżnię (hipoteza użytkownika)
  async function startBelt() {
    for (let i = 1; i <= 3; i++) {
      await cmd(C.cmdRequestControl()); await cmd(C.cmdStart());
      for (let w = 0; w < 12; w++) { await sleep(500); if (S.last.speed > 0) { dbg('pas ruszył po Start nr ' + i); return true; } }
      dbg('pas nie ruszył po Start nr ' + i);
    }
    showAlarm('Bieżnia nie wystartowała po 3 próbach. Uruchom pas przyciskiem na konsoli.', 8000);
    return false;
  }
  async function applyTargetNow(speed, incl) {
    speed = Math.min(Math.max(speed, 0), S.limits.maxSpeed);
    incl = Math.min(Math.max(incl, 0), S.limits.maxIncline);
    S.target = { speed, incl };
    $('rSpeedT').textContent = speed.toFixed(1); $('rInclT').textContent = incl.toFixed(1);
    refreshLive();
    if (speed === 0) { S.beltRunning = false; return cmd(C.cmdStop()); }
    if (!S.beltRunning) { await startBelt(); S.beltRunning = true; }
    const rs = await cmd(C.cmdSpeed(devSpeed(speed)));
    const ri = await cmd(C.cmdIncline(incl));
    if (!rs.ok || !ri.ok) showAlarm(`Bieżnia odrzuciła komendę: prędkość ${rs.text}, nachylenie ${ri.text}`, 4000);
    return ri;
  }
  async function hardStop() {
    stopRun(false);
    S.beltRunning = false;
    $('cnt').textContent = 'STOP';
    showRunView(false);
    if (S.transport) { try { await S.transport.write(C.cmdStop(), false); } catch (e) {} }
  }

  // ---------- UI helpers ----------
  function setConn(txt, cls) { const e = $('conn'); e.textContent = txt; e.className = 'pill ' + (cls || ''); }
  let alarmTimer = null;
  function showAlarm(msg, autoHideMs) {
    const a = $('alarm'); a.textContent = msg; a.hidden = false;
    if (alarmTimer) clearTimeout(alarmTimer);
    if (autoHideMs) alarmTimer = setTimeout(() => { a.hidden = true; }, autoHideMs);
  }
  function hideAlarm() { $('alarm').hidden = true; }
  function onData(d) {
    Object.assign(S.last, d);
    if (d.speed !== undefined && S.target.speed && S.beltRunning && d.speed > 0.5) {
      S.dev = Math.abs(d.speed - S.target.speed) > 0.4 ? (S.dev || 0) + 1 : 0;
      if (S.dev === 12) showAlarm(`Uwaga: bieżnia jedzie ${d.speed.toFixed(1)} km/h, cel ${S.target.speed.toFixed(1)} km/h`, 6000);
    }
    refreshLive();
  }
  function refreshLive() {
    const d = S.last;
    const sp = d.speed !== undefined ? d.speed.toFixed(1) : '–', inc = d.incline !== undefined ? d.incline.toFixed(1) : '–';
    $('rSpeedA').textContent = sp; $('rInclA').textContent = inc + (inc === '–' ? '' : '%');
    $('rPace').textContent = d.speed > 0 ? C.kmhToPace(d.speed) : '–';
    if (d.distance !== undefined) $('rDist').textContent = (d.distance / 1000).toFixed(2) + ' km';
    $('mLive').textContent = `bieżnia: ${sp} km/h` + (d.speed > 0 ? ` (${C.kmhToPace(d.speed)}/km)` : '') + `, nachylenie ${inc}%, dystans ${d.distance !== undefined ? (d.distance / 1000).toFixed(2) : '–'} km` + (S.target.speed != null ? ` · cel ${S.target.speed.toFixed(1)} km/h, ${S.target.incl.toFixed(1)}%` : '');
  }

  // ---------- połączenie ----------
  function afterConnected(label, cls) {
    S.connected = true; S.transport.onData = onData; S.transport.onDisc = onDisconnected;
    setConn(label, cls); $('bDisc').disabled = false; $('bConnect').disabled = true; $('bSim').disabled = true;
    updateStartEnabled();
  }
  $('bConnect').onclick = async () => {
    initAudio();
    if (!navigator.bluetooth) { showAlarm('Ta przeglądarka nie obsługuje Web Bluetooth. Użyj Bluefy (iPhone) lub Chrome.', 8000); return; }
    S.sim = false; S.transport = BleTransport();
    try { setConn('łączenie…'); await S.transport.connect(); afterConnected('połączono: ' + S.transport.name, 'ok'); }
    catch (e) { setConn('rozłączono'); showAlarm('Nie udało się połączyć: ' + describe(e), 0); dbg('KONIEC: ' + describe(e)); }
  };
  $('bSim').onclick = async () => {
    initAudio(); S.sim = true; S.transport = SimTransport(); await S.transport.connect();
    afterConnected('SYMULACJA (bez bieżni)', 'sim');
  };
  $('bDisc').onclick = async () => {
    await hardStop();
    S.connected = false;
    if (S.transport) S.transport.disconnect(); S.transport = null; setConn('rozłączono'); $('bDisc').disabled = true; $('bConnect').disabled = false; $('bSim').disabled = false; updateStartEnabled();
  };
  let reconnecting = false;
  async function onDisconnected() {
    if (!S.connected || S.sim) return;
    S.connected = false; setConn('ROZŁĄCZONO', 'bad');
    const running = !!S.run;
    showAlarm('ROZŁĄCZONO z bieżnią' + (running ? ' W TRAKCIE PROGRAMU. Taśma pewnie dalej jedzie: zatrzymaj ją ręcznie na bieżni.' : '.'));
    if (running) alarmLoop();
    if (reconnecting) return; reconnecting = true;
    for (let i = 0; i < 60 && !S.connected && S.transport; i++) {
      await new Promise(r => setTimeout(r, 3000));
      try {
        await S.transport.reconnect();
        S.connected = true; S.transport.onData = onData; setConn('połączono (wznowiono)', 'ok'); hideAlarm();
        if (S.run && S.target.speed) { S.beltRunning = true; await cmd(C.cmdRequestControl()); await cmd(C.cmdSpeed(devSpeed(S.target.speed))); await cmd(C.cmdIncline(S.target.incl)); }
        break;
      } catch (e) {}
    }
    reconnecting = false;
  }
  function alarmLoop() { if (!S.connected && S.run) { beep(1000, 400); setTimeout(alarmLoop, 1000); } }

  // ---------- program ----------
  const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  function renderProgram() {
    const p = S.prog; const sum = $('progSum');
    if (!p) { sum.innerHTML = ''; $('rGraph').innerHTML = ''; return; }
    let html = `<div style="margin:8px 0"><b>${esc(p.name)}</b> · ${p.steps.length} kroków · ${C.fmtTime(p.total)}</div><table><tr><th>#</th><th>krok</th><th>czas</th><th>km/h</th><th>tempo</th><th>nach.</th></tr>`;
    p.steps.forEach(s => { html += `<tr id="st${s.idx}"><td>${s.idx + 1}</td><td>${esc(s.label)}${s.rounds ? ` ${s.round}/${s.rounds}` : ''}</td><td>${C.fmtTime(s.dur)}</td><td>${s.speed.toFixed(1)}</td><td>${C.kmhToPace(s.speed)}</td><td>${s.incl.toFixed(1)}%</td></tr>`; });
    sum.innerHTML = html + '</table>';
    // wykres profilu: szerokość = czas, wysokość = nachylenie (min. 10% wysokości), kolor = prędkość
    const maxI = Math.max(10, ...p.steps.map(s => s.incl)), minV = Math.min(...p.steps.map(s => s.speed)), maxV = Math.max(...p.steps.map(s => s.speed));
    let acc = 0, g = '';
    p.steps.forEach(s => {
      const hue = maxV > minV ? 200 - Math.round(((s.speed - minV) / (maxV - minV)) * 160) : 120;
      g += `<div class="seg" id="sg${s.idx}" style="left:${(acc / p.total * 100).toFixed(2)}%;width:${(s.dur / p.total * 100).toFixed(2)}%;height:${Math.max(10, s.incl / maxI * 100).toFixed(0)}%;background:hsl(${hue},70%,45%)"></div>`;
      acc += s.dur;
    });
    $('rGraph').innerHTML = g + '<div class="mark" id="rMark" style="left:0"></div>';
  }
  function checkProgram() {
    const p = C.parseProgram($('progText').value);
    $('progErr').textContent = ''; $('progWarn').textContent = '';
    S.prog = null;
    if (p.errors.length) { $('progErr').textContent = p.errors.join('\n'); renderProgram(); updateStartEnabled(); return; }
    const v = C.validateProgram(p, S.limits);
    if (v.length) { $('progErr').textContent = 'Program przekracza limity:\n' + v.join('\n'); renderProgram(); S.prog = null; updateStartEnabled(); return; }
    S.prog = p; $('rTotal').textContent = 'z ' + C.fmtTime(p.total);
    try { localStorage.setItem('lastProgram', $('progText').value); } catch (e) {}
    renderProgram(); updateStartEnabled();
  }
  $('bParse').onclick = checkProgram;

  // biblioteka programów (localStorage): wczytane pliki, domyślnie dzisiejszy wg daty w nazwie pliku
  function loadLib() { try { return JSON.parse(localStorage.getItem('lib') || '[]'); } catch (e) { return []; } }
  function saveLib(lib) { try { localStorage.setItem('lib', JSON.stringify(lib)); } catch (e) { showAlarm('Nie udało się zapisać listy programów (pamięć przeglądarki).', 4000); } }
  function refreshSelect(selectedId) {
    const lib = loadLib().sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));
    const sel = $('progSel');
    sel.innerHTML = lib.length ? lib.map(x => `<option value="${esc(x.id)}">${esc((x.date || 'bez daty') + ' · ' + x.name)}</option>`).join('') : '<option value="">(brak programów: wczytaj pliki)</option>';
    if (!lib.length) return;
    let pick = lib.find(x => x.id === selectedId) || C.pickProgram(lib, C.localYmd());
    sel.value = pick.id;
    chooseFromLib(pick.id);
  }
  function chooseFromLib(id) {
    const x = loadLib().find(y => y.id === id); if (!x) return;
    $('progText').value = x.text; checkProgram();
    const today = C.localYmd();
    $('progWarn').textContent = x.date && x.date !== today ? `Uwaga: program z datą ${x.date}, dziś jest ${today}.` : '';
  }
  $('progSel').onchange = () => chooseFromLib($('progSel').value);
  $('bFile').onclick = () => $('file').click();
  $('file').onchange = async (e) => {
    const files = Array.from(e.target.files || []); if (!files.length) return;
    const lib = loadLib(); let lastId = null;
    for (const f of files) {
      const text = await f.text();
      const pr = C.parseProgram(text);
      const name = pr.errors.length ? f.name + ' (błąd w pliku)' : pr.name;
      const x = { id: f.name, date: C.dateFromName(f.name), name, text };
      const i = lib.findIndex(y => y.id === x.id); if (i >= 0) lib[i] = x; else lib.push(x);
      lastId = x.id;
    }
    saveLib(lib);
    refreshSelect(files.length === 1 ? lastId : null);
    showAlarm(`Wczytano plików: ${files.length}.`, 2500);
    e.target.value = '';
  };
  $('bClearLib').onclick = () => { if (confirm('Usunąć wszystkie wczytane programy z listy?')) { saveLib([]); S.prog = null; $('progText').value = ''; renderProgram(); refreshSelect(); updateStartEnabled(); } };
  try { const lp = localStorage.getItem('lastProgram'); if (lp) { $('progText').value = lp; } } catch (e) {}
  refreshSelect();
  function showRunView(on) { $('viewRun').hidden = !on; document.body.style.overflow = on ? 'hidden' : ''; }
  function updateStartEnabled() { $('bStart').disabled = !(S.connected && S.prog && !S.run); }

  $('bM1').onclick = () => { if (S.run) S.run.offset -= 1; };
  $('bP1').onclick = () => { if (S.run) S.run.offset += 1; };

  async function logRow(t, st) {
    S.log.push({ t: Math.round(t), tSpeed: S.target.speed, tIncl: S.target.incl, step: st ? st.idx + 1 : '', speed: S.last.speed, incline: S.last.incline, distance: S.last.distance, hr: S.last.hr });
    if (S.log.length % 15 === 0) saveLog();
  }
  function saveLog() { try { localStorage.setItem('lastLog', C.toCSV(S.log)); } catch (e) {} showLogInfo(); }
  function showLogInfo() { $('logInfo').textContent = S.log.length ? `bieżący log: ${S.log.length} s` : (localStorage.getItem('lastLog') ? 'zapisany log z poprzedniego treningu' : 'brak danych'); }

  $('bStart').onclick = async () => {
    if (!S.connected || !S.prog || S.run) return;
    initAudio(); wakeLock();
    S.log = []; hideAlarm();
    $('bStart').disabled = true; S.starting = true; S.cancelStart = false;
    showRunView(true); resetRunView();
    for (let i = COUNTDOWN_START; i > 0; i--) {
      $('cnt').textContent = `Start za ${i} s: stań na bokach taśmy`; beep(i === 1 ? 1200 : 800, 200);
      await new Promise(r => setTimeout(r, 1000));
      if (!S.connected || S.cancelStart) { S.starting = false; $('cnt').textContent = S.cancelStart ? 'STOP' : ''; updateStartEnabled(); return; }
    }
    // najpierw uruchom taśmę (wybudzenie + odliczanie 3-2-1 bieżni), dopiero potem rusza czas programu
    $('cnt').textContent = 'Taśma startuje… (wybudzenie i odliczanie bieżni)';
    const started = await startBelt();
    if (!started || S.cancelStart || !S.connected) { S.starting = false; $('cnt').textContent = S.cancelStart ? 'STOP' : 'Taśma nie wystartowała'; updateStartEnabled(); return; }
    S.beltRunning = true;
    for (let i = 4; i > 0; i--) {
      $('cnt').textContent = `Taśma jedzie 0,8 km/h: wejdź na nią, program za ${i} s`; beep(i === 1 ? 1200 : 800, 150);
      await new Promise(r => setTimeout(r, 1000));
      if (!S.connected || S.cancelStart) { S.starting = false; $('cnt').textContent = S.cancelStart ? 'STOP' : ''; updateStartEnabled(); return; }
    }
    S.starting = false;
    $('cnt').textContent = '';
    S.run = { t0: performance.now(), offset: 0, lastIdx: -1, lastSec: -1, ended: false };
    beep(1400, 500);
    S.run.timer = setInterval(tick, 250);
    tick();
    updateStartEnabled();
  };

  async function tick() {
    const r = S.run; if (!r) return;
    const t = (performance.now() - r.t0) / 1000 + r.offset;
    const tt = Math.max(0, t);
    const st = C.stepAt(S.prog, tt);
    $('rTime').textContent = C.fmtTime(tt);
    $('rTotFill').style.width = Math.min(100, tt / S.prog.total * 100).toFixed(1) + '%';
    const mark = $('rMark'); if (mark) mark.style.left = Math.min(100, tt / S.prog.total * 100).toFixed(2) + '%';
    if (st.done) {
      if (!r.ended) {
        r.ended = true; beep(1400, 800);
        $('rLabel').textContent = 'KONIEC'; $('rRound').textContent = 'taśma 3 km/h, zatrzymaj przyciskiem STOP'; $('rRem').textContent = '0:00';
        $('cnt').textContent = 'KONIEC PROGRAMU';
        applyTarget(END_SPEED, 0);
        saveLog();
      }
      return;
    }
    // zmiana kroku
    if (st.idx !== r.lastIdx) {
      r.lastIdx = st.idx;
      applyTarget(st.step.speed, st.step.incl);
      document.querySelectorAll('#progSum tr.cur').forEach(e => e.classList.remove('cur'));
      const row = $('st' + st.idx); if (row) row.classList.add('cur');
      document.querySelectorAll('#rGraph .seg.cur').forEach(e => e.classList.remove('cur'));
      const sg = $('sg' + st.idx); if (sg) sg.classList.add('cur');
      $('rLabel').textContent = st.step.label;
      $('rRound').textContent = st.step.rounds ? `seria ${st.step.round} z ${st.step.rounds}` : '';
      $('rIdx').textContent = `${st.idx + 1}/${S.prog.steps.length}`;
      $('rNextTxt').textContent = st.next ? `${st.next.label} · ${st.next.speed.toFixed(1)} km/h · ${st.next.incl.toFixed(1)}%` : 'koniec programu';
    }
    $('rRem').textContent = C.fmtTime(st.remaining);
    $('rStepFill').style.width = Math.min(100, st.elapsedInStep / st.step.dur * 100).toFixed(1) + '%';
    // odliczanie przed zmianą kroku (kafel "następny krok" + sygnał dźwiękowy)
    const rem = Math.ceil(st.remaining);
    $('rNextIn').textContent = 'za ' + C.fmtTime(st.remaining);
    if ((st.next || !st.next) && rem <= 5 && rem >= 1 && Math.floor(tt) !== r.lastSec) beep(rem === 1 ? 1200 : (st.next ? 700 : 900), 150);
    if (Math.floor(tt) !== r.lastSec) { r.lastSec = Math.floor(tt); logRow(tt, st.step); }
  }
  function resetRunView() {
    ['rLabel', 'rRound', 'rRem', 'rNextTxt', 'rNextIn', 'rIdx'].forEach(i => { $(i).textContent = i === 'rRem' ? '0:00' : (i === 'rLabel' ? 'start' : ''); });
    $('rTime').textContent = '0:00'; $('rStepFill').style.width = '0'; $('rTotFill').style.width = '0';
    document.querySelectorAll('#rGraph .seg.cur').forEach(e => e.classList.remove('cur'));
    if (S.prog) { $('rTotal').textContent = 'z ' + C.fmtTime(S.prog.total); $('rNextTxt').textContent = S.prog.steps[0].label + ' · ' + S.prog.steps[0].speed.toFixed(1) + ' km/h · ' + S.prog.steps[0].incl.toFixed(1) + '%'; $('rSpeedT').textContent = '–'; $('rInclT').textContent = '–'; }
    const m = $('rMark'); if (m) m.style.left = '0';
  }
  function stopRun(keepLog) {
    if (S.starting) S.cancelStart = true;
    if (S.run) { clearInterval(S.run.timer); S.run = null; }
    if (S.wake) { try { S.wake.release(); } catch (e) {} S.wake = null; }
    if (!keepLog) saveLog();
    updateStartEnabled();
  }
  $('bStop').onclick = () => { hardStop(); };

  // ---------- ręcznie ----------
  document.querySelectorAll('button[data-s]').forEach(b => b.onclick = () => {
    if (!S.connected) return;
    const base = S.target.speed != null ? S.target.speed : (S.last.speed || 0);
    const baseI = S.target.incl != null ? S.target.incl : (S.last.incline || 0);
    applyTarget(Math.round((base + parseFloat(b.dataset.s)) * 10) / 10, baseI);
  });
  document.querySelectorAll('button[data-i]').forEach(b => b.onclick = () => {
    if (!S.connected) return;
    const base = S.target.speed != null ? S.target.speed : (S.last.speed || 0);
    const baseI = S.target.incl != null ? S.target.incl : (S.last.incline || 0);
    applyTarget(base, Math.round((baseI + parseFloat(b.dataset.i)) * 10) / 10);
  });
  $('bManStart').onclick = () => { if (S.connected) { initAudio(); applyTarget(3.0, S.target.incl || 0); } };

  // ---------- limity ----------
  $('limS').value = S.limits.maxSpeed; $('limI').value = S.limits.maxIncline;
  $('bLim').onclick = () => {
    const s = parseFloat($('limS').value), i = parseFloat($('limI').value);
    if (!(s >= 1 && s <= C.DEVICE_MAX.speed) || !(i >= 0 && i <= C.DEVICE_MAX.incline)) { showAlarm(`Limity poza zakresem bieżni (1–${C.DEVICE_MAX.speed} km/h, 0–${C.DEVICE_MAX.incline}%).`, 5000); return; }
    if ((s > C.DEFAULT_LIMITS.maxSpeed || i > C.DEFAULT_LIMITS.maxIncline) && !confirm(`Podnosisz limity powyżej domyślnych (${C.DEFAULT_LIMITS.maxSpeed} km/h, ${C.DEFAULT_LIMITS.maxIncline}%). Na pewno?`)) return;
    S.limits = { maxSpeed: s, maxIncline: i };
    try { localStorage.setItem('limits', JSON.stringify(S.limits)); } catch (e) {}
    showAlarm('Zapisano limity.', 2500);
    if ($('progText').value) checkProgram();
  };

  // ---------- log ----------
  function currentCSV() { return S.log.length ? C.toCSV(S.log) : (localStorage.getItem('lastLog') || ''); }
  $('bShare').onclick = async () => {
    const csv = currentCSV(); if (!csv) { showAlarm('Brak logu.', 2500); return; }
    const name = 'bieznia-log-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.csv';
    try {
      const f = new File([csv], name, { type: 'text/csv' });
      if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return; }
    } catch (e) { if (e.name === 'AbortError') return; }
    $('logText').style.display = 'block'; $('logText').value = csv; showAlarm('Udostępnianie plików niedostępne: skopiuj tekst poniżej.', 5000);
  };
  $('bCopy').onclick = async () => {
    const csv = currentCSV(); if (!csv) return;
    $('logText').style.display = 'block'; $('logText').value = csv;
    try { await navigator.clipboard.writeText(csv); showAlarm('Skopiowano log do schowka.', 2500); } catch (e) { $('logText').select(); }
  };
  $('speedMode').value = S.speedMode;
  $('speedMode').onchange = () => { S.speedMode = $('speedMode').value; try { localStorage.setItem('speedMode', S.speedMode); } catch (e) {} showAlarm('Zapisano tryb prędkości: ' + S.speedMode, 2500); };
  $('bDbgSave').onclick = async () => {
    const t = $('dbg').textContent; if (!t) { showAlarm('Brak diagnostyki.', 2500); return; }
    const name = 'bieznia-diagnostyka-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.txt';
    try {
      const f = new File([t], name, { type: 'text/plain' });
      if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return; }
    } catch (e) { if (e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(t); showAlarm('Udostępnianie plików niedostępne, skopiowano tekst do schowka.', 4000); } catch (e) { showAlarm('Nie udało się zapisać ani skopiować.', 3000); }
  };
  $('bDbg').onclick = async () => { const t = $('dbg').textContent; try { await navigator.clipboard.writeText(t); showAlarm('Skopiowano diagnostykę.', 2500); } catch (e) { showAlarm('Nie udało się skopiować, zaznacz tekst ręcznie.', 3000); } };
  // automatyczne połączenie z zapamiętaną bieżnią po otwarciu strony (bez listy; jeśli się nie uda, zostaje przycisk)
  (async function autoConnect() {
    if (!navigator.bluetooth || !navigator.bluetooth.getDevices || !localStorage.getItem('devId')) return;
    S.transport = BleTransport(); S.sim = false; $('bConnect').disabled = true;
    setConn('szukam bieżni…');
    let ok = false;
    try { ok = await S.transport.tryRemembered(); } catch (e) { dbg('auto: ' + describe(e)); }
    if (ok && !S.connected) afterConnected('połączono: ' + S.transport.name, 'ok');
    else if (!ok) { S.transport = null; setConn('rozłączono'); $('bConnect').disabled = false; }
  })();
  dbg('aplikacja ' + VERSION + ', przeglądarka: ' + navigator.userAgent);
  showLogInfo();
  window.__S = S; // do testów
})();
