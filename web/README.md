# Emulator Console (web)

The page esp-box-emu and tab5-emu advertise as their WebUSB landing page
(`esp-cpp.github.io/esp-box-emu/`, `esp-cpp.github.io/tab5-emu/`): Chrome or
Edge offers it when the emulator is plugged in. It talks to the device's link
(the vendor interface, the same protocol as `tools/emulink`) and its console
(the CDC port, with Web Serial).

- **Dashboard**: what runs, frame rate, memory, firmware, uptime, last crash,
  the SD card's USB drive mode, and a warning when the firmware's game core
  files are not all on the card.
- **Screen**: the game's (or the launcher's) screen, live, with an on-screen
  controller (or the keyboard), save states and quit. The screen is a touch
  screen too: click or drag on it to touch the device's screen there.
- **Library**: the games by console with their boxart; play, filter (the
  launcher too), add a game (ROM + boxart + metadata.csv), remove one.
- **Files**: browse the SD card, download, upload (drag and drop), new
  folder, delete.
- **Settings**: volume, mute, brightness, video scaling, resume last save
  (haptics on the box), as in the launcher.
- **System**: chip, partitions, reset reason, the services on the link,
  restart (or into download mode), and the firmware update (see below). The
  generic services open in their espp web apps.
  **Core files** (see below) copies the running firmware's game core files
  to the SD card.
- **Full flash**: every image of a build written through the chip's ROM
  download mode (see below). It also works without a connection, for an
  emulator that no longer starts.
- **Console**: the console log, filtered, saved.

Plain HTML / CSS / ES modules, no build step. `link.js` is the protocol
(stream_frame frames, emu.control, the espp system service), `flasher.js` the
full flash (no DOM), `app.js` the page. It lives in esp-cpp/emulink (with
`tools/emulink`), a submodule of both emulators.

## Firmware update

**Update firmware…** on the System tab sends the published build's emulator
image (`firmware/latest/`, as for the full flash below) to the running
emulator, which writes its other slot, checks the image and restarts into it
(the espp OTA service, `sendUpdate()` in `link.js`). The page connects to it
again and copies the build's core files to the card, those that differ. It
needs no file and no other page, and works wherever WebUSB does, Android
included.

- Before it starts, the page says what runs and what it would bring. Save
  states of Metal Gear Solid and The Phantom Menace load only in the very core
  that made them: if the build has another one than the card, it says so
  (`breaksStates()`: the core's own CRC, not the version beside it).
- A page closed half way leaves the running firmware as it is. The next update
  begins anew.
- **My own build…** hands a `.bin` file of yours to the espp OTA console.
- An emulator on the older flash layout (its discovery lists no OTA service)
  is sent to the full flash, once.

## Full flash

A firmware update replaces the emulator only (it writes its other slot
itself). A full flash writes every image of a build at its flash offset:
bootloader, partition table, OTA data and the emulator. That brings the
bootloader and partition table up to date (a device on the older layout,
with an updater in `ota_1`, gets its two emulator slots this way), and
repairs an emulator that no longer starts. The chip is never erased as a whole: NVS and the core dump stay, and
the SD card is not touched, except that a published build's core files
(below) are copied to it once the emulator is back.

1. **Full flash…**: the images are fetched and checked, then the emulator is
   asked (system module) to restart into its ROM download mode. The link
   drops, and the ROM shows up as Espressif's `303a:1001` "USB JTAG/serial
   debug unit". An emulator that does not answer: hold its BOOT button while
   resetting it or plugging it in.
2. **Pick the download-mode port and flash** (a second click, because
   choosing a port needs a user gesture): esptool-js connects to the ROM
   without a reset, writes every image compressed and checks each against the
   flash's MD5. Then it clears the force-download flag and restarts the chip
   with the RTC / LP watchdog, and the page reconnects to the emulator.

The images come from:
- **The published build**: `firmware/latest/manifest.json` next to the page,
  with the `.bin` files beside it.
  - Format: `{"version", "project", "chip", "commit", "built", "note",
    "files": [{"offset", "path", "role"}], "cores"}`; `cores` (tab5-emu) is
    `{"card_dir", "elf_sha256", "files": [{"path": "cores/<core>.bin",
    "size"}]}`.
  - Each emulator's Pages workflow publishes its newest build there: a
    release's, or a later one of main.
- **Your own build's files**: its `.bin` files and `flasher_args.json`, which
  gives their offsets.
  - From CI, unzip `firmware-binaries.zip` and pick everything in it.
  - Without `flasher_args.json`, each emulator's own file names get its
    layout, or you type the offsets in.

Before anything is written, `checkImages()` checks the images:
- every image is built for this chip and for its revision (from the image
  headers);
- nothing overlaps, and each image fits its partition;
- no image would overwrite an NVS partition.

### The port

- **Desktop browsers** reach the ROM with Web Serial.
- **Android's Chrome** has Web Serial but never lists USB serial ports, while
  its WebUSB chooser does list the ROM. So on Android the ROM is opened as a
  USB device: `UsbSerialPort` (`flasher.js`) is the part of a `SerialPort`
  that esptool-js uses, built on WebUSB's CDC-ACM interfaces. Android has no
  driver holding those.
- **Desktop serial drivers** do hold CDC-ACM interfaces, so WebUSB cannot
  claim them there.

The card names the way it uses and offers the other one ("Pick it as a USB
device instead") when both exist.

### esptool-js

The flashing is done by **esptool-js** (<https://github.com/espressif/esptool-js>),
© Espressif Systems, Apache License 2.0. It is vendored same-origin as
`esptool-bundle.js`: version 0.5.7, verbatim from
`https://cdn.jsdelivr.net/npm/esptool-js@0.5.7/bundle.js`, the same file
espp's `components/usb_device/web/` carries. `flasher.js` patches two things at
runtime; re-check both when bumping the version.
- `fixEsptoolChipDetect`: 0.5.7 detects the chip by reading `0x40001000`.
  The ESP32-P4's ROM cannot read that address: it panics (load access fault)
  and never answers again until it is reset. The patch asks the ROM for its
  chip id first (GET_SECURITY_INFO), as esptool does.
- `fixEsptoolReadTimeout`: 0.5.7 drops a read that timed out but leaves it
  queued on the stream, where it swallows the chip's next bytes. A ROM
  already waiting in download mode then never syncs.

`node web/test/flasher_test.mjs` checks `flasher.js` without dependencies:
the manifest, offsets, the image and partition checks, MD5, the port choice,
`UsbSerialPort` against a WebUSB stand-in, and the chip-detect patch.
`node web/test/link_test.mjs` checks the firmware update in `link.js` against a
stand-in for the emulator.

Try it locally: `python3 -m http.server -d web 8000`, then open
http://localhost:8000 (WebUSB needs https or localhost). Only one program can
use the link at a time: close `emulink` first.

The pages workflow (`.github/workflows/pages.yml`) publishes this folder
on a push to main.

## Core files

The emulators keep their game cores on the SD card. Today's are emulator-SDK
cores, `/sdcard/cores/<core>.core`, which any firmware with the SDK runs
(STATUS's `cores.shared_dir` and `cores.shared`). Files that only the build
which made them can load go to `/sdcard/cores/<the first 8 hex digits of the
firmware's ELF SHA-256>/<core>.bin`: STATUS's `cores` is `{dir, files: {name:
size}}` (that folder, and the files the firmware needs there), null for a
firmware without core files, which hides all of this.

When the page connects (and when the card comes back from the PC), it lists
that folder and compares it with those files: a missing file, or one of
another size, is reported (with the card on the PC, or the listing failing,
it says the card could not be checked, and tries again a few seconds later).
Where the emulator runs the published build, shared cores that are not that
build's are named too (after the programmer or `idf.py flash`, say).
They are copied over the link from the published build (the manifest's
`cores`, when its `elf_sha256` is the firmware's), or from a build's `cores`
folder chosen on the System tab (its `cores.json` lists them; `build/cores`,
or `cores` in the CI's `firmware-binaries.zip`). Then the other builds'
folders under `/sdcard/cores` are deleted. An update to the published build,
or a full flash of it, copies its files by itself once the emulator runs it.

STATUS's `launch_error` says why the last game did not start (its core file
missing or damaged, say), and `launch_failures` counts the failures: the page
shows each new one as an error toast.
