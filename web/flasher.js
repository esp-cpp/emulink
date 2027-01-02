// Full flash: every image of a build (bootloader, partition table, OTA data,
// the emulator) written at its flash offset through the chip's ROM download
// mode, with esptool-js (vendored as esptool-bundle.js). An OTA update replaces
// the emulator only; a full flash also brings the bootloader and the partition
// table up to date, and repairs a device whose app no longer starts.
//
// This module has no DOM: the plan (manifest, images, checks), the port the
// ROM is reached on (Web Serial, or WebUSB where Web Serial cannot see it) and
// the flash itself. app.js has the page; test/flasher_test.mjs checks it.

export const ESPRESSIF_VID = 0x303a;
/** What the ROM enumerates as in download mode. */
export const ROM_PORTS = { 0x1001: "USB-Serial-JTAG", 0x0009: "USB-OTG (ROM)" };
/** Published next to the page by the emulator's Pages workflow. */
export const MANIFEST_PATH = "firmware/latest/manifest.json";

// Per chip: where its bootloader goes, and how a ROM in download mode is made
// to start the new firmware. The force-download flag the emulator set to get
// there survives a reset (the Tab5 stays in download mode after an RTS reset),
// so it is cleared first; then the RTC / LP watchdog resets the chip, which
// works on either ROM port (DTR / RTS do nothing on USB-OTG). esptool's
// watchdog reset, with each chip's registers:
// - ESP32-S3: soc/esp32s3/register/soc/rtc_cntl_reg.h
// - ESP32-P4: soc/esp32p4/register/hw_ver1/soc/lp_system_reg.h and
//   lp_wdt_reg.h (the same in hw_ver3), stage action from hal/lpwdt_ll.h
export const CHIPS = {
  esp32s3: {
    name: "ESP32-S3", imageChipId: 9, bootloader: 0x0,
    forceDownload: { reg: 0x6000812c, mask: 0x1 }, // RTC_CNTL_OPTION1_REG: FORCE_DOWNLOAD_BOOT
    wdt: {
      config0: 0x60008098, config1: 0x6000809c, wprotect: 0x600080b0, key: 0x50d83aa1,
      // enable, stage 0 resets the chip (RTC), chip reset on, its width 2
      value: ((1 << 31) | (5 << 28) | (1 << 8) | 2) >>> 0,
    },
  },
  esp32p4: {
    name: "ESP32-P4", imageChipId: 18, bootloader: 0x2000,
    forceDownload: { reg: 0x50110008, mask: 0x4 }, // LP_SYSTEM_REG_SYS_CTRL_REG: FORCE_DOWNLOAD_BOOT
    wdt: {
      config0: 0x50116000, config1: 0x50116004, wprotect: 0x50116018, key: 0x50d83aa1,
      // enable, stage 0 = LP_WDT_STG_SEL_RESET_RTC (4), flash boot mode on
      // (its default), the longest CPU / system reset pulses
      value: ((1 << 31) | (4 << 28) | (7 << 16) | (7 << 13) | (1 << 12)) >>> 0,
    },
  },
};

const FLASH_SECTOR = 0x1000;     // esptool erases whole 4 KiB sectors: offsets must be aligned
const FLASH_LIMIT = 0x4000000;   // 64 MiB: more than either chip maps
const IMAGE_MAGIC = 0xe9;        // first byte of a bootloader / app image
// partition table (esp_partition.h / gen_esp32part.py): 32-byte entries
// [magic u16 0x50AA][type u8][subtype u8][offset u32][size u32][label 16][flags u32],
// closed by an MD5 entry (magic 0xEBEB) or erased flash (0xFF)
const PART_MAGIC = 0x50aa, PART_MD5_MAGIC = 0xebeb, PART_ENTRY_SIZE = 32;
const PART_TYPE_APP = 0x00, PART_TYPE_DATA = 0x01, PART_SUBTYPE_NVS = 0x02, PART_SUBTYPE_OTA = 0x00;

/** "ESP32-P4", "esp32p4", "ESP32-P4 (revision v1.3)" -> "esp32p4". */
export function chipKey(s) {
  const k = String(s ?? "").toLowerCase().replace(/\(.*$/, "").replace(/[^a-z0-9]/g, "");
  return k;
}
export const hexAddr = (n) => "0x" + (n >>> 0).toString(16);

/** A number, or a "0x.." / decimal string -> integer (NaN otherwise). */
export function parseOffset(v) {
  if (typeof v === "number") return Number.isInteger(v) ? v : NaN;
  if (typeof v !== "string") return NaN;
  const t = v.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^[0-9]+$/.test(t)) return parseInt(t, 10);
  return NaN;
}
function checkOffset(offset, what) {
  if (!Number.isInteger(offset) || offset < 0 || offset >= FLASH_LIMIT) throw new Error(what + " has no valid flash offset");
  if (offset % FLASH_SECTOR) throw new Error(what + " (" + hexAddr(offset) + ") does not start on a 4 KiB flash sector");
}

/**
 * manifest.json (text or object) -> { version, commit, built, project, chip,
 * files: [{ offset, path, role }] by offset }. Throws saying what is wrong.
 * manifest.json = {"version", "project", "chip", "commit"?, "built"?,
 *                  "files": [{"offset": <number>, "path": "<file name>", "role"?}]}
 * with the files beside it.
 */
export function parseManifest(input) {
  let m = input;
  if (typeof input === "string") {
    try { m = JSON.parse(input); } catch (e) { throw new Error("manifest.json is not valid JSON (" + e.message + ")"); }
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("manifest.json is not a JSON object");
  if (typeof m.version !== "string" || !m.version.trim()) throw new Error("manifest.json names no version");
  const chip = chipKey(m.chip);
  if (!CHIPS[chip]) throw new Error("manifest.json is for " + (m.chip || "no chip") + ", which this page cannot flash");
  if (!Array.isArray(m.files) || !m.files.length) throw new Error("manifest.json lists no files");
  const files = [];
  m.files.forEach((f, i) => {
    const what = "manifest.json file #" + (i + 1);
    if (!f || typeof f !== "object") throw new Error(what + " is not an object");
    // a plain file name in the manifest's folder: no directories, no URL
    if (typeof f.path !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(f.path) || f.path.includes(".."))
      throw new Error(what + " has no plain file name (path " + JSON.stringify(f.path) + ")");
    const offset = parseOffset(f.offset);
    checkOffset(offset, what + " (" + f.path + ")");
    if (files.some((x) => x.offset === offset)) throw new Error("manifest.json lists offset " + hexAddr(offset) + " twice");
    files.push({ offset, path: f.path, role: typeof f.role === "string" ? f.role : "" });
  });
  files.sort((a, b) => a.offset - b.offset);
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  return { version: m.version.trim(), commit: str(m.commit), built: str(m.built), project: str(m.project), chip, files,
           cores: parseCores(m.cores) };
}

/**
 * A manifest's game core files (tab5-emu: code it loads from the SD card, in
 * files only its own build can use), or null if it has none:
 * { elf_sha256, files: [{ path: "cores/<name>", file: "<name>", size }],
 *   shared: [{ path, file, size, header_sha256, placeholder }] } -- shared: core
 * files any build can use (emulator-SDK cores), for the card's shared folder,
 * copied where the card's differs (the SHA-256 of their 512-byte header, which
 * holds the CRCs of the rest). placeholder: a core built without the game it
 * is made from (isPlaceholderCore), which never replaces one built with it.
 */
const CORE_VERSION_OFFSET = 84, PLACEHOLDER = "no game";
/** Whether a core file's first bytes (its header) say it was built without the game it is made from. */
export const isPlaceholderCore = (header) => header.length >= CORE_VERSION_OFFSET + PLACEHOLDER.length &&
  String.fromCharCode(...header.subarray(CORE_VERSION_OFFSET, CORE_VERSION_OFFSET + PLACEHOLDER.length)) === PLACEHOLDER;

const CORE_IMAGE_CRC_OFFSET = 80;
/** A core file's image's CRC-32 (from its header), or null if it is no core file. Files of the same core built twice
 *  can differ in their header (the version in it), not in this. */
export const coreImageCrc = (header) => header.length >= CORE_VERSION_OFFSET && String.fromCharCode(...header.subarray(0, 8)) === "EMUCORE\0"
  ? new DataView(header.buffer, header.byteOffset + CORE_IMAGE_CRC_OFFSET, 4).getUint32(0, true) : null;

function parseCores(c) {
  if (c == null) return null;
  if (typeof c !== "object" || Array.isArray(c)) throw new Error("manifest.json's cores is not an object");
  if (typeof c.elf_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(c.elf_sha256)) throw new Error("manifest.json's cores names no ELF SHA-256");
  if (!Array.isArray(c.files)) throw new Error("manifest.json's cores.files is not a list");
  const file = (f, i, what) => {
    const m = f && typeof f.path === "string" && /^cores\/([A-Za-z0-9_][A-Za-z0-9._-]*)$/.exec(f.path);
    if (!m || m[1].includes("..")) throw new Error("manifest.json's " + what + " #" + (i + 1) + " is not cores/<a plain file name>");
    if (!Number.isInteger(f.size) || f.size <= 0) throw new Error("manifest.json's " + what + " " + f.path + " has no size");
    return { path: f.path, file: m[1], size: f.size };
  };
  const files = c.files.map((f, i) => file(f, i, "core file"));
  if (c.shared_files != null && !Array.isArray(c.shared_files)) throw new Error("manifest.json's cores.shared_files is not a list");
  const shared = (c.shared_files || []).map((f, i) => {
    if (typeof f?.header_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.header_sha256))
      throw new Error("manifest.json's shared core file #" + (i + 1) + " has no header_sha256");
    return Object.assign(file(f, i, "shared core file"), { header_sha256: f.header_sha256, placeholder: f.placeholder === true });
  });
  // (a build whose cores are all emulator-SDK ones has shared files only)
  if (!files.length && !shared.length) throw new Error("manifest.json's cores lists no files");
  return { elf_sha256: c.elf_sha256, files, shared };
}

/**
 * The offset of each local file: from a flasher_args.json among them (matched
 * by file name), else from `layout` ({ "<file name>": offset }, the device's
 * known one). files: [{ name, data }] (flasher_args.json's data is its text or
 * bytes). -> [{ name, data, offset (NaN when unknown) }] without the JSON.
 */
export function localOffsets(files, layout = {}) {
  const base = (p) => String(p).split(/[\\/]/).pop();
  const args = files.find((f) => base(f.name) === "flasher_args.json");
  const fromArgs = {};
  if (args) {
    const text = typeof args.data === "string" ? args.data : new TextDecoder().decode(args.data);
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error("flasher_args.json is not valid JSON (" + e.message + ")"); }
    for (const [off, path] of Object.entries(j.flash_files || {})) fromArgs[base(path)] = parseOffset(off);
  }
  return files.filter((f) => f !== args).map((f) => {
    const n = base(f.name);
    const offset = n in fromArgs ? fromArgs[n] : n in layout ? layout[n] : NaN;
    return { name: f.name, data: f.data, offset };
  });
}

/** The partition table image -> [{ type, subtype, offset, size, label, flags }]. */
export function parsePartitionTable(bytes) {
  const out = [];
  for (let o = 0; o + PART_ENTRY_SIZE <= bytes.length; o += PART_ENTRY_SIZE) {
    const magic = bytes[o] | (bytes[o + 1] << 8);
    if (magic === 0xffff || magic === PART_MD5_MAGIC) break;
    if (magic !== PART_MAGIC) throw new Error("entry " + (out.length + 1) + " has a bad magic (0x" + magic.toString(16) + ")");
    const dv = new DataView(bytes.buffer, bytes.byteOffset + o, PART_ENTRY_SIZE);
    let label = "";
    for (let i = 12; i < 28 && bytes[o + i]; i++) label += String.fromCharCode(bytes[o + i]);
    out.push({ type: bytes[o + 2], subtype: bytes[o + 3], offset: dv.getUint32(4, true), size: dv.getUint32(8, true), label, flags: dv.getUint32(28, true) });
  }
  if (!out.length) throw new Error("it holds no partitions");
  return out;
}
const isPartitionTable = (d) => d && d.length >= PART_ENTRY_SIZE && (d[0] | (d[1] << 8)) === PART_MAGIC;

/**
 * An app / bootloader image's header (esp_image_header_t): { chipId, minRev,
 * maxRev } (revisions as major * 100 + minor), or null if it is not one.
 */
export function imageHeader(d) {
  if (!d || d.length < 24 || d[0] !== IMAGE_MAGIC) return null;
  return { chipId: d[12] | (d[13] << 8), minRev: d[15] | (d[16] << 8), maxRev: d[17] | (d[18] << 8) };
}
/** An app image's ELF SHA-256 in hex (esp_app_desc_t's app_elf_sha256), or "" if it has no app description. */
export function appElfSha256(d) {
  const o = 24 + 8; // (after the image's and the first segment's headers)
  if (!d || d.length < o + 256 || new DataView(d.buffer, d.byteOffset + o, 4).getUint32(0, true) !== 0xabcd5432) return "";
  return [...d.subarray(o + 0x90, o + 0xb0)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const fmtRev = (r) => "v" + Math.floor(r / 100) + "." + (r % 100);

/**
 * Checks on the images about to be written: files [{ offset, name, data }],
 * chip "esp32p4" / "esp32s3", rev (the chip's revision, major * 100 + minor;
 * null when not known yet). -> { errors, warnings, partitions (from the
 * partition table among them, or null), kept: [NVS partitions] }. Any error
 * means: do not flash.
 */
export function checkImages(files, chip, rev = null) {
  const errors = [], warnings = [];
  const def = CHIPS[chip];
  if (!def) return { errors: ["this page cannot flash a " + chip], warnings, partitions: null, kept: [] };
  const sorted = [...files].sort((a, b) => a.offset - b.offset);
  const end = (f) => f.offset + (f.data ? f.data.length : 0);
  for (const f of sorted) {
    if (!Number.isInteger(f.offset)) { errors.push(f.name + " has no flash offset"); continue; }
    if (f.offset % FLASH_SECTOR) errors.push(f.name + " (" + hexAddr(f.offset) + ") does not start on a 4 KiB flash sector");
    if (!f.data || !f.data.length) errors.push(f.name + " is empty");
    else if (end(f) > FLASH_LIMIT) errors.push(f.name + " runs past the end of the flash");
  }
  if (errors.length) return { errors, warnings, partitions: null, kept: [] };
  for (let i = 1; i < sorted.length; i++)
    if (end(sorted[i - 1]) > sorted[i].offset) errors.push(sorted[i - 1].name + " (" + hexAddr(sorted[i - 1].offset) + ") and " + sorted[i].name + " (" + hexAddr(sorted[i].offset) + ") overlap in flash");
  // every image built for this chip, and for this revision of it
  for (const f of sorted) {
    const hd = imageHeader(f.data);
    if (!hd) continue;
    if (hd.chipId !== def.imageChipId) { errors.push(f.name + " is built for another chip (image chip id " + hd.chipId + "), not the " + def.name); continue; }
    if (rev != null && (rev < hd.minRev || (hd.maxRev && hd.maxRev !== 0xffff && rev > hd.maxRev)))
      errors.push(f.name + " runs on " + def.name + " " + fmtRev(hd.minRev) + " to " + fmtRev(hd.maxRev) + ", not on this chip's " + fmtRev(rev));
  }
  const boot = sorted.find((f) => f.offset === def.bootloader);
  if (!boot) warnings.push("no bootloader at " + hexAddr(def.bootloader));
  else if (!imageHeader(boot.data)) errors.push(boot.name + " at " + hexAddr(def.bootloader) + " is not a bootloader image (no 0xE9 magic)");
  for (const f of sorted)
    if (f !== boot && f.offset < 0x10000 && imageHeader(f.data)) errors.push(f.name + " is an app image at " + hexAddr(f.offset) + ", where the bootloader and partition table live");
  const pt = sorted.find((f) => isPartitionTable(f.data));
  let partitions = null;
  if (!pt) warnings.push("no partition table among the images (the one in flash stays)");
  else {
    try { partitions = parsePartitionTable(pt.data); }
    catch (e) { errors.push(pt.name + " is not a partition table: " + e.message); }
  }
  const kept = partitions ? partitions.filter((p) => p.type === PART_TYPE_DATA && p.subtype === PART_SUBTYPE_NVS) : [];
  // the OTA data says which slot boots: without a blank one, an update's slot
  // stays the one, whatever is written to the first
  const otadata = (partitions || []).find((p) => p.type === PART_TYPE_DATA && p.subtype === PART_SUBTYPE_OTA);
  if (otadata && !sorted.some((f) => f.offset === otadata.offset))
    warnings.push("no OTA data among the images (ota_data_initial.bin, at " + hexAddr(otadata.offset) + "): the emulator that boots may be the one in the other slot");
  if (partitions) {
    for (const p of kept)
      for (const f of sorted)
        if (f.offset < p.offset + p.size && end(f) > p.offset)
          errors.push(f.name + " (" + hexAddr(f.offset) + ") would overwrite the " + (p.label || "nvs") + " partition, which is kept");
    for (const f of sorted) {
      if (f === pt || f === boot) continue;
      const p = partitions.find((x) => f.offset >= x.offset && f.offset < x.offset + x.size);
      if (!p) { warnings.push(f.name + " (" + hexAddr(f.offset) + ") is outside every partition"); continue; }
      if (end(f) > p.offset + p.size) errors.push(f.name + " is larger than the " + (p.label || "?") + " partition it goes to");
      if (p.type === PART_TYPE_APP && f.offset === p.offset && !imageHeader(f.data))
        errors.push(f.name + " goes to the app partition " + (p.label || "?") + " but is not an app image (no 0xE9 magic)");
    }
  }
  return { errors, warnings, partitions, kept };
}

// MD5 (RFC 1321) of a byte array, as lowercase hex: esptool-js checks each
// written region against the flash's own MD5 with it.
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_T = (() => { const t = new Int32Array(64); for (let i = 0; i < 64; i++) t[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0; return t; })();
export function md5Hex(bytes) {
  const n = bytes.length, padded = new Uint8Array((((n + 8) >>> 6) + 1) * 64);
  padded.set(bytes); padded[n] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, (n * 8) >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(n / 0x20000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const m = new Int32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getInt32(off + 4 * i, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      const s = MD5_S[(i >> 4) * 4 + (i & 3)];
      f = (f + a + MD5_T[i] + m[g]) | 0;
      a = d; d = c; c = b;
      b = (b + ((f << s) | (f >>> (32 - s)))) | 0;
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
  }
  let out = "";
  for (const w of [a0, b0, c0, d0]) for (let i = 0; i < 4; i++) out += ((w >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
  return out;
}
// esptool-js 0.5 takes images as "binary strings" (one char per byte)
export function bytesToBinaryString(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
}
export function binaryStringToBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** "USB-Serial-JTAG (303a:1001)" from SerialPort.getInfo(). */
export function describePort(info) {
  const vid = info?.usbVendorId ?? null, pid = info?.usbProductId ?? null;
  const h = (v) => (v == null ? "?" : v.toString(16).padStart(4, "0"));
  const kind = vid === ESPRESSIF_VID ? ROM_PORTS[pid] || "Espressif USB device" : "not an Espressif ROM port";
  return kind + " (" + h(vid) + ":" + h(pid) + ")";
}

// ------------------------------------------------------------------ ports --
// Android's Chrome has Web Serial without USB serial ports in it, so its
// chooser never lists the ROM's port, while WebUSB's lists it: there the ROM
// is opened as a USB device (CDC-ACM, which Android has no driver holding).
// The desktops' serial drivers hold CDC-ACM interfaces, so WebUSB cannot
// claim them there: Web Serial it is.

/** Does this browser reach the ROM over WebUSB rather than Web Serial? */
export function romOverUsb(nav = globalThis.navigator) {
  if (!nav) return false;
  const android = nav.userAgentData?.platform === "Android" || /\bAndroid\b/i.test(nav.userAgent || "");
  const serial = !!nav.serial && typeof nav.serial.requestPort === "function";
  const usb = !!nav.usb && typeof nav.usb.requestDevice === "function";
  return usb && (android || !serial);
}

/** Can this browser flash at all (and how)? -> "serial" | "usb" | null. */
export function romTransport(nav = globalThis.navigator) {
  if (romOverUsb(nav)) return "usb";
  if (nav?.serial && typeof nav.serial.requestPort === "function") return "serial";
  return null;
}

/** Ask for the ROM's port (needs a user gesture): a SerialPort, or a UsbSerialPort. */
export async function requestRomPort(transport, nav = globalThis.navigator) {
  if (transport === "usb") return new UsbSerialPort(await nav.usb.requestDevice({ filters: [{ vendorId: ESPRESSIF_VID }] }));
  return nav.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
}

const CDC_SET_LINE_CODING = 0x20, CDC_SET_CONTROL_LINE_STATE = 0x22;

/**
 * The part of Web Serial's SerialPort that esptool-js's Transport uses
 * (open / close, readable / writable, setSignals, getInfo), on a USB CDC-ACM
 * device opened through WebUSB: the ROM's USB-Serial-JTAG (or USB-OTG) port.
 * As with a SerialPort, `readable` is a new stream after the last one was
 * cancelled, and a read in flight when it was is kept for the next one.
 */
export class UsbSerialPort {
  constructor(device) {
    this.device = device;
    this.opened = false;
    this.ctrlIface = 0; this.dataIface = 0; this.epIn = null; this.epOut = null;
    this.dtr = false; this.rts = false;
    this._readable = null; this._writable = null;
    this.inflight = null; // the transferIn in progress (one at a time)
    this.leftover = null; // bytes a cancelled stream's read brought
  }

  getInfo() { return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId }; }

  async open({ baudRate = 115200, dataBits = 8, stopBits = 1, parity = "none" } = {}) {
    if (this.opened) throw new Error("the port is already open");
    const d = this.device;
    await d.open();
    try {
      if (d.configuration === null) await d.selectConfiguration(1);
      const alt = (i) => i.alternate || i.alternates[0];
      const ifs = d.configuration.interfaces;
      const ctrl = ifs.find((i) => alt(i).interfaceClass === 0x02 && alt(i).interfaceSubclass === 0x02);
      const bulk = (i, dir) => alt(i).endpoints.find((e) => e.type === "bulk" && e.direction === dir);
      const data = ifs.find((i) => alt(i).interfaceClass === 0x0a && bulk(i, "in") && bulk(i, "out"));
      if (!data) throw new Error("the device has no USB serial (CDC-ACM) interface");
      this.dataIface = data.interfaceNumber;
      this.ctrlIface = ctrl ? ctrl.interfaceNumber : data.interfaceNumber;
      try {
        if (ctrl) await d.claimInterface(ctrl.interfaceNumber);
        await d.claimInterface(data.interfaceNumber);
      } catch (e) {
        throw new Error("its serial interface is taken (by the system's serial driver, or another program): " + (e.message || e));
      }
      this.epIn = bulk(data, "in"); this.epOut = bulk(data, "out");
      const lc = new Uint8Array(7), v = new DataView(lc.buffer);
      v.setUint32(0, baudRate, true);
      lc[4] = stopBits === 2 ? 2 : 0;
      lc[5] = { none: 0, odd: 1, even: 2 }[parity] ?? 0;
      lc[6] = dataBits || 8;
      // (the USB ports ignore the line coding: a stall here is not an error)
      try { await d.controlTransferOut({ requestType: "class", recipient: "interface", request: CDC_SET_LINE_CODING, value: 0, index: this.ctrlIface }, lc); } catch (_) {}
      this.opened = true;
    } catch (e) {
      try { await d.close(); } catch (_) {}
      throw e;
    }
  }

  get readable() {
    if (!this.opened) return null;
    if (!this._readable) {
      const stream = new ReadableStream({
        pull: async (controller) => {
          for (;;) {
            if (this._readable !== stream) return;
            let bytes;
            try { bytes = await this._read(); }
            catch (e) { if (this._readable === stream) { this._readable = null; try { controller.error(e); } catch (_) {} } return; }
            if (this._readable !== stream) { if (bytes?.length) this.leftover = bytes; return; }
            if (bytes?.length) { controller.enqueue(bytes); return; }
          }
        },
        cancel: () => { if (this._readable === stream) this._readable = null; },
      }, { highWaterMark: 0 });
      this._readable = stream;
    }
    return this._readable;
  }

  // one transferIn at a time: a read a cancelled stream left in flight is
  // waited for and its bytes kept
  async _read() {
    if (this.leftover) { const b = this.leftover; this.leftover = null; return b; }
    if (!this.inflight) {
      const size = Math.max(this.epIn.packetSize || 64, 64) * 64;
      this.inflight = this.device.transferIn(this.epIn.endpointNumber, size).finally(() => { this.inflight = null; });
    }
    const r = await this.inflight;
    if (r.status === "stall") { await this.device.clearHalt("in", this.epIn.endpointNumber); return null; }
    if (!r.data || !r.data.byteLength) return null;
    return new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength));
  }

  get writable() {
    if (!this.opened) return null;
    if (!this._writable) {
      const stream = new WritableStream({
        write: async (chunk) => {
          const r = await this.device.transferOut(this.epOut.endpointNumber, chunk);
          if (r.status === "stall") { await this.device.clearHalt("out", this.epOut.endpointNumber); throw new Error("the USB serial port stalled a write"); }
        },
        close: () => { if (this._writable === stream) this._writable = null; },
        abort: () => { if (this._writable === stream) this._writable = null; },
      });
      this._writable = stream;
    }
    return this._writable;
  }

  async setSignals({ dataTerminalReady, requestToSend } = {}) {
    if (!this.opened) throw new Error("the port is not open");
    if (dataTerminalReady !== undefined) this.dtr = !!dataTerminalReady;
    if (requestToSend !== undefined) this.rts = !!requestToSend;
    await this.device.controlTransferOut({ requestType: "class", recipient: "interface", request: CDC_SET_CONTROL_LINE_STATE,
                                           value: (this.dtr ? 1 : 0) | (this.rts ? 2 : 0), index: this.ctrlIface });
  }

  async close() {
    if (!this.opened) return;
    this.opened = false;
    this._readable = null; this._writable = null; this.leftover = null;
    const d = this.device;
    for (const i of new Set([this.dataIface, this.ctrlIface])) { try { await d.releaseInterface(i); } catch (_) {} }
    try { await d.close(); } catch (_) {}
  }
}

// esptool-js 0.5.7's Transport.readLoop races reader.read() against a timer
// and drops the read on a timeout, but the read stays queued on the stream and
// later swallows the next chunk the chip sends. Talking to a ROM that already
// waits in download mode (no reset, so the first read for a boot message times
// out) then loses part of every SYNC answer and never connects. This keeps the
// pending read for the next readLoop instead (the same otherwise). Re-check it
// when esptool-bundle.js changes version.
export function fixEsptoolReadTimeout(Transport) {
  if (!Transport?.prototype || Transport.prototype.emulinkReadFix) return;
  Transport.prototype.emulinkReadFix = true;
  Transport.prototype.readLoop = async function* (timeout) {
    if (!this.reader) return;
    const reader = this.reader;
    try {
      for (;;) {
        if (!this.pendingRead || this.pendingReader !== reader) { this.pendingRead = reader.read(); this.pendingReader = reader; }
        let timer = null;
        const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Read timeout exceeded")), timeout); });
        let r;
        try { r = await Promise.race([this.pendingRead, expired]); } finally { clearTimeout(timer); }
        this.pendingRead = null;
        if (r === null) break;
        const { value, done } = r;
        if (done || !value) break;
        yield value;
      }
    } catch (_) {
      // a timeout: the caller sees no data, as before
    } finally { this.buffer = new Uint8Array(0); }
  };
}

// esptool-js 0.5.7 tells the chips apart by reading the magic word at
// 0x40001000, which the ESP32-P4's ROM cannot read: it takes a load access
// fault, panics and restarts, so esptool-js never connects. esptool asks the
// ROM for its chip id (GET_SECURITY_INFO) instead on the chips that have one;
// this does the same before that read, and answers it with the magic value
// esptool-js knows the chip by. The other chips still get the real read.
const ESP_GET_SECURITY_INFO = 0x14, CHIP_DETECT_MAGIC_REG_ADDR = 0x40001000;
const MAGIC_BY_CHIP_ID = { 18: 182303440 }; // ESP32-P4 (esptool-js's ESP32P4ROM.CHIP_DETECT_MAGIC_VALUE)
/** The chip id in a GET_SECURITY_INFO reply's data (flags u32, crypt count, 7 key purposes, chip id u32, ...), or null. */
export function securityInfoChipId(data) {
  if (!data || data.length < 20) return null; // (the ESP32-S2's reply has no chip id)
  return (data[12] | (data[13] << 8) | (data[14] << 16) | (data[15] << 24)) >>> 0;
}
export function fixEsptoolChipDetect(ESPLoader) {
  const proto = ESPLoader?.prototype;
  if (!proto || proto.emulinkDetectFix) return;
  proto.emulinkDetectFix = true;
  const readReg = proto.readReg;
  proto.readReg = async function (addr, timeout) {
    if (addr === CHIP_DETECT_MAGIC_REG_ADDR && !this.chip && !this.IS_STUB) {
      let id = null;
      try { id = securityInfoChipId((await this.command(ESP_GET_SECURITY_INFO, new Uint8Array(0), 0, true, 500))[1]); }
      catch (_) { /* no such command (ESP32): the magic word, as before */ }
      if (id != null && MAGIC_BY_CHIP_ID[id] != null) return MAGIC_BY_CHIP_ID[id];
    }
    return readReg.call(this, addr, timeout);
  };
}

/**
 * Write the images through the ROM on `port` (a SerialPort or UsbSerialPort,
 * not open), check each against the flash's MD5, then restart the chip into
 * them. The chip is never erased as a whole: what the images do not cover
 * (NVS, the core dump) stays.
 *   esptool: the esptool-bundle.js module; chip: "esp32p4" / "esp32s3";
 *   files: [{ offset, name, data }] checked by checkImages();
 *   log(text) / raw(text): our steps / esptool-js's output;
 *   progress({ done, total, file, index, count }).
 * Resolves when the chip has been told to restart.
 */
export async function flashImages({ port, files, chip, esptool, log = () => {}, raw = () => {}, progress = () => {} }) {
  const def = CHIPS[chip];
  if (!def) throw new Error("this page cannot flash a " + chip);
  const { ESPLoader, Transport } = esptool;
  fixEsptoolReadTimeout(Transport);
  fixEsptoolChipDetect(ESPLoader);
  const info = port.getInfo?.() || {};
  log("Port: " + describePort(info) + ".");
  const terminal = { clean() {}, writeLine(d) { raw(String(d) + "\n"); }, write(d) { raw(String(d)); } };
  const makeLoader = (t) => new ESPLoader({ transport: t, baudrate: 115200, romBaudrate: 115200, terminal, debugLogging: false });
  // Transport.disconnect() waits for the streams to unlock, which never
  // happens when the device vanished: bound it, then close the port directly
  const release = async (t) => {
    const ok = await Promise.race([t.disconnect().then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 2000))]);
    if (!ok) { try { await port.close(); } catch (_) {} }
  };
  let serial = new Transport(port, false);
  let loader = makeLoader(serial);
  try {
    // the ROM already waits in download mode: talk to it without a reset
    // pulse first (on the USB-OTG ROM port DTR / RTS could reset it out of it)
    log("Connecting to the " + def.name + " ROM (esptool-js gives up after about 25 s without an answer)…");
    try { await loader.main("no_reset"); }
    catch (e) {
      if (info.usbProductId !== 0x1001) throw e;
      // USB-Serial-JTAG: its reset sequence enters download mode, so retry with it
      log("No answer without a reset (" + (e.message || e) + "); retrying with a reset into download mode…");
      await release(serial);
      serial = new Transport(port, false); loader = makeLoader(serial);
      await loader.main("default_reset");
    }
    const name = loader.chip?.CHIP_NAME;
    if (chipKey(name) !== chip) throw new Error("that port belongs to an " + (name || "unknown chip") + ", not the " + def.name + " these images are for");
    let rev = null;
    try { rev = (await loader.chip.getMajorChipVersion(loader)) * 100 + (await loader.chip.getMinorChipVersion(loader)); } catch (_) {}
    log("Connected to the " + name + (rev != null ? " " + fmtRev(rev) : "") + ".");
    await stopWatchdog(loader, def, log);
    const check = checkImages(files, chip, rev);
    if (check.errors.length) throw new Error(check.errors.join("; "));
    const sizes = files.map((f) => f.data.length), total = sizes.reduce((a, b) => a + b, 0);
    const before = (i) => sizes.slice(0, i).reduce((a, b) => a + b, 0);
    await loader.writeFlash({
      fileArray: files.map((f) => ({ data: bytesToBinaryString(f.data), address: f.offset })),
      flashSize: "keep", flashMode: "keep", flashFreq: "keep",
      eraseAll: false, // never: what the images do not cover (NVS, the core dump) stays
      compress: true,
      reportProgress: (i, written, of) => {
        if (!files[i]) return;
        progress({ done: before(i) + (of ? sizes[i] * Math.min(1, written / of) : 0), total, file: files[i], index: i, count: files.length });
      },
      // esptool-js then compares each region with the flash's own MD5
      calculateMD5Hash: (bstr) => md5Hex(binaryStringToBytes(bstr)),
    });
    progress({ done: total, total, file: files[files.length - 1], index: files.length - 1, count: files.length });
    log("All " + files.length + " images written and verified (MD5). Restarting the chip…");
    await restartChip(loader, def, log);
  } finally {
    await release(serial);
  }
}

// The RTC watchdog counts on through a USB reset into the ROM: one the firmware
// has armed (a start or a restart it watches) would reset the chip in the middle
// of the flash. esptool.py does the same.
async function stopWatchdog(loader, def, log) {
  const w = def.wdt;
  try {
    await loader.writeReg(w.wprotect, w.key);
    await loader.writeReg(w.config0, 0);
    await loader.writeReg(w.wprotect, 0);
  } catch (e) { log("Could not stop the chip's watchdog (" + (e.message || e) + ")."); }
}

// Start the new firmware: clear the force-download flag, then the watchdog
// reset (the reply to the last write may not make it out before the reset).
async function restartChip(loader, def, log) {
  const { reg, mask } = def.forceDownload, w = def.wdt;
  try {
    const v = await loader.readReg(reg);
    if (v & mask) await loader.writeReg(reg, (v & ~mask) >>> 0);
  } catch (e) { log("Could not clear the force-download flag (" + (e.message || e) + "): the chip may restart into download mode again."); }
  await loader.writeReg(w.wprotect, w.key);   // unlock
  await loader.writeReg(w.config1, 5000);     // stage 0 timeout (slow-clock ticks)
  await loader.writeReg(w.config0, w.value);  // enable: stage 0 resets the chip
  try { await loader.writeReg(w.wprotect, 0); } catch (_) {} // lock (the reset can beat the reply)
  log("Restarted by the watchdog.");
}
