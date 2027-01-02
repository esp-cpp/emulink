// node web/test/link_test.mjs -- checks web/link.js's firmware update (no dependencies)
import assert from "node:assert/strict";
import { MAX_PAYLOAD, OtaError, Parser, UsbLink, buildFrame, sendUpdate } from "../link.js";

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log("ok - " + name); };

const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
const error = (code, text) => [0x06, new Uint8Array([...u32(code), ...new TextEncoder().encode(text)])];

// An emulator on USB, as far as UsbLink uses one: what it is sent goes through
// the same framing to `answer(type, payload)` for the OTA module (0), which
// returns the reply's [type, payload], several of them, or null for none. Its
// replies carry no correlation id (the espp OTA service's do not); module 0x20
// echoes, with one.
class FakeUsb {
  constructor(answer) {
    this.answer = answer; this.seen = []; this.queue = []; this.wake = null; this.parser = new Parser();
    this.configuration = { interfaces: [{ interfaceNumber: 2, alternates: [{ alternateSetting: 0, interfaceClass: 0xff,
      endpoints: [{ type: "bulk", direction: "in", endpointNumber: 3 }, { type: "bulk", direction: "out", endpointNumber: 3 }] }] }] };
  }
  async open() {} async close() { this.gone = true; this.wake?.(); } async claimInterface() {} async releaseInterface() {}
  push(frame) { frame[2] |= 1; /* reply */ this.queue.push(this.sealed(frame)); this.wake?.(); }
  sealed(f) { // (the flags changed: its CRC again)
    let c = 0xffffffff;
    for (let i = 0; i < f.length - 4; i++) { c ^= f[i]; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
    new DataView(f.buffer).setUint32(f.length - 4, ~c >>> 0, true);
    return f;
  }
  async transferOut(ep, data) {
    if (this.gone) throw new Error("The device was disconnected.");
    for (const f of this.parser.feed(new Uint8Array(data))) {
      if (f.module === 0x20) { this.push(buildFrame(0x20, f.type, f.payload, f.correlation)); continue; }
      this.seen.push([f.type, f.payload.length, f.correlation]);
      const r = this.answer(f.type, f.payload);
      if (r === "gone") { this.gone = true; this.wake?.(); throw new Error("The device was disconnected."); }
      for (const [type, payload] of r == null ? [] : Array.isArray(r[0]) ? r : [r]) this.push(buildFrame(0, type, payload));
    }
    return { status: "ok", bytesWritten: data.length };
  }
  async transferIn() {
    while (!this.queue.length) {
      if (this.gone) throw new Error("The device was disconnected.");
      await new Promise((r) => (this.wake = r));
    }
    return { status: "ok", data: new DataView(this.queue.shift().buffer) };
  }
}
const open = async (answer) => { const usb = new FakeUsb(answer); return [usb, await new UsbLink(usb).open()]; };
// an emulator that takes the update
const taker = () => {
  const got = [];
  return [got, (type, p) => {
    if (type === 1) { got.length = 0; return [0x05, u32(0)]; }
    if (type === 2) { got.push(...p); return [0x05, u32(got.length)]; }
    return [0x05, u32(got.length)];
  }];
};
const image = Uint8Array.from({ length: 3 * MAX_PAYLOAD + 100 }, (_, i) => (i * 7) & 0xff);

await test("an update goes in: BEGIN with its size, DATA a frame at a time, FINISH", async () => {
  const [got, answer] = taker();
  const [usb, link] = await open(answer);
  const seen = [];
  await sendUpdate(link, 0, image, (a, b) => seen.push([a, b]));
  assert.deepEqual(got, [...image]);
  assert.deepEqual(usb.seen.map((s) => s[0]), [1, 2, 2, 2, 2, 3]);
  assert.deepEqual(usb.seen.map((s) => s[1]), [4, MAX_PAYLOAD, MAX_PAYLOAD, MAX_PAYLOAD, 100, 0]);
  assert.ok(usb.seen.every((s) => s[2] === null)); // (no correlation ids, as espp's own client)
  assert.deepEqual(seen.at(-1), [image.length, image.length]);
  await link.close();
});

await test("requests with correlation ids still work in between", async () => {
  const [, answer] = taker();
  const [, link] = await open(answer);
  const up = sendUpdate(link, 0, image);
  const r = await Promise.all([1, 2, 3].map((t) => link.request(0x20, t, new Uint8Array([t]))));
  assert.deepEqual(r.map((f) => f.payload[0]), [1, 2, 3]);
  await up;
  await link.close();
});

await test("a PROGRESS frame is no answer", async () => {
  const [, link] = await open((type) => (type === 2 ? [[0x07, new Uint8Array(8)], [0x05, u32(1)]] : [0x05, u32(0)]));
  await sendUpdate(link, 0, image);
  await link.close();
});

await test("a session an earlier page left behind is aborted, once", async () => {
  let busy = true;
  const [usb, link] = await open((type) => {
    if (type === 1 && busy) return error(16, "begin failed: busy");
    if (type === 4) busy = false;
    return [0x05, u32(0)];
  });
  await sendUpdate(link, 0, image.subarray(0, 10));
  assert.deepEqual(usb.seen.map((s) => s[0]), [1, 4, 1, 2, 3]);
  await link.close();
});

await test("a refused BEGIN says why, and nothing more is sent", async () => {
  const [usb, link] = await open(() => error(1, "refused: a game is running"));
  await assert.rejects(sendUpdate(link, 0, image), (e) => e instanceof OtaError && e.code === 1 && e.message === "refused: a game is running");
  assert.deepEqual(usb.seen.map((s) => s[0]), [1]);
  await link.close();
});

await test("an error in the middle aborts the session", async () => {
  let n = 0;
  const [usb, link] = await open((type) => (type === 2 && ++n === 2 ? error(5, "write failed: I/O error") : [0x05, u32(0)]));
  await assert.rejects(sendUpdate(link, 0, image), /write failed/);
  assert.deepEqual(usb.seen.map((s) => s[0]), [1, 2, 2, 4]);
  await link.close();
});

await test("an image that does not check out (FINISH) is an error too", async () => {
  const [usb, link] = await open((type) => (type === 3 ? error(22, "finish (validate/activate) failed") : [0x05, u32(0)]));
  await assert.rejects(sendUpdate(link, 0, image), /validate/);
  assert.deepEqual(usb.seen.map((s) => s[0]), [1, 2, 2, 2, 2, 3, 4]);
  await link.close();
});

await test("the emulator unplugged half way: the update fails at once", async () => {
  let n = 0;
  const [, link] = await open((type) => (type === 2 && ++n === 2 ? "gone" : [0x05, u32(0)]));
  const t0 = Date.now();
  await assert.rejects(sendUpdate(link, 0, image), /disconnected/);
  assert.ok(Date.now() - t0 < 1000);
});

await test("an empty image is not sent", async () => {
  const [usb, link] = await open(() => [0x05, u32(0)]);
  await assert.rejects(sendUpdate(link, 0, new Uint8Array(0)), /empty/);
  assert.equal(usb.seen.length, 0);
  await link.close();
});

console.log(n + " tests passed");
process.exit(0);
