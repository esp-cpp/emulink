// node web/test/flasher_test.mjs -- checks web/flasher.js (no dependencies)
import assert from "node:assert/strict";
import {
  CHIPS, UsbSerialPort, checkImages, chipKey, describePort, fixEsptoolChipDetect, imageHeader, localOffsets, md5Hex,
  parseManifest, parseOffset, parsePartitionTable, romOverUsb, romTransport, securityInfoChipId, isPlaceholderCore, coreImageCrc, appElfSha256 } from "../flasher.js";

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log("ok - " + name); };

// ---- images -----------------------------------------------------------------
// esp_image_header_t: magic 0xE9 ... chip_id u16 @12, min_chip_rev u8 @14, min_chip_rev_full u16 @15, max_chip_rev_full u16 @17
function image(size, { chipId = 18, minRev = 1, maxRev = 199 } = {}) {
  const d = new Uint8Array(size);
  d[0] = 0xe9; d[1] = 3; d[12] = chipId & 0xff; d[13] = chipId >> 8;
  d[15] = minRev & 0xff; d[16] = minRev >> 8; d[17] = maxRev & 0xff; d[18] = maxRev >> 8;
  return d;
}
function partitionTable(entries) {
  const d = new Uint8Array(0xc00).fill(0xff);
  entries.forEach(([label, type, subtype, offset, size], i) => {
    const o = i * 32, v = new DataView(d.buffer, o, 32);
    d[o] = 0xaa; d[o + 1] = 0x50; d[o + 2] = type; d[o + 3] = subtype;
    v.setUint32(4, offset, true); v.setUint32(8, size, true);
    for (let k = 0; k < 16; k++) d[o + 12 + k] = k < label.length ? label.charCodeAt(k) : 0;
    v.setUint32(28, 0, true);
  });
  return d;
}
// the Tab5's partitions.csv: two emulator slots (no updater app)
const TAB5_PT = partitionTable([
  ["nvs", 1, 2, 0xa000, 0x6000], ["otadata", 1, 0, 0x10000, 0x2000], ["phy_init", 1, 1, 0x12000, 0x1000],
  ["ota_0", 0, 0x10, 0x20000, 0x7e0000], ["ota_1", 0, 0x11, 0x800000, 0x7e0000], ["coredump", 1, 3, 0xfe0000, 0x10000],
]);
const tab5Files = () => [
  { offset: 0x2000, name: "bootloader.bin", data: image(26432) },
  { offset: 0x9000, name: "partition-table.bin", data: TAB5_PT },
  { offset: 0x10000, name: "ota_data_initial.bin", data: new Uint8Array(0x2000).fill(0xff) },
  { offset: 0x20000, name: "tab5-emu.bin", data: image(2506720) },
];
// the box's before its two emulator slots: the emulator, and an updater app in ota_1
const BOX_PT = partitionTable([
  ["nvs", 1, 2, 0x9000, 0x6000], ["phy_init", 1, 1, 0xf000, 0x1000], ["otadata", 1, 0, 0x10000, 0x2000],
  ["ota_0", 0, 0x10, 0x20000, 12 << 20], ["ota_1", 0, 0x11, 0xc20000, 2 << 20], ["coredump", 1, 3, 0xe20000, 0x10000],
]);
const boxFiles = () => [
  { offset: 0x0, name: "bootloader.bin", data: image(21000, { chipId: 9, minRev: 0 }) },
  { offset: 0x8000, name: "partition-table.bin", data: BOX_PT },
  { offset: 0x10000, name: "ota_data_initial.bin", data: new Uint8Array(0x2000).fill(0xff) },
  { offset: 0x20000, name: "esp-box-emu.bin", data: image(3500000, { chipId: 9, minRev: 0 }) },
  { offset: 0xc20000, name: "esp-box-emu-updater.bin", data: image(420000, { chipId: 9, minRev: 0 }) },
];

await test("chipKey / parseOffset / describePort", () => {
  assert.equal(chipKey("ESP32-P4"), "esp32p4");
  assert.equal(chipKey("ESP32-P4 (revision v1.3)"), "esp32p4");
  assert.equal(chipKey("esp32s3"), "esp32s3");
  assert.equal(parseOffset("0xd20000"), 0xd20000);
  assert.equal(parseOffset(8192), 8192);
  assert.ok(Number.isNaN(parseOffset("0x20oops")));
  assert.equal(describePort({ usbVendorId: 0x303a, usbProductId: 0x1001 }), "USB-Serial-JTAG (303a:1001)");
  assert.match(describePort({ usbVendorId: 0x1209, usbProductId: 0x0d32 }), /not an Espressif ROM port/);
});

await test("parseManifest", () => {
  const m = parseManifest(JSON.stringify({
    version: "v1.0.0-33-gd0f808b", project: "tab5-emu", chip: "esp32p4", commit: "d0f808bde33f", built: "2026-11-28",
    files: [{ offset: 0x20000, path: "tab5-emu.bin", role: "app" }, { offset: "0x2000", path: "bootloader.bin", role: "bootloader" }],
  }));
  assert.equal(m.chip, "esp32p4");
  assert.deepEqual(m.files.map((f) => f.offset), [0x2000, 0x20000]);
  assert.equal(m.files[0].role, "bootloader");
  assert.equal(m.project, "tab5-emu");
  assert.throws(() => parseManifest("{"), /not valid JSON/);
  assert.throws(() => parseManifest({ version: "v1", chip: "esp32c3", files: [{ offset: 0, path: "a.bin" }] }), /cannot flash/);
  assert.throws(() => parseManifest({ version: "v1", chip: "esp32p4", files: [{ offset: 0, path: "../x.bin" }] }), /plain file name/);
  assert.throws(() => parseManifest({ version: "v1", chip: "esp32p4", files: [{ offset: 0x2100, path: "a.bin" }] }), /4 KiB/);
  assert.throws(() => parseManifest({ version: "v1", chip: "esp32p4", files: [{ offset: 0, path: "a.bin" }, { offset: 0, path: "b.bin" }] }), /twice/);
});

await test("parseManifest: the game core files (tab5-emu)", () => {
  const base = { version: "v2", chip: "esp32p4", files: [{ offset: 0x20000, path: "tab5-emu.bin" }] };
  const sha = "8197582860".padEnd(64, "0");
  assert.equal(parseManifest(base).cores, null);
  const m = parseManifest({ ...base, cores: { card_dir: "cores/81975828", elf_sha256: sha,
    files: [{ path: "cores/nes.bin", size: 90624 }, { path: "cores/tpm.bin", size: 3194368 }] } });
  assert.equal(m.cores.elf_sha256, sha);
  assert.deepEqual(m.cores.files.map((f) => [f.file, f.size]), [["nes.bin", 90624], ["tpm.bin", 3194368]]);
  const bad = (cores) => () => parseManifest({ ...base, cores });
  assert.throws(bad({ elf_sha256: "123", files: [{ path: "cores/a.bin", size: 1 }] }), /SHA-256/);
  assert.throws(bad({ elf_sha256: sha, files: [] }), /lists no files/);
  assert.throws(bad({ elf_sha256: sha, files: [], shared_files: [] }), /lists no files/);
  assert.throws(bad({ elf_sha256: sha }), /not a list/);
  assert.throws(bad({ elf_sha256: sha, files: [{ path: "a.bin", size: 1 }] }), /plain file name/);
  assert.throws(bad({ elf_sha256: sha, files: [{ path: "cores/../x.bin", size: 1 }] }), /plain file name/);
  assert.throws(bad({ elf_sha256: sha, files: [{ path: "cores/a/b.bin", size: 1 }] }), /plain file name/);
  assert.throws(bad({ elf_sha256: sha, files: [{ path: "cores/a.bin" }] }), /no size/);
  // shared core files (emulator-SDK cores): their header's SHA-256, for copying only what differs
  const hs = "ab".repeat(32);
  assert.deepEqual(m.cores.shared, []);
  const ms = parseManifest({ ...base, cores: { card_dir: "cores/81975828", elf_sha256: sha, files: [{ path: "cores/a.bin", size: 1 }],
    shared_files: [{ path: "cores/genesis.core", size: 684964, header_sha256: hs }] } });
  assert.deepEqual(ms.cores.shared, [{ path: "cores/genesis.core", file: "genesis.core", size: 684964, header_sha256: hs, placeholder: false }]);
  // a build whose cores are all shared ones (both emulators' now), one of them without its game
  const all = parseManifest({ ...base, cores: { card_dir: "cores/81975828", elf_sha256: sha, files: [],
    shared_files: [{ path: "cores/nes.core", size: 9, header_sha256: hs }, { path: "cores/tpm.core", size: 9, header_sha256: hs, placeholder: true }] } });
  assert.deepEqual(all.cores.files, []);
  assert.deepEqual(all.cores.shared.map((f) => [f.file, f.placeholder]), [["nes.core", false], ["tpm.core", true]]);
  const files = [{ path: "cores/a.bin", size: 1 }];
  assert.throws(bad({ elf_sha256: sha, files, shared_files: [{ path: "cores/n.core", size: 5 }] }), /header_sha256/);
  assert.throws(bad({ elf_sha256: sha, files, shared_files: [{ path: "cores/../n.core", size: 5, header_sha256: hs }] }), /plain file name/);
  assert.throws(bad({ elf_sha256: sha, files, shared_files: {} }), /not a list/);
});

await test("localOffsets: flasher_args.json, else the layout", () => {
  const args = JSON.stringify({ flash_files: { "0x0": "bootloader/bootloader.bin", "0xc20000": "updater/esp-box-emu-updater.bin" } });
  const out = localOffsets([
    { name: "flasher_args.json", data: new TextEncoder().encode(args) },
    { name: "bootloader.bin", data: new Uint8Array(1) },
    { name: "esp-box-emu-updater.bin", data: new Uint8Array(1) },
    { name: "esp-box-emu.bin", data: new Uint8Array(1) },
    { name: "other.bin", data: new Uint8Array(1) },
  ], { "esp-box-emu.bin": 0x20000 });
  assert.deepEqual(out.map((f) => [f.name, f.offset]), [["bootloader.bin", 0x0], ["esp-box-emu-updater.bin", 0xc20000], ["esp-box-emu.bin", 0x20000], ["other.bin", NaN]]);
  assert.throws(() => localOffsets([{ name: "flasher_args.json", data: "{" }]), /not valid JSON/);
});

await test("parsePartitionTable / imageHeader", () => {
  const p = parsePartitionTable(TAB5_PT);
  assert.equal(p.length, 6);
  assert.deepEqual([p[0].label, p[0].offset, p[0].size], ["nvs", 0xa000, 0x6000]);
  assert.deepEqual(imageHeader(image(64, { chipId: 18, minRev: 1, maxRev: 199 })), { chipId: 18, minRev: 1, maxRev: 199 });
  assert.equal(imageHeader(TAB5_PT), null);
});

await test("coreImageCrc: the same core with another version in its header is the same", () => {
  const core = (crc, version) => {
    const h = new Uint8Array(512); h.set(new TextEncoder().encode("EMUCORE\0")); h.set(new TextEncoder().encode(version), 84);
    new DataView(h.buffer).setUint32(80, crc, true); return h;
  };
  assert.equal(coreImageCrc(core(0xd061e518, "v2.0.0")), 0xd061e518);
  assert.equal(coreImageCrc(core(0xd061e518, "v2.1.0")), coreImageCrc(core(0xd061e518, "v2.0.0")));
  assert.equal(coreImageCrc(new Uint8Array(512)), null);
  assert.equal(coreImageCrc(new Uint8Array(0)), null);
});

await test("appElfSha256: the app description's, nothing without one", () => {
  const d = image(4096);
  assert.equal(appElfSha256(d), "");
  new DataView(d.buffer).setUint32(32, 0xabcd5432, true);
  for (let i = 0; i < 32; i++) d[32 + 0x90 + i] = i;
  assert.equal(appElfSha256(d), [...Array(32).keys()].map((b) => b.toString(16).padStart(2, "0")).join(""));
  assert.equal(appElfSha256(d.subarray(0, 200)), "");
});

await test("checkImages: the emulator's image alone (an update) has no errors", () => {
  const app = tab5Files().slice(3);
  assert.deepEqual(checkImages(app, "esp32p4", 103).errors, []);
  assert.match(checkImages(app, "esp32s3", 2).errors.join(), /another chip/);
});

await test("checkImages: the Tab5's full flash passes, keeping NVS", () => {
  const r = checkImages(tab5Files(), "esp32p4", 103);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.kept.map((p) => p.label), ["nvs"]);
});

await test("checkImages: an older box build's full flash (with its updater) passes, keeping NVS", () => {
  const r = checkImages(boxFiles(), "esp32s3", 2);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.kept.map((p) => p.label), ["nvs"]);
});

await test("isPlaceholderCore: a core's header says it was built without its game", () => {
  const header = (version) => { const h = new Uint8Array(512); [...version].forEach((c, i) => { h[84 + i] = c.charCodeAt(0); }); return h; };
  assert.equal(isPlaceholderCore(header("no game: v2.0.0-31-gb8c7482")), true);
  assert.equal(isPlaceholderCore(header("v2.0.0-31-gb8c7482")), false);
  assert.equal(isPlaceholderCore(new Uint8Array(10)), false);
});

await test("checkImages: says so without the OTA data (an update's slot would go on booting)", () => {
  assert.match(checkImages(tab5Files().filter((f) => f.offset !== 0x10000), "esp32p4").warnings.join(), /no OTA data/);
});

await test("checkImages: refuses what would not boot or would overwrite NVS", () => {
  const withFile = (f) => { const fs = tab5Files(); fs.push(f); return fs; };
  assert.match(checkImages(withFile({ offset: 0xa000, name: "nvs.bin", data: new Uint8Array(16) }), "esp32p4").errors.join(), /overwrite the nvs partition/);
  const s3 = tab5Files(); s3[3] = { ...s3[3], data: image(1000, { chipId: 9 }) };
  assert.match(checkImages(s3, "esp32p4").errors.join(), /another chip/);
  assert.match(checkImages(tab5Files(), "esp32p4", 300).errors.join(), /v0\.1 to v1\.99, not on this chip's v3\.0/);
  const big = tab5Files(); big[3] = { ...big[3], data: image(0x7e0000 + 1) };
  assert.match(checkImages(big, "esp32p4").errors.join(), /larger than the ota_0 partition/);
  // (the box: an updater too big for its slot)
  const bigUpdater = boxFiles(); bigUpdater[4] = { ...bigUpdater[4], data: image((2 << 20) + 1, { chipId: 9, minRev: 0 }) };
  assert.match(checkImages(bigUpdater, "esp32s3").errors.join(), /larger than the ota_1 partition/);
  const notApp = tab5Files(); notApp[3] = { ...notApp[3], data: new Uint8Array(100) };
  assert.match(checkImages(notApp, "esp32p4").errors.join(), /not an app image/);
  const overlap = tab5Files(); overlap[1] = { ...overlap[1], offset: 0x8000 };
  assert.match(checkImages(overlap, "esp32p4").errors.join(), /overlap/);
  assert.match(checkImages(tab5Files(), "esp32s3").errors.join(), /another chip/);
  assert.match(checkImages([{ offset: 0x2000, name: "a.bin", data: image(10) }], "esp32p4").warnings.join(), /no partition table/);
});

await test("md5Hex", () => {
  assert.equal(md5Hex(new Uint8Array(0)), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5Hex(new TextEncoder().encode("abc")), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(md5Hex(new TextEncoder().encode("a".repeat(1000))), "cabe45dcc9ae5b66ba86600cca6b8ba8");
});

await test("the chip constants (IDF registers)", () => {
  assert.equal(CHIPS.esp32p4.bootloader, 0x2000);
  assert.equal(CHIPS.esp32p4.forceDownload.reg, 0x50110008); // LP_SYSTEM_REG_SYS_CTRL_REG
  assert.equal(CHIPS.esp32p4.forceDownload.mask, 1 << 2);
  assert.equal((CHIPS.esp32p4.wdt.value >>> 28) & 7, 4);     // LP_WDT_STG_SEL_RESET_RTC
  assert.equal(CHIPS.esp32p4.wdt.value >>> 31, 1);
  assert.equal(CHIPS.esp32s3.wdt.value, 0xd0000102);         // esptool's rtc_wdt_reset
});

await test("romOverUsb / romTransport: WebUSB on Android, Web Serial on a desktop", () => {
  const serial = { requestPort() {} }, usb = { requestDevice() {} };
  const android = { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/141.0", serial, usb };
  assert.equal(romOverUsb(android), true);
  assert.equal(romTransport(android), "usb");
  assert.equal(romTransport({ userAgentData: { platform: "Android" }, userAgent: "", usb }), "usb");
  assert.equal(romTransport({ userAgent: "Mozilla/5.0 (Macintosh) Chrome/141.0", serial, usb }), "serial");
  assert.equal(romTransport({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/141.0", usb }), "usb");
  assert.equal(romTransport({ userAgent: "Mozilla/5.0 Firefox/140.0" }), null);
});

await test("securityInfoChipId", () => {
  const d = new Uint8Array(22); d[12] = 18;
  assert.equal(securityInfoChipId(d), 18);
  assert.equal(securityInfoChipId(new Uint8Array(14)), null); // the ESP32-S2's reply
});

await test("fixEsptoolChipDetect: the P4 by its chip id, the others by the magic word", async () => {
  const MAGIC = 0x40001000;
  class Loader {
    constructor(id, supported = true) { this.id = id; this.supported = supported; this.chip = null; this.IS_STUB = false; this.reads = []; }
    async readReg(addr) { this.reads.push(addr); return 0xdead; }
    async command(op) {
      if (op !== 0x14 || !this.supported) throw new Error("unsupported command error");
      const d = new Uint8Array(22); d[12] = this.id; return [0, d];
    }
  }
  fixEsptoolChipDetect(Loader);
  fixEsptoolChipDetect(Loader); // (once)
  const p4 = new Loader(18);
  assert.equal(await p4.readReg(MAGIC), 182303440);
  assert.deepEqual(p4.reads, []); // the ROM never reads 0x40001000
  const s3 = new Loader(9);
  assert.equal(await s3.readReg(MAGIC), 0xdead);
  const esp32 = new Loader(0, false);
  assert.equal(await esp32.readReg(MAGIC), 0xdead);
  const stub = new Loader(18); stub.IS_STUB = true; stub.chip = {};
  assert.equal(await stub.readReg(MAGIC), 0xdead); // (writeFlash's read through the stub: unchanged)
  assert.equal(await p4.readReg(0x50110008), 0xdead);
});

// ---- UsbSerialPort against a WebUSB device stand-in (the USB-Serial-JTAG's interfaces) ----
class MockDevice {
  constructor({ cdc = true, claimFails = false } = {}) {
    this.vendorId = 0x303a; this.productId = 0x1001; this.configuration = null; this.calls = [];
    this.cdc = cdc; this.claimFails = claimFails; this.incoming = []; this.waiting = null; this.inflight = 0; this.maxInflight = 0;
    this.written = [];
  }
  async open() { this.calls.push("open"); }
  async selectConfiguration(c) {
    this.calls.push("config " + c);
    const ep = (endpointNumber, direction, type) => ({ endpointNumber, direction, type, packetSize: 64 });
    this.configuration = { interfaces: [
      { interfaceNumber: 0, alternate: { interfaceClass: 2, interfaceSubclass: 2, endpoints: [ep(2, "in", "interrupt")] } },
      ...(this.cdc ? [{ interfaceNumber: 1, alternate: { interfaceClass: 10, interfaceSubclass: 0, endpoints: [ep(1, "out", "bulk"), ep(2, "in", "bulk")] } }] : []),
      { interfaceNumber: 2, alternate: { interfaceClass: 255, interfaceSubclass: 255, endpoints: [ep(3, "out", "bulk"), ep(3, "in", "bulk")] } },
    ] };
  }
  async claimInterface(i) { if (this.claimFails) throw new DOMException("Unable to claim interface.", "NetworkError"); this.calls.push("claim " + i); }
  async releaseInterface(i) { this.calls.push("release " + i); }
  async controlTransferOut(setup, data) { this.calls.push(`ctl 0x${setup.request.toString(16)} v${setup.value} i${setup.index}` + (data ? " " + [...data].join(",") : "")); return { status: "ok" }; }
  async clearHalt() {}
  feed(bytes) { this.incoming.push(Uint8Array.from(bytes)); const w = this.waiting; this.waiting = null; w?.(); }
  async transferIn(ep, len) {
    this.inflight++; this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      while (!this.incoming.length) await new Promise((r) => (this.waiting = r));
      const b = this.incoming.shift();
      return { status: "ok", data: new DataView(b.buffer, b.byteOffset, b.byteLength) };
    } finally { this.inflight--; }
  }
  async transferOut(ep, data) { this.written.push([...data]); return { status: "ok", bytesWritten: data.length }; }
  async close() { this.calls.push("close"); }
}

await test("UsbSerialPort: open, read, write, signals, close", async () => {
  const d = new MockDevice();
  const port = new UsbSerialPort(d);
  assert.deepEqual(port.getInfo(), { usbVendorId: 0x303a, usbProductId: 0x1001 });
  assert.equal(port.readable, null);
  await port.open({ baudRate: 115200 });
  assert.deepEqual(d.calls, ["open", "config 1", "claim 0", "claim 1", "ctl 0x20 v0 i0 0,194,1,0,0,0,8"]);
  const reader = port.readable.getReader();
  d.feed([1, 2, 3]);
  assert.deepEqual([...(await reader.read()).value], [1, 2, 3]);
  const w = port.writable.getWriter();
  await w.write(new Uint8Array([0xc0, 0x00, 0xc0])); w.releaseLock();
  assert.deepEqual(d.written, [[0xc0, 0x00, 0xc0]]);
  await port.setSignals({ dataTerminalReady: true });
  await port.setSignals({ requestToSend: true });
  await port.setSignals({ dataTerminalReady: false });
  assert.deepEqual(d.calls.slice(-3), ["ctl 0x22 v1 i0", "ctl 0x22 v3 i0", "ctl 0x22 v2 i0"]);
  // a read left in flight by a cancelled stream: its bytes go to the next one
  const pending = reader.read();
  await new Promise((r) => setTimeout(r, 5));
  await reader.cancel();
  await pending.catch(() => {});
  assert.equal(port.readable.locked, false); // a new stream, as a SerialPort's
  d.feed([9, 8]);
  const r2 = port.readable.getReader();
  assert.deepEqual([...(await r2.read()).value], [9, 8]);
  assert.equal(d.maxInflight, 1);
  r2.releaseLock();
  await port.close();
  assert.deepEqual(d.calls.slice(-3), ["release 1", "release 0", "close"]);
  assert.equal(port.readable, null);
});

await test("UsbSerialPort: no CDC data interface, or one the system holds", async () => {
  const noCdc = new MockDevice({ cdc: false });
  await assert.rejects(new UsbSerialPort(noCdc).open(), /no USB serial/);
  assert.equal(noCdc.calls.at(-1), "close");
  const held = new MockDevice({ claimFails: true });
  await assert.rejects(new UsbSerialPort(held).open(), /taken/);
  assert.equal(held.calls.at(-1), "close");
});

console.log(`${n} tests passed`);
