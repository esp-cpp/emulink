// Emulator Console: the web app the emulators advertise as their WebUSB
// landing page. Shared, byte for byte, by esp-box-emu and tab5-emu.
import { BUTTONS, Control, ControlError, DEVICES, MODULE, PID, ROOT, UsbLink, VID, rgb565ToImageData, sendUpdate } from "./link.js";
import { CHIPS, MANIFEST_PATH, checkImages, chipKey, flashImages, hexAddr, imageHeader, localOffsets, parseManifest,
         parseOffset, requestRomPort, romTransport, isPlaceholderCore, coreImageCrc, appElfSha256 } from "./flasher.js";

const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : String(kid));
  return e;
};

// the consoles' accent colors (rom_info.cpp, both firmwares)
const CONSOLE_COLORS = {
  nes: "#B22222", snes: "#6A5ACD", gb: "#5B7F3A", gbc: "#8E44AD", sms: "#1F5FAF", gg: "#4F6D8F",
  genesis: "#C8102E", msx: "#3A7D7D", pc: "#5A6B7B", pico8: "#FF004D", gba: "#4B3FA8", playstation: "#2E6DB4",
  other: "#606060",
};
const ESPP_APPS = "https://esp-cpp.github.io/espp/apps/";

const state = {
  link: null, ctl: null, discovery: null, status: null, roms: [], romsLoaded: false,
  tab: "dashboard", statusTimer: null, lastFrames: null, fpsHistory: [], memHistory: [],
  filter: "", search: "", cwd: ROOT, files: [], live: false, lastShot: null, slot: 1,
  boxart: new Map(), boxartQueue: [], boxartBusy: false, settings: null, serial: null,
  // a device that comes back is opened again without the chooser, unless the
  // page let go of it on purpose (Disconnect, or a hand-off to another app)
  autoReconnect: true,
  session: 0, // bumped on every disconnect: replies for an older one are dropped
};

// ------------------------------------------------------------------ helpers --
function toast(text, err = false) {
  const t = $("toast");
  t.textContent = text; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), err ? 6000 : 3000);
}

function confirmModal(title, text, ok = "OK") {
  return new Promise((resolve) => {
    $("modalTitle").textContent = title; $("modalText").textContent = text; $("modalOk").textContent = ok;
    // the page behind is inert (no Tab or clicks into it) until the answer
    confirmModal.pending?.(false); // (a question still open is answered "no")
    const back = [...document.body.children].filter((e) => e !== $("modal") && e !== $("toast") && !e.inert);
    const opener = document.activeElement;
    for (const e of back) e.inert = true;
    $("modal").hidden = false; $("modalOk").focus();
    const done = (v) => {
      confirmModal.pending = null;
      $("modal").hidden = true; $("modalOk").onclick = $("modalCancel").onclick = $("modal").onkeydown = null;
      for (const e of back) e.inert = false;
      opener?.focus?.();
      resolve(v);
    };
    $("modalOk").onclick = () => done(true);
    $("modalCancel").onclick = () => done(false);
    confirmModal.pending = done;
    $("modal").onkeydown = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); done(false); }
      // Tab stays on the two buttons
      if (ev.key === "Tab") { ev.preventDefault(); (document.activeElement === $("modalOk") ? $("modalCancel") : $("modalOk")).focus(); }
    };
  });
}

const fmtBytes = (n) => n == null ? "—" : n >= 1 << 20 ? (n / (1 << 20)).toFixed(2) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B";
const fmtUptime = (ms) => {
  if (ms == null) return "—";
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return (d ? d + "d " : "") + (d || hh ? hh + "h " : "") + m + "m " + (s % 60) + "s";
};
const basename = (p) => p.split("/").filter(Boolean).pop() || p;
const dirname = (p) => p.replace(/\/[^/]*\/?$/, "") || ROOT;
const badge = (key, name) => h("span", { class: "badge", style: `background:${CONSOLE_COLORS[key] || CONSOLE_COLORS.other}` }, name || key);

async function guarded(fn, okText) {
  try {
    const r = await fn();
    if (okText) toast(okText);
    return r;
  } catch (e) {
    toast(e.message || String(e), true);
    return undefined;
  }
}

function download(name, data, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// -------------------------------------------------------------- connection --
async function connect(device) {
  if (state.link) await disconnect();
  setPill("", "Connecting…");
  let link;
  try {
    link = device ? new UsbLink(device) : await UsbLink.request();
    await link.open();
  } catch (e) {
    setPill("", "Not connected");
    if (e && e.name === "NotFoundError") return; // the chooser was closed
    const busy = /claim|access|busy|in use/i.test(String(e.message || e));
    toast(busy ? "The link is in use: close emulink (or another tab using it) and connect again." : (e.message || String(e)), true);
    try { await link?.close(); } catch (_) {}
    return;
  }
  state.link = link;
  state.ctl = new Control(link);
  state.autoReconnect = true;
  // input a page lost track of (its link died with a button held) is let go
  state.ctl.buttons(0, 0).catch(() => {});
  link.onclose = () => onLinkLost();
  try { state.discovery = await link.discover(); } catch (_) { state.discovery = null; }
  if (state.link !== link) return; // (lost while discovering: already shown as disconnected)
  try { localStorage.setItem("emu-console-serial", link.serial); } catch (_) {}
  $("connectBtn").hidden = true; $("disconnectBtn").hidden = false;
  $("welcome").hidden = true;
  $("deviceSub").textContent = `${link.known.name} · ${link.serial || "?"}`;
  document.title = `${link.known.name} · Emulator Console`;
  const control = state.discovery?.modules.find((m) => m.id === MODULE.CONTROL);
  if (state.discovery && !control) toast("This device has no emulator control module", true);
  else if (control && control.version < 4) toast(`Firmware speaks control protocol ${control.version}: update it for every feature here (4).`, true);
  showTab(state.tab);
  flash.onConnected();
  update.onConnected();
  if (state.tab !== "library") loadLibrary().catch(() => {}); // (the names for the status)
  pollStatus();
  state.statusTimer = setInterval(pollStatus, 1000);
}

async function disconnect() {
  clearInterval(state.statusTimer); state.statusTimer = null;
  stopLive();
  const link = state.link, ctl = state.ctl;
  state.session++;
  state.link = null; state.ctl = null; state.status = null; state.romsLoaded = false; state.settings = null;
  // a button held from this page would stay pressed in the game
  if (heldMask && ctl) {
    await Promise.race([ctl.buttons(0, 0).catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  }
  releasePad();
  clearDeviceCaches();
  cores.reset();
  if (link) { link.onclose = null; await link.close(); }
  $("connectBtn").hidden = false; $("disconnectBtn").hidden = true;
  showTab(state.tab); // (the welcome, or the full flash, which works without the link)
  setPill("", "Not connected");
  $("deviceSub").textContent = "esp-box-emu · tab5-emu over USB";
}

function onLinkLost() {
  const serial = state.link?.serial;
  disconnect().then(() => {
    setPill("warn", "Disconnected");
    if (!state.autoReconnect) return; // (handed off: the updater went down with it)
    state.waitingFor = serial;
    if (flash.takeLinkLoss()) { setPill("warn", "Download mode"); return; } // (asked for: the full flash's step 1)
    toast("The device went away (restarted or unplugged); it reconnects when it is back.");
  });
}

// Images and the last screenshot belong to the device (and SD card) they came
// from: another board can have the same paths.
function clearDeviceCaches() {
  for (const url of state.boxart.values()) if (url) URL.revokeObjectURL(url);
  state.boxart.clear();
  for (const { done } of state.boxartQueue.splice(0)) done(null);
  state.lastShot = null;
  const c = $("screen"); c.getContext("2d").clearRect(0, 0, c.width, c.height);
  $("screenInfo").textContent = ""; $("savePngBtn").disabled = true;
}

// a device that comes back (after a restart) is opened again without the chooser
if (navigator.usb) {
  navigator.usb.addEventListener("connect", (ev) => {
    const ok = () => state.autoReconnect && !state.link && DEVICES[ev.device.serialNumber] &&
      (!state.waitingFor || ev.device.serialNumber === state.waitingFor);
    if (ok()) setTimeout(() => { if (ok()) connect(ev.device); }, 1200);
  });
}

function setPill(cls, text) {
  const p = $("statusPill");
  p.className = "pill" + (cls ? " " + cls : ""); p.textContent = text;
}

async function autoConnect() {
  const q = new URLSearchParams(location.search);
  const wanted = q.get("serial") || (() => { try { return localStorage.getItem("emu-console-serial"); } catch (_) { return null; } })();
  const devs = await UsbLink.permitted();
  const dev = devs.find((d) => d.serialNumber === wanted) || devs.find((d) => DEVICES[d.serialNumber]);
  if (dev && (q.get("autoconnect") || DEVICES[dev.serialNumber])) connect(dev);
}

// ----------------------------------------------------------------- status --
async function pollStatus() {
  if (!state.ctl || pollStatus.busy || update.sending()) return; // (an update has the link to itself)
  pollStatus.busy = true;
  try {
    const st = await state.ctl.status();
    const now = performance.now();
    if (state.lastFrames) {
      const dt = (now - state.lastFrames.t) / 1000;
      const fps = dt > 0 ? (st.frames_presented - state.lastFrames.n) / dt : 0;
      state.fpsHistory.push(Math.max(0, fps));
      if (state.fpsHistory.length > 120) state.fpsHistory.shift();
    }
    state.lastFrames = { t: now, n: st.frames_presented };
    state.memHistory.push([st.internal_free, st.psram_free]);
    if (state.memHistory.length > 120) state.memHistory.shift();
    const prev = state.status;
    state.status = st;
    renderStatus(prev);
  } catch (e) {
    if (state.link) setPill("warn", "Busy");
  } finally {
    pollStatus.busy = false;
  }
}

function renderStatus(prev) {
  const st = state.status;
  if (!st) return;
  const rom = state.roms.find((r) => r.path === st.rom);
  if (st.usb_drive) setPill("warn", "SD card on the PC");
  else if (st.state === "game") setPill("playing", "Playing " + (rom?.name || basename(st.rom)));
  else setPill("ok", "In the launcher");
  // a game that did not start (from here or the device's own launcher)
  // (counted: the same game failing twice gives the same message)
  if (prev && st.launch_error && (st.launch_failures ?? 0) > (prev.launch_failures ?? 0)) toast(st.launch_error, true);
  cores.onStatus(st, prev);

  $("nowState").textContent = st.state === "game" ? "Playing" : "In the launcher";
  $("nowGame").textContent = st.state === "game" ? (rom?.name || basename(st.rom)) : "No game running";
  $("nowConsole").replaceChildren(st.state === "game" && st.console ? badge(rom?.key, st.console) : "");
  $("nowQuitBtn").hidden = st.state !== "game";
  const art = st.state === "game" && rom?.boxart ? state.boxart.get(rom.boxart) : null;
  if (art) $("nowArt").src = art; else $("nowArt").removeAttribute("src");
  if (st.state === "game" && rom?.boxart && !state.boxart.has(rom.boxart)) queueBoxart(rom.boxart, () => renderStatus());

  const fps = state.fpsHistory.at(-1);
  $("fps").textContent = fps == null ? "—" : fps.toFixed(1) + " / s";
  $("dropped").textContent = st.frames_dropped;
  $("gameFrames").textContent = st.state === "game" ? st.game_frames : "—";
  drawSpark($("fpsSpark"), [state.fpsHistory], ["#3e8ef7"]);
  const memRow = (label, free, largest, min) => h("div", { class: "mem-row" },
    h("span", {}, label),
    h("span", { class: "num strong" }, fmtBytes(free) + " free"),
    h("span", { class: "num" }, `largest ${fmtBytes(largest)}` + (min != null ? ` · lowest ${fmtBytes(min)}` : "")));
  $("memRows").replaceChildren(
    memRow("Internal", st.internal_free, st.internal_largest, st.internal_min_free),
    memRow("PSRAM", st.psram_free, st.psram_largest, st.psram_min_free),
    memRow("DMA", st.dma_free, st.dma_largest, null));
  drawSpark($("memSpark"), [state.memHistory.map((m) => m[0]), state.memHistory.map((m) => m[1])], ["#30a46c", "#f5a524"]);
  $("fw").textContent = st.firmware; $("built").textContent = st.built;
  $("partition").textContent = st.partition + (st.elf_sha256 ? ` · ${st.elf_sha256}` : "");
  $("uptime").textContent = fmtUptime(st.uptime_ms);
  $("reset").textContent = ({ 1: "power-on", 3: "software", 4: "panic", 5: "interrupt WDT", 6: "task WDT", 7: "other WDT", 9: "brownout", 11: "USB" })[st.reset_reason] || `#${st.reset_reason}`;
  $("driveText").textContent = st.usb_drive ? "The PC has the SD card (a USB drive)." : "The emulator has the SD card.";
  $("driveBtn").textContent = st.usb_drive ? "Take the SD card back" : "Give the SD card to this PC";
  $("panicCard").hidden = !st.last_panic;
  $("panicText").textContent = st.last_panic || "";
  $("coredumpLink").href = handoffUrl("coredump_console.html", MODULE.COREDUMP);
  // the game started or ended: the list, the screen and the buttons follow
  if (prev && (prev.state !== st.state || prev.rom !== st.rom)) {
    if (state.tab === "library") renderLibrary();
    if (state.tab === "screen" && !state.live) capture();
  }
  if (prev?.usb_drive && !st.usb_drive) forgetBoxartFailures();
  if (prev && prev.filter !== st.filter && state.tab === "library") { state.filter = st.filter || ""; renderLibrary(); }
}

function drawSpark(canvas, series, colors) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth || 300, hh = canvas.clientHeight || 56;
  if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = hh * dpr; }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hh);
  series.forEach((s, k) => {
    if (s.length < 2) return;
    const max = Math.max(...s) * 1.1 || 1, min = 0;
    g.strokeStyle = colors[k]; g.lineWidth = 1.5; g.beginPath();
    s.forEach((v, i) => {
      const x = (i / (s.length - 1)) * w, y = hh - 2 - ((v - min) / (max - min)) * (hh - 4);
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    });
    g.stroke();
  });
}

// ------------------------------------------------------------------- tabs --
function showTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll("#tabs button")) b.classList.toggle("active", b.dataset.tab === tab);
  // (on a phone the tab row scrolls: keep the chosen tab in view)
  const bar = $("tabs"), btn = bar.querySelector(`button[data-tab="${tab}"]`);
  if (btn && (btn.offsetLeft < bar.scrollLeft || btn.offsetLeft + btn.offsetWidth > bar.scrollLeft + bar.clientWidth)) bar.scrollLeft = btn.offsetLeft - 16;
  // without the link only the full flash works (a device in download mode, or
  // one that does not start, has no link)
  const shown = state.link ? tab : tab === "flash" ? "flash" : null;
  $("welcome").hidden = !!shown;
  for (const p of document.querySelectorAll("[data-panel]")) p.hidden = p.dataset.panel !== shown;
  if (tab === "flash") flash.open();
  if (!state.link) return;
  if (tab !== "screen") stopLive();
  if (tab === "library") loadLibrary();
  if (tab === "files") loadFiles(state.cwd);
  if (tab === "settings") loadSettings();
  if (tab === "system") loadSystem();
  if (tab === "screen" && !state.lastShot) capture();
}

// ----------------------------------------------------------------- screen --
async function capture() {
  if (!state.ctl || capture.busy) return;
  capture.busy = true;
  const prog = $("screenProgress");
  const t0 = performance.now(), session = state.session;
  try {
    const f = await state.ctl.frame((n, total) => { prog.hidden = false; prog.max = total; prog.value = n; });
    if (session !== state.session) return; // (disconnected meanwhile)
    const c = $("screen");
    c.width = f.width; c.height = f.height;
    c.getContext("2d").putImageData(rgb565ToImageData(f.data, f.width, f.height, f.format === "rgb565be"), 0, 0);
    state.lastShot = f;
    $("screenInfo").textContent = `${f.source === "launcher" ? "Launcher" : "Game"} · ${f.width}×${f.height} · ${Math.round(performance.now() - t0)} ms`;
    $("savePngBtn").disabled = false;
  } catch (e) {
    $("screenInfo").textContent = e.message || String(e);
  } finally {
    prog.hidden = true;
    capture.busy = false;
  }
}

async function liveLoop() {
  while (state.live && state.ctl && state.tab === "screen") {
    await capture();
    await new Promise((r) => setTimeout(r, 150));
  }
}
function stopLive() { state.live = false; $("liveToggle").checked = false; }

// The screenshot is a touch screen: a press, a drag and a release on it are a
// finger on the device's screen at the same spot (in the frame's pixels; one
// touch request in flight at a time, the latest position wins)
function initScreenTouch() {
  const c = $("screen");
  let down = false, sending = false, pending = null;
  const send = async (fingers, x, y) => {
    pending = [fingers, x, y];
    if (sending) return;
    sending = true;
    try {
      while (pending && state.ctl) {
        const [f, px, py] = pending;
        pending = null;
        await state.ctl.touch(f, px, py, { frame: true });
      }
    } catch (e) {
      toast("Touch: " + (e.message || e), true);
    } finally {
      sending = false;
      pending = null;
    }
  };
  const at = (ev) => {
    const r = c.getBoundingClientRect();
    return [Math.floor((ev.clientX - r.left) * c.width / r.width), Math.floor((ev.clientY - r.top) * c.height / r.height)];
  };
  c.addEventListener("pointerdown", (ev) => {
    if (!state.ctl || !state.lastShot) return;
    ev.preventDefault();
    c.setPointerCapture?.(ev.pointerId);
    down = true;
    send(1, ...at(ev));
  });
  c.addEventListener("pointermove", (ev) => { if (down) send(1, ...at(ev)); });
  const up = () => {
    if (!down) return;
    down = false;
    send(0, 0, 0);
    if (!state.live) setTimeout(capture, 300); // what the touch did
  };
  c.addEventListener("pointerup", up);
  c.addEventListener("pointercancel", up);
  c.addEventListener("lostpointercapture", up);
}

let heldMask = 0;
const setButtons = (mask) => {
  heldMask = mask;
  if (state.ctl) state.ctl.buttons(mask, 0).catch((e) => toast("Buttons: " + (e.message || e), true));
};
// forget the held buttons (the link is going: the device side is released by the caller)
function releasePad() {
  heldMask = 0;
  for (const b of document.querySelectorAll("#pad .down-now")) b.classList.remove("down-now");
}
function initPad() {
  for (const b of document.querySelectorAll("#pad [data-btn]")) {
    const bit = BUTTONS[b.dataset.btn];
    const down = (ev) => { ev.preventDefault(); b.classList.add("down-now"); b.setPointerCapture?.(ev.pointerId); setButtons(heldMask | bit); };
    const up = () => { if (!(heldMask & bit)) return; b.classList.remove("down-now"); setButtons(heldMask & ~bit); };
    b.addEventListener("pointerdown", down);
    b.addEventListener("pointerup", up);
    b.addEventListener("pointercancel", up);
    b.addEventListener("lostpointercapture", up);
    // the keyboard's activation keys on a focused pad button press that button
    const activate = (ev) => ev.key === "Enter" || ev.key === " ";
    b.addEventListener("keydown", (ev) => {
      if (!activate(ev)) return;
      ev.preventDefault(); ev.stopPropagation();
      if (!ev.repeat) { b.classList.add("down-now"); setButtons(heldMask | bit); }
    });
    b.addEventListener("keyup", (ev) => { if (activate(ev)) { ev.stopPropagation(); up(); } });
    b.addEventListener("blur", up);
  }
  const keys = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", z: "a", x: "b", a: "x", s: "y", q: "l", w: "r", Enter: "start", Shift: "select" };
  const keyBit = (ev) => BUTTONS[keys[ev.key] || keys[ev.key.toLowerCase()]];
  addEventListener("keydown", (ev) => {
    if (state.tab !== "screen" || (ev.target instanceof Element && ev.target.matches("input, select, textarea")) || ev.repeat) return;
    // (Enter / Space on a focused control activate it: Save, Load, Capture...)
    if ((ev.key === "Enter" || ev.key === " ") && ev.target instanceof Element && ev.target.closest("button, a")) return;
    const bit = keyBit(ev);
    if (!bit) return;
    ev.preventDefault(); setButtons(heldMask | bit);
  });
  addEventListener("keyup", (ev) => {
    const bit = keyBit(ev);
    if (bit && heldMask & bit) setButtons(heldMask & ~bit);
  });
  addEventListener("blur", () => { if (heldMask) setButtons(0); });
}

// ---------------------------------------------------------------- library --
async function loadLibrary(force = false) {
  if (!state.ctl) return;
  if (!state.romsLoaded || force) {
    const roms = await guarded(() => state.ctl.roms());
    if (!roms) return;
    state.roms = roms; state.romsLoaded = true;
    forgetBoxartFailures();
    state.filter = state.status?.filter || "";
    const folders = [...new Set(roms.map((r) => dirname(r.path).slice(ROOT.length + 1)).filter(Boolean))].sort();
    $("folders").replaceChildren(...folders.map((f) => h("option", { value: f })));
  }
  renderLibrary();
}

function renderLibrary() {
  const consoles = [];
  for (const r of state.roms) {
    let c = consoles.find((x) => x.key === r.key);
    if (!c) consoles.push(c = { key: r.key, name: r.console, n: 0 });
    c.n++;
  }
  const chip = (key, name, n) => h("button", { class: "chip" + (state.filter === key ? " active" : ""), onclick: () => pickFilter(key) },
    key ? h("span", { class: "dot", style: `background:${CONSOLE_COLORS[key] || CONSOLE_COLORS.other}` }) : null, name, h("span", { class: "n" }, n));
  $("chips").replaceChildren(chip("", "All consoles", state.roms.length), ...consoles.map((c) => chip(c.key, c.name, c.n)));

  const q = state.search.trim().toLowerCase();
  const playing = state.status?.state === "game" ? state.status.rom : null;
  const groups = consoles.filter((c) => !state.filter || c.key === state.filter).map((c) => {
    const games = state.roms.filter((r) => r.key === c.key && (!q || r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)));
    if (!games.length) return null;
    return h("section", { class: "lib-group" },
      h("h3", {}, badge(c.key, c.name), h("span", { class: "muted small" }, games.length + (games.length === 1 ? " game" : " games"))),
      h("div", { class: "lib-grid" }, games.map((r) => gameCard(r, playing))));
  }).filter(Boolean);
  $("lib").replaceChildren(...(groups.length ? groups : [h("p", { class: "muted" }, state.roms.length ? "No game matches." : "No games: add metadata.csv to the SD card, or add a game above.")]));
  observeArt();
}

function gameCard(r, playing) {
  const isPlaying = playing === r.path;
  const img = h("img", { alt: "", "data-art": r.boxart || null });
  const cached = r.boxart && state.boxart.get(r.boxart);
  if (cached) img.src = cached;
  return h("article", { class: "game" + (isPlaying ? " playing" : ""), title: r.path },
    h("div", { class: "art" }, r.boxart ? img : "no boxart"),
    h("div", { class: "body" },
      h("div", { class: "title" }, r.name),
      h("div", { class: "actions" },
        isPlaying
          ? h("button", { class: "btn small", onclick: () => guarded(() => state.ctl.quit(), "Quit") }, "Quit")
          : h("button", { class: "btn small primary", disabled: !!playing || state.status?.usb_drive, onclick: () => launch(r) }, "Play"),
        h("button", { class: "btn small", title: "Take it out of metadata.csv (the file stays on the card)", onclick: () => removeGame(r) }, "Remove"))));
}

async function launch(r) {
  await guarded(() => state.ctl.launch(r.path), "Starting " + r.name);
  pollStatus();
}

async function removeGame(r) {
  if (!(await confirmModal("Remove " + r.name + "?", "It is taken out of metadata.csv; the ROM stays on the SD card.", "Remove"))) return;
  if (await guarded(() => state.ctl.addRom(r.path, r.name, "", true), "Removed " + r.name) !== undefined) loadLibrary(true);
}

async function pickFilter(key) {
  state.filter = key;
  renderLibrary();
  if ($("syncFilter").checked) await guarded(() => state.ctl.consoleFilter(key));
}

let artObserver = null;
function observeArt() {
  artObserver?.disconnect();
  artObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target, path = img.dataset.art;
      artObserver.unobserve(img);
      if (!path || img.src) continue;
      queueBoxart(path, (url) => { if (url) img.src = url; });
    }
  }, { rootMargin: "200px" });
  for (const img of document.querySelectorAll("#lib img[data-art]")) if (!img.src) artObserver.observe(img);
}

// Missing box art is not asked for again on every status poll, only once the
// card may have changed: the library reloaded, or the card back from the PC.
function forgetBoxartFailures() {
  for (const [path, url] of state.boxart) if (!url) state.boxart.delete(path);
}

function queueBoxart(path, done) {
  if (state.boxart.has(path)) { done(state.boxart.get(path)); return; }
  state.boxartQueue.push({ path, done });
  pumpBoxart();
}
async function pumpBoxart() {
  if (state.boxartBusy) return;
  state.boxartBusy = true;
  while (state.boxartQueue.length && state.ctl) {
    const { path, done } = state.boxartQueue.shift();
    if (state.boxart.has(path)) { done(state.boxart.get(path)); continue; }
    const session = state.session;
    try {
      const data = await state.ctl.readFile(path);
      if (session !== state.session) { done(null); continue; } // (another connection's now)
      const url = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
      state.boxart.set(path, url);
      done(url);
    } catch (_) {
      if (session === state.session) state.boxart.set(path, null);
      done(null);
    }
  }
  state.boxartBusy = false;
}

async function addGame(ev) {
  ev.preventDefault();
  const rom = $("addRomFile").files[0], art = $("addArt").files[0];
  const folder = $("addFolder").value.trim().replace(/^\/+|\/+$/g, "").replace(/^sdcard\//, "");
  const name = $("addName").value.trim();
  if (!rom || !folder || !name) return;
  const romPath = `${ROOT}/${folder}/${rom.name}`;
  const artPath = art ? `${ROOT}/boxart/${art.name}` : "";
  const msg = $("addMsg");
  // every step on the board it started on (see uploadFiles)
  const ctl = state.ctl;
  const still = () => { if (state.ctl !== ctl) throw new Error("Disconnected: the game was not added"); };
  try {
    msg.textContent = "Copying the ROM…";
    const romData = new Uint8Array(await rom.arrayBuffer());
    still();
    await ctl.writeFile(romPath, romData, (n, t) => (msg.textContent = `ROM ${Math.round((n / t) * 100)}%`));
    if (art) {
      msg.textContent = "Copying the boxart…";
      const artData = new Uint8Array(await art.arrayBuffer());
      still();
      await ctl.writeFile(artPath, artData);
    }
    still();
    msg.textContent = "Adding to metadata.csv…";
    const total = await ctl.addRom(romPath, name, artPath ? artPath.slice(ROOT.length + 1) : "");
    msg.textContent = `Added: ${total} games now.`;
    $("addGame").reset();
    loadLibrary(true);
  } catch (e) {
    msg.textContent = "";
    toast(e.message || String(e), true);
  }
}

// ------------------------------------------------------------------ files --
async function loadFiles(path) {
  const entries = await guarded(() => state.ctl.ls(path));
  if (!entries) return;
  state.cwd = path;
  state.files = entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  renderFiles();
}

function renderFiles() {
  const parts = state.cwd.slice(ROOT.length).split("/").filter(Boolean);
  const crumbs = [h("button", { onclick: () => loadFiles(ROOT) }, "SD card")];
  parts.forEach((p, i) => {
    crumbs.push(h("span", {}, "/"));
    crumbs.push(h("button", { onclick: () => loadFiles(ROOT + "/" + parts.slice(0, i + 1).join("/")) }, p));
  });
  $("crumbs").replaceChildren(...crumbs);
  const rows = state.files.map((e) => {
    const path = state.cwd + "/" + e.name;
    return h("tr", {},
      h("td", {}, h("button", { class: "file-name" + (e.dir ? " dir" : ""), onclick: () => (e.dir ? loadFiles(path) : downloadFile(path, e.size)) }, (e.dir ? "📁 " : "") + e.name)),
      h("td", { class: "num" }, e.dir ? "" : fmtBytes(e.size)),
      h("td", { class: "acts" },
        e.dir ? null : h("button", { class: "btn small", onclick: () => downloadFile(path, e.size) }, "Download"),
        " ",
        h("button", { class: "btn small", onclick: () => deletePath(path, e.dir) }, "Delete")));
  });
  if (state.cwd !== ROOT) rows.unshift(h("tr", {}, h("td", { colspan: 3 }, h("button", { class: "file-name dir", onclick: () => loadFiles(dirname(state.cwd)) }, "⬑ up"))));
  if (!state.files.length) rows.push(h("tr", {}, h("td", { colspan: 3, class: "muted" }, "Empty folder")));
  $("files").tBodies[0].replaceChildren(...rows);
}

function transfer(text, n, total) {
  $("transfer").hidden = !text;
  $("transferText").textContent = text || "";
  $("transferProgress").max = total || 1; $("transferProgress").value = n || 0;
}

async function downloadFile(path, size) {
  try {
    transfer("Downloading " + basename(path), 0, size);
    const data = await state.ctl.readFile(path, (n, t) => transfer(`Downloading ${basename(path)} (${fmtBytes(n)} of ${fmtBytes(t)})`, n, t));
    download(basename(path), data);
  } catch (e) {
    toast(e.message || String(e), true);
  } finally {
    transfer("");
  }
}

async function uploadFiles(files) {
  // where they were dropped, on the device they were dropped on (the folder
  // shown can change while they are copied)
  const dir = state.cwd, ctl = state.ctl;
  for (const f of files) {
    if (state.ctl !== ctl) break; // (disconnected)
    try {
      const data = new Uint8Array(await f.arrayBuffer());
      if (state.ctl !== ctl) break;
      await ctl.writeFile(dir + "/" + f.name, data, (n, t) => transfer(`Copying ${f.name} (${fmtBytes(n)} of ${fmtBytes(t)})`, n, t));
    } catch (e) {
      toast(`${f.name}: ${e.message || e}`, true);
      break;
    }
  }
  transfer("");
  if (state.ctl === ctl) loadFiles(state.cwd);
}

async function deletePath(path, dir) {
  if (!(await confirmModal("Delete " + basename(path) + "?", dir ? "The folder and everything in it are deleted from the SD card." : "The file is deleted from the SD card.", "Delete"))) return;
  await guarded(() => state.ctl.rm(path), "Deleted " + basename(path));
  loadFiles(state.cwd);
}

// --------------------------------------------------------------- settings --
const SETTING_INFO = {
  volume: { label: "Volume", unit: "%" },
  muted: { label: "Mute", bool: true },
  brightness: { label: "Brightness", unit: "%" },
  video: { label: "Video scaling", options: ["Original", "Fit", "Fill"] },
  resume: { label: "Resume last save", bool: true },
  haptic: { label: "Haptic effect" },
};

async function loadSettings() {
  const r = await guarded(() => state.ctl.settings());
  if (!r) { $("settingsForm").replaceChildren(h("p", { class: "muted" }, "This firmware has no settings over USB (control protocol 4).")); return; }
  state.settings = r;
  // (a change still waiting when this connection ends is dropped, not sent to the next one)
  const ctl = state.ctl, session = state.session;
  const send = debounce((name, value) => {
    if (state.session === session) guarded(() => ctl.settings(`${name}=${value}`));
  }, 250);
  $("settingsForm").replaceChildren(...Object.entries(r.settings).map(([name, value]) => {
    const info = SETTING_INFO[name] || { label: name };
    const [min, max] = r.limits[name] || [0, 100];
    const id = "set-" + name;
    let input, out = h("output", { for: id });
    if (info.bool) {
      input = h("input", { type: "checkbox", id, checked: !!value, onchange: (e) => send(name, e.target.checked ? 1 : 0) });
      input = h("label", { class: "toggle" }, input, value ? "On" : "Off");
      input.querySelector("input").addEventListener("change", (e) => (input.lastChild.textContent = e.target.checked ? "On" : "Off"));
    } else if (info.options) {
      input = h("select", { id, onchange: (e) => send(name, e.target.value) }, info.options.map((o, i) => h("option", { value: i, selected: i === value }, o)));
    } else {
      out.textContent = value + (info.unit || "");
      input = h("input", { type: "range", id, min, max, value, oninput: (e) => { out.textContent = e.target.value + (info.unit || ""); send(name, e.target.value); } });
    }
    return h("div", { class: "setting" }, h("label", { for: id }, info.label), input, out);
  }));
}

function debounce(fn, ms) {
  const timers = {};
  return (key, ...args) => { clearTimeout(timers[key]); timers[key] = setTimeout(() => fn(key, ...args), ms); };
}

// ----------------------------------------------------------------- system --
async function loadSystem() {
  update.open();
  const info = await guarded(() => state.ctl.info());
  const rows = [];
  const add = (k, v) => { if (v != null && v !== "") rows.push(h("dt", {}, k), h("dd", {}, v)); };
  if (info) {
    add("Chip", `${info.chip}${info.chip_revision != null ? " rev " + info.chip_revision : ""}${info.cores ? ", " + info.cores + " cores" : ""}${info.cpu_mhz ? " @ " + info.cpu_mhz + " MHz" : ""}`);
    add("Project", info.project); add("Firmware", info.firmware); add("ESP-IDF", info.idf);
    add("Built", [info.build_date, info.build_time].filter(Boolean).join(" "));
    add("Running from", info.running_partition); add("Boots from", info.boot_partition); add("OTA state", info.ota_state);
    add("Flash", fmtBytes(info.flash_size)); add("PSRAM", fmtBytes(info.psram_size));
    add("Free heap", fmtBytes(info.free_heap)); add("Lowest free heap", fmtBytes(info.min_free_heap));
    add("Last reset", info.reset_reason); add("Uptime", fmtUptime(info.uptime_ms)); add("MAC", info.mac);
    add("ELF SHA-256", info.elf_sha256 ? h("code", {}, info.elf_sha256.slice(0, 16) + "…") : null);
  }
  $("infoList").replaceChildren(...rows);
  const mods = state.discovery?.modules || [];
  const registry = await loadRegistry();
  $("modules").tBodies[0].replaceChildren(...mods.map((m) => {
    const app = m.id === MODULE.CONTROL ? null : appFor(registry, m);
    return h("tr", {},
      h("td", {}, `${m.name} `, h("span", { class: "muted small" }, `0x${m.id.toString(16).padStart(2, "0")}`)),
      h("td", {}, h("code", {}, m.protocol ? `${m.protocol} v${m.version}` : "—")),
      h("td", { class: "acts" }, app ? h("button", { class: "btn small", title: app, onclick: () => handOff(app, m.id) }, "Open app")
        : m.id === MODULE.CONTROL ? h("span", { class: "muted small" }, "this page") : null));
  }));
}

// espp's hosted apps and the protocols each speaks (the Device Hub's
// registry.js); a built-in table when it cannot be loaded
const FALLBACK_APPS = { "espp.ota": "ota_console.html", "espp.coredump": "coredump_console.html", "espp.system": "system_console.html", "espp.monitor": "system_console.html" };
function loadRegistry() {
  if (!loadRegistry.p) {
    loadRegistry.p = new Promise((resolve) => {
      if (window.ESPP_APPS) { resolve(window.ESPP_APPS); return; }
      const s = h("script", { src: ESPP_APPS + "registry.js" });
      s.onload = () => resolve(window.ESPP_APPS || null);
      s.onerror = () => resolve(null);
      document.head.append(s);
      setTimeout(() => resolve(window.ESPP_APPS || null), 4000);
    });
  }
  return loadRegistry.p;
}
function appFor(registry, m) {
  const ok = (f) => typeof f === "string" && /^[\w.-]+\.html$/.test(f);
  if (registry?.apps && m.protocol) {
    const app = registry.apps.find((a) => (a.protocols || []).some((p) => p.id === m.protocol && !p.optional))
      || registry.apps.find((a) => (a.protocols || []).some((p) => p.id === m.protocol));
    if (app && ok(app.file)) return app.file;
  }
  if (FALLBACK_APPS[m.protocol]) return FALLBACK_APPS[m.protocol];
  return ok(m.app) ? m.app : null;
}

function handoffUrl(app, moduleId) {
  const q = new URLSearchParams({ module: String(moduleId), autoconnect: "1", transport: "usb", vid: "0x" + VID.toString(16).padStart(4, "0"), pid: "0x" + PID.toString(16).padStart(4, "0") });
  if (state.link?.serial) q.set("serial", state.link.serial);
  return ESPP_APPS + app + "?" + q;
}

// an espp app opens the device itself: let go of it first
async function handOff(app, moduleId) {
  const tab = window.open("about:blank", "_blank");
  if (!tab) { toast("Allow pop-ups for this page to open the app", true); return; }
  const url = handoffUrl(app, moduleId);
  state.autoReconnect = false; // (the app has it now)
  await disconnect();
  tab.location.href = url;
  toast("The device was handed to " + app + "; connect again here when you are done.");
}

// The device's own OTA service, if it updates itself (discovery lists it: two
// emulator slots); else (a device still on its older partition table) a full
// flash, or its updater app for a build of one's own
const otaModule = () => state.discovery?.modules.find((m) => m.protocol === "espp.ota") || null;

const update = (() => {
  let busy = false, sending = false;
  let sent = null;        // the published build just sent, until the emulator is back
  const canItself = () => !!otaModule() && !!state.discovery?.modules.some((m) => m.id === MODULE.CONTROL);

  function note(cls, text) {
    const n = $("updateNote");
    n.hidden = !text; n.className = "note" + (cls ? " " + cls : ""); n.textContent = text || "";
    if (text) n.scrollIntoView({ block: "nearest" }); // (on a phone the card is longer than the screen)
  }
  function progressRow(frac, text = "") {
    $("updateProgressRow").hidden = frac == null;
    if (frac == null) return;
    $("updateProgress").value = frac; $("updateProgressText").textContent = text;
  }
  function render() {
    const itself = canItself();
    $("updateHow").textContent = itself
      ? "The emulator takes the new firmware while it runs (quit a game first), shows the progress on its screen and restarts into it. One that does not start goes back to the firmware before it. The game cores on the SD card follow by themselves."
      : "This emulator's flash still has the older layout, which cannot take an update from this page. Full flash it once: it then has room for two firmwares, and updates itself from here. The SD card (games, saves, settings) stays as it is.";
    $("updateOffered").textContent = flash.offered();
    $("updateBtn").hidden = !itself;
    $("updateBtn").disabled = $("updateOwnBtn").disabled = busy;
    $("updateFlashBtn").classList.toggle("primary", !itself);
  }

  // the build published next to this page, straight into the emulator's other slot
  async function published() {
    const ota = otaModule(), link = state.link;
    if (busy || !ota || !link) return;
    // (it does not write its flash under a game)
    if (state.status?.state === "game") { toast("A game is running: quit it first, then update.", true); return; }
    if (state.status?.usb_drive) { toast("The PC has the SD card: give it back to the emulator first (Dashboard).", true); return; }
    if (cores.copying()) { toast("The core files are still being copied: update when they are in.", true); return; }
    busy = true; render(); note("", "Looking at the published build…"); progressRow(null);
    let lock = null;
    try {
      const info = await state.ctl.info();
      const m = await flash.published(info);
      const lost = statesLost(await cores.breaksStates(m));
      const same = sameBuild(info.firmware, m);
      const ok = await confirmModal(same ? "Send this firmware again?" : `Update to ${m.version}?`,
        (same ? `The emulator already runs the published build (${info.firmware}).` : `The emulator runs ${info.firmware}; the published build is ${m.version}.`) +
        " It takes a minute or two with the game cores: keep it plugged in, and this page open." + lost, same ? "Send it again" : "Update");
      if (!ok || state.link !== link) { note("", ok ? "" : "Update cancelled."); return; }
      const image = await flash.publishedApp(m, info, (t) => note("", t));
      try { lock = await navigator.wakeLock?.request("screen"); } catch (_) {}
      stopLive();
      const t0 = Date.now();
      note("", "The emulator makes room for the new firmware…");
      sending = true;
      await sendUpdate(link, ota.id, image, (n, total) => {
        const sec = (Date.now() - t0) / 1000;
        if (n === total) note("", "The emulator checks the new firmware…"); else if (n <= 4096) note("", "");
        progressRow(n / total, `Sending ${m.version} · ${Math.round((100 * n) / total)}%` + (sec > 1 ? ` · ${(n / 1024 / sec).toFixed(0)} KiB/s` : ""));
      });
      sent = m;
      cores.copyAfterFlash(m); // (once it runs)
      progressRow(1, `Sent in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      note("ok", "The new firmware is in, and the emulator restarts into it. This page connects to it again in a few seconds and copies the game cores.");
    } catch (e) {
      progressRow(null);
      note("err", "The update failed: " + String((e && e.message) || e).replace(/\.$/, "") + ". The firmware that runs stays.");
    } finally {
      busy = sending = false;
      try { await lock?.release(); } catch (_) {}
      render();
    }
  }

  // another build's .bin file: the espp OTA console sends it
  async function own() {
    const ota = otaModule();
    if (ota) {
      if (state.status?.state === "game") { toast("A game is running: quit it first, then update.", true); return; }
      if (!(await confirmModal("Send your own build?", "The espp OTA console opens in a new tab: pick build/<app>.bin there. The emulator takes it while it runs, shows the progress on its screen, and restarts into it when it is in. Its game cores are for you to copy afterwards (Core files, below).", "Open the OTA console"))) return;
      await handOff("ota_console.html", ota.id);
      return;
    }
    if (!(await confirmModal("Send your own build?", "The emulator restarts into its updater (a running game is quit without saving). The espp OTA console then opens in a new tab: pick build/<app>.bin there.", "Restart into the updater"))) return;
    const tab = window.open("about:blank", "_blank");
    if (!tab) { toast("Allow pop-ups for this page to open the OTA console", true); return; }
    const url = handoffUrl("ota_console.html", MODULE.OTA);
    // the updater comes up with the same serial: it is the OTA console's to open
    state.autoReconnect = false;
    try { await state.ctl.enterUpdater(); } catch (e) { state.autoReconnect = true; tab.close(); toast(e.message || String(e), true); return; }
    // It answers first, then shows the update on its screen (quitting a game
    // for it) and restarts: the OTA console opens once the emulator is gone,
    // or it could find the emulator instead of the updater.
    toast("The emulator restarts into its updater…");
    const link = state.link;
    for (let i = 0; i < 100 && state.link === link; i++) await new Promise((r) => setTimeout(r, 100));
    await disconnect();
    tab.location.href = url;
  }

  return {
    init() {
      $("updateBtn").onclick = () => published();
      $("updateOwnBtn").onclick = () => own();
      addEventListener("beforeunload", (e) => { if (sending) { e.preventDefault(); e.returnValue = ""; } });
    },
    open() { render(); flash.check().then(render); },
    sending: () => sending,
    onConnected() {
      if (!sent) return;
      const m = sent; sent = null;
      state.ctl?.info().then((i) => {
        progressRow(null);
        if (sameBuild(i?.firmware, m)) note("ok", `The emulator is back, running ${i.firmware}.` + (m.cores ? " Its game cores are being looked after below." : ""));
        else cores.copyAfterFlash(null), note("warn", `The emulator is back, but runs ${i?.firmware || "another firmware"}, not the published ${m.version}: the new one did not start, so it went back.`);
      }).catch(() => {});
    },
  };
})();

async function reboot(bootloader) {
  const text = bootloader ? "The emulator restarts into the ROM download mode, for idf.py flash. It comes back after a flash or a reset." : "The emulator restarts (a running game is left without saving).";
  if (!(await confirmModal(bootloader ? "Restart into download mode?" : "Restart the emulator?", text, "Restart"))) return;
  await guarded(() => state.ctl.reboot(bootloader));
}

// ------------------------------------------------------------- full flash --
// Step 1 (Full flash…): the images (the build published next to this page, or
// the user's own files) are checked, then the emulator restarts into its ROM
// download mode (system module) and the link drops. Step 2 (a second click:
// choosing a port needs a user gesture): the ROM's port, then esptool-js
// writes and verifies every image (flasher.js) and restarts the chip, which
// comes back as the emulator and is reconnected.
// Each emulator's build layout, for files picked without flasher_args.json
// (two emulator slots since the in-app OTA: no updater app)
const LAYOUTS = {
  "esp-box-emu": { "bootloader.bin": 0x0, "partition-table.bin": 0x8000, "ota_data_initial.bin": 0x10000,
                   "esp-box-emu.bin": 0x20000 },
  "tab5-emu": { "bootloader.bin": 0x2000, "partition-table.bin": 0x9000, "ota_data_initial.bin": 0x10000,
                "tab5-emu.bin": 0x20000 },
};
const CHIP_BY_IMAGE_ID = Object.fromEntries(Object.entries(CHIPS).map(([k, c]) => [c.imageChipId, k]));
// the commit in a firmware version ("v1.0.0-33-gd0f808b", or CI's bare "d0f808b")
const commitOf = (v) => (/(?:^|-g)([0-9a-f]{7,40})(?:-dirty)?$/.exec(v || "") || [])[1] || "";
const sameBuild = (running, m) => !!running && !!m && (running === m.version ||
  (!!commitOf(running) && (m.commit || commitOf(m.version)).startsWith(commitOf(running))));
// The games whose save states only the very core that made them can load (they
// are the game's whole memory, addresses and all): what to say when a build
// brings another one. files: those it changes on the card (cores.breaksStates()).
const OWN_STATES = { "mgs.core": "Metal Gear Solid", "tpm.core": "The Phantom Menace" };
function statesLost(files) {
  const games = files.map((f) => OWN_STATES[f]);
  return games.length ? `\n\nIt changes the core of ${games.join(" and ")}: save states of ${games.length > 1 ? "these games" : "this game"} made before will not load. Save inside the game first if you want to keep your progress.` : "";
}

const flash = (() => {
  let manifest = null, manifestError = "", manifestMissing = false, checking = false, checkedAt = 0;
  let source = "published";        // "published" | "local"
  let local = [];                  // [{ name, data, offset }] the user's files
  let images = null, imagesFrom = "", imagesChip = null;
  let phase = "idle";              // idle | preparing | rebooting | awaitingPort | flashing
  let via = null;                  // how the ROM's port is reached: "serial" | "usb" (WebUSB: Android)
  let device = null;               // the connected emulator's system info
  let flashed = null;              // what the last full flash wrote, until the emulator is back
  let expectLoss = false;          // the link drop step 1 asked for
  const errText = (e) => (e && e.message) || String(e);
  const busy = () => phase === "preparing" || phase === "rebooting" || phase === "flashing";

  function note(cls, text) {
    const n = $("flashNote");
    n.hidden = !text; n.className = "note" + (cls ? " " + cls : ""); n.textContent = text || "";
  }
  function raw(text) {
    const l = $("flashLog");
    l.hidden = false;
    l.textContent += String(text).replace(/\r/g, "");
    if (l.textContent.length > 80000) l.textContent = l.textContent.slice(-60000);
    l.scrollTop = l.scrollHeight;
  }
  function log(text) { const t = $("flashLog").textContent; raw((t && !t.endsWith("\n") ? "\n" : "") + text + "\n"); }

  // ---- the published build ----
  async function checkManifest(force) {
    if (checking || busy()) return;
    if (!force && checkedAt && Date.now() - checkedAt < 5 * 60 * 1000) return;
    checking = true; render();
    try {
      if (location.protocol === "file:") throw Object.assign(new Error("the page was opened from a file, so nothing is published next to it"), { missing: true });
      const url = new URL(MANIFEST_PATH, location.href).href;
      let res;
      try { res = await fetch(url, { cache: "no-store" }); }
      catch (e) { throw Object.assign(new Error("could not fetch " + MANIFEST_PATH + " (" + errText(e) + ")"), { missing: true }); }
      if (res.status === 404) throw Object.assign(new Error("no build is published next to this page"), { missing: true });
      if (!res.ok) throw new Error(MANIFEST_PATH + ": HTTP " + res.status);
      const text = await res.text();
      const m = Object.assign(parseManifest(text), { url, note: (() => { try { return String(JSON.parse(text).note || ""); } catch (_) { return ""; } })() });
      if (!manifest || manifest.version !== m.version || JSON.stringify(manifest.files) !== JSON.stringify(m.files)) {
        if (imagesFrom === "published") images = null;
      }
      manifest = m; manifestError = ""; manifestMissing = false;
    } catch (e) {
      manifest = null; manifestError = errText(e); manifestMissing = !!e.missing;
      if (imagesFrom === "published") images = null;
      if (manifestMissing && source === "published" && !local.length) setSource("local");
    } finally { checking = false; checkedAt = Date.now(); render(); }
  }
  async function downloadPublished(m = manifest, files = m.files, say = (t) => note("", t)) {
    const out = [];
    for (const [i, f] of files.entries()) {
      say(`Downloading ${f.path} (${i + 1} of ${files.length})…`);
      let res;
      try { res = await fetch(new URL(f.path, m.url).href, { cache: "no-store" }); }
      catch (e) { throw new Error("could not download " + f.path + " (" + errText(e) + ")"); }
      if (!res.ok) throw new Error(f.path + " is not published next to manifest.json (HTTP " + res.status + ")");
      out.push({ offset: f.offset, name: f.path, data: new Uint8Array(await res.arrayBuffer()) });
    }
    return out;
  }
  // the published build, if it is for the emulator with this system info: throws saying why not
  async function publishedFor(info) {
    for (let i = 0; checking && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    await checkManifest(true);
    if (!manifest) throw new Error(manifestError || "no published build");
    if (info?.project && manifest.project && info.project !== manifest.project)
      throw new Error(`the published build is ${manifest.project}, but this emulator is ${info.project}`);
    return manifest;
  }
  // its emulator image alone (an update), checked
  async function publishedApp(m, info, say) {
    const app = m.files.find((f) => f.role === "app");
    if (!app) throw new Error("the published build names no emulator image");
    const [file] = await downloadPublished(m, [app], say);
    if (!imageHeader(file.data)) throw new Error(app.path + " is not an app image");
    const { errors } = checkImages([file], m.chip, info?.chip_revision ?? null);
    if (chipKey(info?.chip) !== m.chip) errors.push(`it is for the ${CHIPS[m.chip].name}, but this emulator is an ${info?.chip}`);
    if (m.cores && appElfSha256(file.data) !== m.cores.elf_sha256) errors.push("another build was published meanwhile: try again");
    if (errors.length) throw new Error(errors.join("; "));
    return file.data;
  }

  // ---- the user's files ----
  async function pickFiles(list) {
    const read = await Promise.all([...list].map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    try {
      // (picked again: a file of the same name replaces the earlier one)
      const all = [...local.filter((l) => !read.some((r) => r.name === l.name)).map(({ name, data }) => ({ name, data })), ...read];
      const project = device?.project || state.status?.project || "";
      const placed = localOffsets(all, LAYOUTS[project] || {});
      // keep offsets typed in by hand
      local = placed.map((f) => { const was = local.find((l) => l.name === f.name); return was && !Number.isNaN(was.offset) && Number.isNaN(f.offset) ? { ...f, offset: was.offset } : f; })
                    .sort((a, b) => (Number.isNaN(a.offset) ? 1e12 : a.offset) - (Number.isNaN(b.offset) ? 1e12 : b.offset));
      if (imagesFrom === "local") images = null;
      note("", "");
    } catch (e) { note("err", errText(e)); }
    render();
  }

  function chipFor(files) {
    if (source === "published" && manifest) return manifest.chip;
    for (const f of files) { const hd = imageHeader(f.data); if (hd && CHIP_BY_IMAGE_ID[hd.chipId]) return CHIP_BY_IMAGE_ID[hd.chipId]; }
    return device ? chipKey(device.chip) : null;
  }
  // the images (published or local) checked: throws saying what is wrong
  async function prepare() {
    let files;
    if (source === "published") {
      await publishedFor(device);
      files = await downloadPublished();
    } else {
      if (!local.length) throw new Error("pick the build's files first");
      const bad = local.filter((f) => !Number.isInteger(f.offset));
      if (bad.length) throw new Error("no flash offset for " + bad.map((f) => f.name).join(", ") + " (pick flasher_args.json with them, or type it in)");
      files = local.map(({ offset, name, data }) => ({ offset, name, data }));
    }
    const chip = chipFor(files);
    if (!chip || !CHIPS[chip]) throw new Error("these images are for no chip this page can flash");
    if (device && chipKey(device.chip) !== chip) throw new Error(`these images are for the ${CHIPS[chip].name}, but this emulator is an ${device.chip}`);
    const check = checkImages(files, chip, device?.chip_revision ?? null);
    for (const w of check.warnings) log("Warning: " + w + ".");
    if (check.errors.length) throw new Error(check.errors.join("; "));
    images = files.sort((a, b) => a.offset - b.offset); imagesFrom = source; imagesChip = chip;
    log(`Images (${source === "published" ? "published " + manifest.version : "your files"}): ` +
        images.map((f) => `${hexAddr(f.offset)} ${f.name} (${fmtBytes(f.data.length)})`).join(", ") +
        (check.kept.length ? "; kept: " + check.kept.map((p) => `${p.label || "nvs"} @ ${hexAddr(p.offset)}`).join(", ") : "") + ".");
    return images;
  }

  // ---- step 1: into the ROM download mode ----
  async function start() {
    if (busy() || !via) return;
    $("flashLog").textContent = ""; $("flashLog").hidden = true; progressRow(null);
    phase = "preparing"; render();
    try {
      if (state.ctl && !device) device = await state.ctl.info().catch(() => null);
      await prepare();
    } catch (e) { phase = "idle"; note("err", "Cannot start the full flash: " + errText(e) + "."); render(); return; }
    if (!state.ctl) {
      phase = "awaitingPort"; render();
      note("warn", "No emulator is connected, so the page cannot restart one into download mode. Hold the emulator's BOOT button while resetting it (or plugging it in), then pick its port.");
      return;
    }
    const what = imagesFrom === "published" ? "the published build " + manifest.version : "your " + images.length + " files";
    const lost = imagesFrom === "published" ? statesLost(await cores.breaksStates(manifest).catch(() => [])) : "";
    const ok = await confirmModal("Full flash this emulator?",
      `Writes ${what} (${images.length} images). The emulator restarts into its ROM download mode now (a running game is left without saving), then you pick its port. The games, saves and settings on the SD card are not touched.` + lost,
      "Restart into download mode");
    if (!ok || !state.ctl) { phase = "idle"; note("", "Full flash cancelled."); render(); return; }
    phase = "rebooting"; render();
    try {
      expectLoss = true;
      await state.ctl.reboot(true, 500);
      log("The emulator is restarting into its ROM download mode.");
    } catch (e) {
      // (it can go before its answer does)
      log("The emulator went away before answering (" + errText(e) + "): it is entering download mode.");
    }
    phase = "awaitingPort";
    note("warn", "Now click “Pick the download-mode port and flash” and choose the Espressif port (303a:1001, “USB JTAG/serial debug unit”). Not listed yet? Wait a second and click again.");
    render();
  }

  // ---- step 2: the ROM's port, and the flash ----
  async function pickAndFlash() {
    if (busy() || !via) return;
    let port;
    try { port = await requestRomPort(via); } // (first: the click's user activation)
    catch (e) {
      if (e && e.name === "NotFoundError") note("warn", "No port chosen. In download mode the emulator is an Espressif USB device (303a:1001); click again once it is listed." + (viaOther() ? " Not listed at all? Try “" + viaOtherLabel() + "”." : ""));
      else note("err", "Choosing the port failed: " + errText(e) + ".");
      return;
    }
    const before = phase;
    phase = "flashing"; render();
    let lock = null;
    try { lock = await navigator.wakeLock?.request("screen"); } catch (_) {}
    const t0 = Date.now();
    try {
      if (!images || imagesFrom !== source) await prepare();
      note("", "Connecting to the ROM…");
      let esptool;
      try { esptool = await import("./esptool-bundle.js"); }
      catch (e) { throw new Error("esptool-js could not be loaded (" + errText(e) + ")" + (location.protocol === "file:" ? ": serve the page over http(s) instead of opening the file" : "")); }
      await flashImages({
        port, files: images, chip: imagesChip, esptool, log, raw,
        progress: ({ done, total, file, index, count }) => {
          const s = (Date.now() - t0) / 1000;
          progressRow(done / total, `Writing ${file.name} (${index + 1} of ${count}) · ${Math.round((100 * done) / total)}%` + (s > 1 ? ` · ${(done / 1024 / s).toFixed(0)} KiB/s` : ""));
        },
      });
      flashed = imagesFrom === "published" ? manifest : "your files";
      cores.copyAfterFlash(imagesFrom === "published" ? manifest : null); // (once it runs: tab5-emu)
      phase = "idle";
      progressRow(1, `Done in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      note("ok", "Full flash done: every image was written and verified, and the emulator is restarting into it. The page connects to it again when it is back (a few seconds); if it does not come back, reset or replug it.");
    } catch (e) {
      phase = before === "awaitingPort" ? "awaitingPort" : "idle";
      const msg = errText(e);
      log("Failed: " + msg);
      let tip = "";
      if (/connect|sync|timeout|download mode/i.test(msg)) tip = " Check that the port is the emulator's in download mode (303a:1001), then try again.";
      else if (/md5|verif/i.test(msg)) tip = " The written data did not verify: try again (another cable or USB port can help).";
      else if (/taken|claim|access/i.test(msg) && via === "usb") tip = " This system's serial driver holds the port: use “" + viaOtherLabel() + "”.";
      note("err", "Full flash failed: " + msg + "." + tip + " The emulator stays in download mode until it is reset, so it can simply be retried.");
    } finally {
      try { await lock?.release(); } catch (_) {}
      render();
    }
  }

  function progressRow(frac, text = "") {
    $("flashProgressRow").hidden = frac == null;
    if (frac == null) return;
    $("flashProgress").value = frac; $("flashProgressText").textContent = text;
  }

  // ---- the port: Web Serial, or WebUSB (Android) ----
  const viaLabel = (v) => (v === "usb" ? "a USB device (WebUSB, as on Android)" : v === "serial" ? "a serial port (Web Serial)" : "—");
  const viaOther = () => {
    const other = via === "usb" ? "serial" : "usb";
    const ok = other === "usb" ? !!navigator.usb?.requestDevice : !!navigator.serial?.requestPort;
    return ok ? other : null;
  };
  const viaOtherLabel = () => (viaOther() === "usb" ? "Pick it as a USB device instead" : "Pick it as a serial port instead");

  function setSource(v) {
    source = v;
    for (const r of document.querySelectorAll('input[name="flashSource"]')) r.checked = r.value === v;
    render();
  }

  function offered() {
    const running = state.status?.firmware || device?.firmware || "";
    return checking ? "checking…"
      : manifest ? manifest.version + (manifest.commit && !manifest.commit.startsWith(commitOf(manifest.version) || "-") ? ` (${manifest.commit.slice(0, 7)})` : "") + (manifest.built ? `, built ${manifest.built}` : "") +
        (manifest.project ? ` · ${manifest.project}` : "") + (running ? (sameBuild(running, manifest) ? ` · the commit this emulator runs (${running})` : ` · this emulator runs ${running}`) : "")
      : checkedAt ? (manifestMissing ? manifestError : "unusable: " + manifestError) : "not checked yet";
  }

  function render() {
    $("flashOffered").textContent = offered();
    $("flashManifestNote").hidden = !(manifest && manifest.note && source === "published");
    $("flashManifestNote").textContent = manifest?.note || "";
    const list = images && imagesFrom === source ? images : source === "published" ? manifest?.files.map((f) => ({ offset: f.offset, name: f.path })) : local;
    $("flashFiles").textContent = list && list.length ? list.map((f) => (Number.isInteger(f.offset) ? hexAddr(f.offset) : "?") + " " + f.name).join(" · ") + (images && imagesFrom === source ? " (checked)" : "") : "—";
    $("flashVia").textContent = via ? viaLabel(via) : "this browser can reach no USB port: use Chrome or Edge (desktop, or Android)";
    $("flashViaBtn").hidden = !via || !viaOther() || phase === "flashing";
    $("flashViaBtn").textContent = viaOther() ? viaOtherLabel() : "";
    $("flashLocal").hidden = source !== "local";
    $("flashRows").tBodies[0].replaceChildren(...local.map((f) => {
      const off = h("input", { type: "text", value: Number.isInteger(f.offset) ? hexAddr(f.offset) : "", placeholder: "0x…", spellcheck: "false", "aria-label": "Flash offset of " + f.name, class: Number.isInteger(f.offset) ? null : "bad" });
      off.oninput = () => { const v = parseOffset(off.value); f.offset = Number.isInteger(v) ? v : NaN; off.classList.toggle("bad", !Number.isInteger(v)); if (imagesFrom === "local") images = null; };
      off.onchange = () => render();
      return h("tr", {}, h("td", {}, f.name), h("td", {}, off), h("td", { class: "num" }, fmtBytes(f.data.length)),
        h("td", { class: "acts" }, h("button", { class: "btn small", onclick: () => { local = local.filter((x) => x !== f); if (imagesFrom === "local") images = null; render(); } }, "Remove")));
    }));
    $("flashCheckBtn").disabled = checking || busy();
    const step1Done = phase === "awaitingPort" || phase === "flashing";
    $("flashStep1").className = step1Done ? "done" : phase === "preparing" || phase === "rebooting" || (phase === "idle" && state.link) ? "current" : "";
    $("flashStep2").className = step1Done || (phase === "idle" && !state.link) ? "current" : "";
    $("flashStartBtn").textContent = phase === "preparing" ? "Preparing…" : phase === "rebooting" ? "Restarting…" : "Full flash…";
    $("flashStartBtn").disabled = !via || busy();
    $("flashStartBtn").classList.toggle("primary", phase !== "awaitingPort");
    $("flashPortBtn").textContent = phase === "flashing" ? "Flashing…" : "Pick the download-mode port and flash";
    $("flashPortBtn").disabled = !via || busy();
    $("flashPortBtn").classList.toggle("primary", phase === "awaitingPort" || phase === "flashing");
    for (const r of document.querySelectorAll('input[name="flashSource"]')) r.disabled = busy();
  }

  return {
    init() {
      via = romTransport();
      $("flashStartBtn").onclick = () => start();
      $("flashPortBtn").onclick = () => pickAndFlash();
      $("flashCheckBtn").onclick = () => checkManifest(true);
      $("flashViaBtn").onclick = () => { const o = viaOther(); if (o) { via = o; note("", ""); render(); } };
      $("flashPick").onchange = (e) => { pickFiles(e.target.files); e.target.value = ""; };
      for (const r of document.querySelectorAll('input[name="flashSource"]')) r.onchange = () => { if (r.checked) setSource(r.value); };
      addEventListener("beforeunload", (e) => { if (phase === "flashing") { e.preventDefault(); e.returnValue = ""; } });
      render();
    },
    open() {
      checkManifest(false);
      if (state.ctl && !device) state.ctl.info().then((i) => { device = i; render(); }).catch(() => {});
      render();
    },
    onConnected() {
      device = null;
      if (flashed) {
        const was = flashed; flashed = null;
        state.ctl?.info().then((i) => {
          device = i;
          note(was === "your files" || sameBuild(i?.firmware, was) ? "ok" : "warn", `The emulator is back${i?.firmware ? ", running " + i.firmware : ""}` +
               (was !== "your files" && i?.firmware && !sameBuild(i.firmware, was) ? `, not the published ${was.version}: was the flash interrupted?` : "."));
          render();
        }).catch(() => {});
      }
      if (state.tab === "flash") flash.open();
    },
    check: () => checkManifest(false),
    offered, published: publishedFor, publishedApp,
    // the link drop step 1 asked for: true once
    takeLinkLoss() { const e = expectLoss; expectLoss = false; return e; },
  };
})();

// ------------------------------------------------------------- core files --
// The emulators keep their game cores' code on the SD card, in files that
// only the build which made them can load: STATUS's cores is {dir, files:
// {name: size}} (the folder, /sdcard/cores/<the first 8 hex digits of the
// firmware's ELF SHA-256>, and the files it needs there), null for a firmware
// without them. After an update or a full flash the new build's files are
// copied there: the build published next to this page (its manifest's cores,
// when they are the running firmware's), or a build's cores/ folder (its
// cores.json lists them). Then the other builds' folders go (no other
// firmware runs on the device).
// Core files any build can use (emulator-SDK cores: STATUS's cores.shared,
// {name: size}, in cores.shared_dir) stay across updates: a build's are
// copied there only where the card's differs (its size, or the SHA-256 of
// its 512-byte header, which holds the CRCs of the rest).
const cores = (() => {
  let checkedFor = "";     // the firmware (elf_sha256) the card was checked for
  let present = null;      // Map(file name -> size) in its folder; null: not checked
  let sharedPresent = null; // Map(file name -> size) in the shared folder
  let differing = [];      // its shared files that are not the published build's (when that one runs)
  let published = null;    // the published build's {elf_sha256, files: [{file, size, url}]}, if the running one
  let publishedText = "—";
  let picked = null;       // a chosen cores folder: {elf_sha256, files: [{file, size, blob}]}
  let auto = null;         // a published manifest just flashed: copy its files once it runs
  let checking = false, copying = false;
  let checkError = "";     // why the card could not be checked
  let retryAt = 0;         // (Date.now()) when to try a failed check again
  const errText = (e) => (e && e.message) || String(e);
  const fits = (src, st) => !!(src && st?.elf_sha256 && src.elf_sha256.startsWith(st.elf_sha256));
  // a parsed manifest's (parseManifest, with its url) core files to copy
  const source = (m) => m?.cores ? { elf_sha256: m.cores.elf_sha256, version: m.version,
    files: m.cores.files.map((f) => ({ file: f.file, size: f.size, url: new URL(f.path, m.url).href })),
    shared: (m.cores.shared || []).map((f) => ({ file: f.file, size: f.size, header_sha256: f.header_sha256, placeholder: f.placeholder,
                                                 url: new URL(f.path, m.url).href })) } : null;
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  // whether the card's shared file is the source's (its size and header)
  async function sameShared(st, f) {
    if (sharedPresent?.get(f.file) !== f.size) return false;
    const head = await state.ctl.readRange(st.cores.shared_dir + "/" + f.file, 0, 512);
    return hex(await crypto.subtle.digest("SHA-256", head)) === f.header_sha256;
  }
  // whether the source's is a placeholder (a core built without its game) and
  // the card's is not: that one, made from the player's own disc, stays
  async function keepShared(st, f) {
    if (!f.placeholder || !sharedPresent?.has(f.file)) return false;
    return !isPlaceholderCore(await state.ctl.readRange(st.cores.shared_dir + "/" + f.file, 0, 512));
  }

  // the source's files of OWN_STATES that are another core than the card's: the
  // core itself (its image's CRC, which its save states carry), not the version
  // beside it in the header
  async function breaksStates(src, st) {
    const out = [];
    if (!src || !st?.cores?.shared_dir || !sharedPresent || !state.ctl) return out;
    for (const f of src.shared) {
      if (!OWN_STATES[f.file] || !sharedPresent.has(f.file) || (await keepShared(st, f))) continue;
      const card = coreImageCrc(await state.ctl.readRange(st.cores.shared_dir + "/" + f.file, 0, 512));
      if (card !== null && card !== coreImageCrc(await head(f))) out.push(f.file);
    }
    return out;
  }
  // a source's file's header
  async function head(f) {
    if (f.blob) return new Uint8Array(await f.blob.slice(0, 512).arrayBuffer());
    const res = await fetch(f.url, { cache: "no-store", headers: { Range: "bytes=0-511" } });
    if (!res.ok) throw new Error(`${f.file} is not published (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer()).subarray(0, 512); // (a server without ranges sends it all)
  }

  function note(cls, text) {
    const n = $("coresNote");
    n.hidden = !text; n.className = "note" + (cls ? " " + cls : ""); n.textContent = text || "";
  }
  function progress(n, total, text) {
    $("coresProgressRow").hidden = n == null;
    if (n == null) return;
    $("coresProgress").max = total || 1; $("coresProgress").value = n; $("coresProgressText").textContent = text;
  }

  // the files the running firmware needs ([{file, size}], from STATUS)
  const wanted = (st) => Object.entries(st?.cores?.files || {}).map(([file, size]) => ({ file, size }));
  // its shared ones: on the card in any version (another build's is fine)
  const wantedShared = (st) => Object.keys(st?.cores?.shared || {});
  // those not on the card (its own at their size); null while not checked
  function missing(st) {
    if (!present || !sharedPresent) return null;
    return wanted(st).filter((f) => present.get(f.file) !== f.size)
      .concat(wantedShared(st).filter((file) => !sharedPresent.has(file)).map((file) => ({ file, size: st.cores.shared[file] })));
  }
  // the files of a source to copy, each with its folder: the ones the firmware
  // needs that the card lacks, and the shared ones the card does not have as they are
  async function toCopy(src, st) {
    const out = src.files.filter((f) => (missing(st) || wanted(st)).some((w) => w.file === f.file)).map((f) => Object.assign({ dir: st.cores.dir }, f));
    if (st.cores.shared_dir) {
      for (const f of src.shared || []) if (!(await sameShared(st, f)) && !(await keepShared(st, f))) out.push(Object.assign({ dir: st.cores.shared_dir }, f));
    }
    return out;
  }

  async function check() {
    const st = state.status;
    if (checking || copying || !st?.cores || !state.ctl) return;
    checking = true; checkError = ""; present = null; sharedPresent = null; differing = []; render();
    try {
      checkedFor = st.elf_sha256;
      if (st.usb_drive) throw new Error("the SD card is on the PC (USB drive)");
      // (no folder yet: nothing there; any other failure: not checked)
      const entries = (await state.ctl.stat(st.cores.dir)) ? await state.ctl.ls(st.cores.dir) : [];
      present = new Map(entries.filter((e) => !e.dir).map((e) => [e.name, e.size]));
      const shared = st.cores.shared_dir && (await state.ctl.stat(st.cores.shared_dir)) ? await state.ctl.ls(st.cores.shared_dir) : [];
      sharedPresent = new Map(shared.filter((e) => !e.dir).map((e) => [e.name, e.size]));
    } catch (e) {
      checkError = errText(e);
      checkedFor = ""; // (check again, from the next status a few seconds on)
      retryAt = Date.now() + 5000;
    }
    try {
      published = null;
      try {
        if (location.protocol === "file:") throw new Error("the page was opened from a file");
        const url = new URL(MANIFEST_PATH, location.href).href;
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) throw new Error(res.status === 404 ? "no build is published next to this page" : "HTTP " + res.status);
        const src = source(Object.assign(parseManifest(await res.text()), { url }));
        if (!src) publishedText = "the published build has no core files";
        else {
          publishedText = fits(src, st) ? `${src.version}: this firmware's` : `${src.version}: another build's (not this firmware's)`;
          if (fits(src, st)) published = src;
        }
      } catch (e) { publishedText = errText(e); }
      // (the same firmware with an older build's cores: after the programmer or idf.py flash)
      if (published && present && !auto) {
        try { differing = (await toCopy(published, st)).filter((f) => sharedPresent.has(f.file)).map((f) => f.file); }
        catch (e) { publishedText += "; not compared: " + errText(e); }
      }
    } finally { checking = false; render(); }
    if (present && auto && fits(auto, state.status)) { const a = auto; auto = null; copy(a); }
  }

  async function copy(src) {
    const st = state.status;
    if (copying || !st?.cores || !state.ctl) return;
    if (!fits(src, st)) { note("err", "These core files are another build's, not this firmware's."); return; }
    if (!present) { note("err", "The SD card could not be checked" + (checkError ? ": " + checkError : "") + "."); return; }
    const dir = st.cores.dir, sharedDir = st.cores.shared_dir;
    copying = true; note("", ""); render();
    const t0 = Date.now();
    try {
      const todo = await toCopy(src, st);
      const total = todo.reduce((a, f) => a + f.size, 0);
      if (todo.some((f) => f.dir === dir)) await state.ctl.mkdir(dir);
      if (todo.some((f) => f.dir === sharedDir)) await state.ctl.mkdir(sharedDir);
      let done = 0;
      for (const [i, f] of todo.entries()) {
        const what = `${f.file} (${i + 1} of ${todo.length})`;
        let data;
        if (f.blob) data = new Uint8Array(await f.blob.arrayBuffer());
        else {
          progress(done, total, "Downloading " + what);
          const res = await fetch(f.url, { cache: "no-store" });
          if (!res.ok) throw new Error(`${f.file} is not published (HTTP ${res.status})`);
          data = new Uint8Array(await res.arrayBuffer());
        }
        if (data.length !== f.size) throw new Error(`${f.file} is ${data.length} bytes, not the ${f.size} listed`);
        await state.ctl.writeFile(f.dir + "/" + f.file, data, (n) => {
          const sec = (Date.now() - t0) / 1000;
          progress(done + n, total, `Copying ${what} · ${Math.round((100 * (done + n)) / total)}%` + (sec > 1 ? ` · ${((done + n) / 1024 / sec).toFixed(0)} KiB/s` : ""));
        });
        done += f.size;
      }
      // the other builds' folders (only this firmware's files load)
      const parent = dir.slice(0, dir.lastIndexOf("/")), removed = [];
      for (const e of await state.ctl.ls(parent)) {
        if (e.dir && parent + "/" + e.name !== dir) { await state.ctl.rm(parent + "/" + e.name); removed.push(e.name); }
      }
      progress(null);
      note("ok", (todo.length ? `Copied ${todo.length} core file${todo.length === 1 ? "" : "s"} (${fmtBytes(total)}) in ${((Date.now() - t0) / 1000).toFixed(0)} s.` : "The core files were already there.") +
                 (removed.length ? ` Removed other builds' folders: ${removed.join(", ")}.` : ""));
    } catch (e) {
      progress(null);
      note("err", "Copying the core files failed: " + errText(e) + ". Try again: the files already copied are kept.");
    } finally {
      copying = false; present = null; sharedPresent = null;
      await check();
    }
  }

  async function pick(list) {
    const files = [...list];
    const json = files.find((f) => f.name === "cores.json");
    if (!json) { note("err", "That folder has no cores.json: choose a build's cores folder (build/cores)."); return; }
    try {
      const m = JSON.parse(await json.text());
      const byName = new Map(files.map((f) => [f.name, f]));
      if (typeof m.elf_sha256 !== "string" || !Array.isArray(m.files)) throw new Error("its cores.json lists no files");
      const bad = m.files.filter((f) => typeof f?.file !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(f.file) || f.file.includes(".."));
      if (bad.length) throw new Error("its cores.json names a file that is not a plain file name");
      const lacking = m.files.filter((f) => !byName.has(f.file)).map((f) => f.file);
      if (lacking.length) throw new Error("the folder lacks " + lacking.join(", "));
      const sharedList = Array.isArray(m.shared_files) ? m.shared_files : [];
      const badShared = sharedList.filter((f) => typeof f?.file !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(f.file) ||
        f.file.includes("..") || typeof f.header_sha256 !== "string" || !byName.has(f.file));
      if (badShared.length) throw new Error("its cores.json lists a shared core file it lacks or names badly");
      picked = { elf_sha256: m.elf_sha256, files: m.files.map((f) => ({ file: f.file, size: byName.get(f.file).size, blob: byName.get(f.file) })),
                 shared: sharedList.map((f) => ({ file: f.file, size: byName.get(f.file).size, header_sha256: f.header_sha256,
                                                 placeholder: f.placeholder === true, blob: byName.get(f.file) })) };
    } catch (e) { note("err", "Cannot use that folder: " + errText(e) + "."); return; }
    if (!fits(picked, state.status)) {
      note("err", `That folder is another build's core files (ELF ${picked.elf_sha256.slice(0, 8)}); this firmware is ${state.status?.elf_sha256?.slice(0, 8) || "?"}.`);
      picked = null;
      return;
    }
    copy(picked); // (copies only what the card lacks or has otherwise)
  }

  function render() {
    const st = state.status;
    const on = !!st?.cores;
    $("coresCard").hidden = !on;
    const lack = on ? missing(st) : [];
    $("coresAlert").hidden = !on || checking || copying || !present || (lack && !lack.length);
    if (!on) return;
    $("coresDir").textContent = st.cores.dir + (st.cores.shared_dir ? ` (and ${st.cores.shared_dir} for the shared ones)` : "");
    const n = wanted(st).length + wantedShared(st).length;
    $("coresState").textContent = checking ? "checking…" : copying ? "copying…"
      : !present ? (checkError ? "could not be checked: " + checkError : "not checked yet")
      : !lack.length ? `all ${n} files` + (differing.length ? `; not the published build's: ${differing.join(", ")}` : "") : `${lack.length} of ${n} files missing or incomplete: ${lack.map((f) => f.file).join(", ")}`;
    $("coresPublished").textContent = publishedText;
    $("coresAlertText").textContent = `Some of this firmware's game core files are not on the SD card: games of the consoles they are for cannot start. ` +
      (published ? "Copy them from the published build (System tab, Core files)." : "Update the firmware on the System tab, its cores come with it, or copy them from your build's cores folder there.");
    $("coresCopyBtn").hidden = !published || !lack || !(lack.length || differing.length);
    $("coresCopyBtn").disabled = $("coresCheckBtn").disabled = checking || copying;
    $("coresPickBtn").classList.toggle("disabled", copying);
    $("coresPick").disabled = copying;
  }

  return {
    init() {
      $("coresCopyBtn").onclick = async () => {
        const got = await guarded(async () => [await toCopy(published, state.status), await breaksStates(published, state.status)]);
        if (!got) return;
        const [todo, broken] = got;
        const bytes = todo.reduce((a, f) => a + f.size, 0);
        if (await confirmModal("Copy the core files?", `Copies ${todo.length} file${todo.length === 1 ? "" : "s"} (${fmtBytes(bytes)}) of the published ${published.version} to the card's cores folder` +
            ", then deletes the other builds' core folders on the card." + statesLost(broken), "Copy")) copy(published);
      };
      $("coresCheckBtn").onclick = () => check();
      $("coresPick").onchange = (e) => { pick(e.target.files); e.target.value = ""; };
    },
    onStatus(st, prev) {
      if (!st.cores) { render(); return; }
      // a new firmware, the card back from the PC, or a failed check's retry: look again
      if ((st.elf_sha256 !== checkedFor && Date.now() >= retryAt) || (prev?.usb_drive && !st.usb_drive)) check();
      else render();
    },
    reset() { checkedFor = ""; present = null; sharedPresent = null; differing = []; published = null; picked = null; checkError = ""; retryAt = 0; render(); },
    /** A published build was just flashed: copy its core files when it runs. */
    copyAfterFlash(manifest) { auto = source(manifest); },
    copying: () => copying,
    /** The card's core files whose save states a published build's would not load. */
    async breaksStates(manifest) {
      for (let i = 0; checking && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
      return breaksStates(source(manifest), state.status);
    },
  };
})();

// ---------------------------------------------------------------- console --
const ANSI = /\x1b\[[0-9;]*m/g;
let logLines = [];
async function openSerial() {
  if (!navigator.serial) { toast("This browser has no Web Serial", true); return; }
  if (state.serial) { await closeSerial(); return; }
  let port;
  try {
    port = await navigator.serial.requestPort({ filters: [{ usbVendorId: VID, usbProductId: PID }] });
    await port.open({ baudRate: 115200 });
  } catch (e) {
    if (e.name !== "NotFoundError") toast(e.message || String(e), true);
    return;
  }
  state.serial = { port, reader: null };
  $("serialBtn").textContent = "Close the console port";
  const decoder = new TextDecoder();
  let partial = "";
  try {
    while (state.serial && port.readable) {
      const reader = port.readable.getReader();
      state.serial.reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          partial += decoder.decode(value, { stream: true });
          const lines = partial.split(/\r?\n/);
          partial = lines.pop();
          if (lines.length) appendLog(lines);
        }
      } finally {
        reader.releaseLock();
      }
    }
  } catch (e) {
    if (state.serial) toast("Console: " + (e.message || e), true);
  }
  await closeSerial();
}
async function closeSerial() {
  const s = state.serial;
  state.serial = null;
  $("serialBtn").textContent = "Open the console port";
  if (!s) return;
  try { await s.reader?.cancel(); } catch (_) {}
  try { await s.port.close(); } catch (_) {}
}
function appendLog(lines) {
  for (const raw of lines) logLines.push(raw.replace(ANSI, ""));
  if (logLines.length > 5000) logLines = logLines.slice(-5000);
  renderLog(lines.map((l) => l.replace(ANSI, "")));
}
function logLine(text) {
  const m = /^(?:\[[^\]]*\/)?([IWEDV])[\] (]/.exec(text) || /^\[[^/\]]*\/([IWEDV])\]/.exec(text);
  return h("div", { class: m ? m[1] : null }, text);
}
function renderLog(fresh) {
  const log = $("log"), f = $("logFilter").value.toLowerCase();
  if (fresh && !f) {
    log.append(...fresh.map(logLine));
    while (log.childElementCount > 5000) log.firstElementChild.remove();
  } else {
    log.replaceChildren(...logLines.filter((l) => !f || l.toLowerCase().includes(f)).slice(-2000).map(logLine));
  }
  if ($("autoscroll").checked) log.scrollTop = log.scrollHeight;
}

// ------------------------------------------------------------------- init --
function init() {
  if (!navigator.usb) { $("unsupported").hidden = false; $("connectBtn").disabled = true; $("welcomeConnectBtn").disabled = true; }
  $("connectBtn").onclick = $("welcomeConnectBtn").onclick = () => connect();
  $("disconnectBtn").onclick = () => { state.autoReconnect = false; disconnect(); };
  // (as the System tab's Open app buttons: the core dump console needs the device)
  $("coredumpLink").onclick = (e) => { e.preventDefault(); handOff("coredump_console.html", MODULE.COREDUMP); };
  for (const b of document.querySelectorAll("#tabs button")) b.onclick = () => showTab(b.dataset.tab);
  for (const b of document.querySelectorAll("[data-goto]")) b.onclick = () => showTab(b.dataset.goto);
  $("nowQuitBtn").onclick = $("quitBtn").onclick = () => guarded(() => state.ctl.quit(), "Quit");
  $("driveBtn").onclick = () => guarded(async () => {
    const host = !state.status?.usb_drive;
    await state.ctl.usbDrive(host);
    pollStatus();
  }, state.status?.usb_drive ? "The emulator has the SD card again" : "The PC has the SD card");
  $("captureBtn").onclick = () => capture();
  $("liveToggle").onchange = (e) => { state.live = e.target.checked; if (state.live) liveLoop(); };
  $("savePngBtn").onclick = () => $("screen").toBlob((b) => {
    if (b) download(`screenshot-${Date.now()}.png`, b, "image/png");
    else toast("The PNG could not be made", true);
  }, "image/png");
  $("slot").replaceChildren(...[0, 1, 2, 3, 4, 5].map((s) => h("option", { value: s, selected: s === 1 }, "Slot " + s)));
  $("saveBtn").onclick = () => guarded(() => state.ctl.save(Number($("slot").value)), "Saved to slot " + $("slot").value);
  $("loadBtn").onclick = () => guarded(() => state.ctl.load(Number($("slot").value)), "Loaded slot " + $("slot").value);
  initPad();
  initScreenTouch();
  $("libSearch").oninput = (e) => { state.search = e.target.value; renderLibrary(); };
  $("reloadRomsBtn").onclick = async () => { await guarded(() => state.ctl.reloadRoms()); loadLibrary(true); };
  $("addGameToggle").onclick = () => ($("addGame").hidden = !$("addGame").hidden);
  $("addGame").onsubmit = addGame;
  $("refreshFilesBtn").onclick = () => loadFiles(state.cwd);
  $("mkdirBtn").onclick = async () => {
    const name = $("newFolder").value.trim();
    if (!name || name.includes("/")) return;
    if (await guarded(() => state.ctl.mkdir(state.cwd + "/" + name)) !== undefined) { $("newFolder").value = ""; loadFiles(state.cwd); }
  };
  $("uploadInput").onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ""; };
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); if (state.ctl) uploadFiles([...e.dataTransfer.files]); });
  $("infoBtn").onclick = () => loadSystem();
  $("rebootBtn").onclick = () => reboot(false);
  $("bootloaderBtn").onclick = () => reboot(true);
  $("serialBtn").onclick = () => openSerial();
  $("welcomeFlashBtn").onclick = () => showTab("flash");
  update.init();
  flash.init();
  cores.init();
  $("logFilter").oninput = () => renderLog();
  $("clearLogBtn").onclick = () => { logLines = []; $("log").replaceChildren(); };
  $("saveLogBtn").onclick = () => download(`console-${Date.now()}.log`, logLines.join("\n"), "text/plain");
  addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("modal").hidden) $("modalCancel").click(); });
  autoConnect();
}

init();
// (for the browser console: emuConsole.ctl.status() and so on)
window.emuConsole = state;
