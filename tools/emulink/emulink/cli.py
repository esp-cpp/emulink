"""emulink command line: python -m emulink <command> ..."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import struct
import sys
import time
import zlib
from typing import Optional

from . import espp_tools
from .control import Buttons, Control, ControlError
from .link import Link, LinkError, find_console_port, find_devices


def _progress(label: str):
    start = time.monotonic()

    def cb(done: int, total: int) -> None:
        if not sys.stderr.isatty():
            return
        pct = 100 * done // total if total else 100
        rate = done / max(time.monotonic() - start, 1e-3) / 1024
        sys.stderr.write(f"\r{label}: {pct:3d}% {done}/{total} bytes ({rate:.0f} KiB/s)")
        if done >= total:
            sys.stderr.write("\n")
        sys.stderr.flush()

    return cb


def _png(width: int, height: int, rgb: bytes) -> bytes:
    raw = b"".join(b"\x00" + rgb[y * width * 3:(y + 1) * width * 3] for y in range(height))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def frame_to_png(frame, big_endian: bool) -> bytes:
    return _png(frame.width, frame.height, frame.rgb(big_endian))


def _open(args, timeout_s: float = 0.0) -> Link:
    return Link(args.serial).open(timeout_s)


def cmd_devices(args) -> int:
    for d in find_devices():
        print(f"{d['serial']:12s} {d['product']:20s} bus {d['bus']} address {d['address']}  "
              f"console {find_console_port(d['serial']) or '-'}")
    return 0


def cmd_status(args) -> int:
    with _open(args) as link:
        print(json.dumps(Control(link).status(), indent=2))
    return 0


def cmd_info(args) -> int:
    with _open(args) as link:
        print(json.dumps(Control(link).info(), indent=2))
    return 0


def cmd_roms(args) -> int:
    with _open(args) as link:
        roms = Control(link).roms()
    if args.json:
        print(json.dumps(roms, indent=2))
        return 0
    console = None
    for r in roms:
        if r["console"] != console:
            console = r["console"]
            print(f"== {console}")
        print(f"   {r['name']}  ({r['path']})")
    return 0


def cmd_launch(args) -> int:
    with _open(args) as link:
        rom = Control(link).launch(args.match, wait=not args.no_wait, timeout_s=args.timeout)
    print(rom)
    return 0


def cmd_quit(args) -> int:
    with _open(args) as link:
        Control(link).quit(wait=not args.no_wait)
    return 0


def cmd_press(args) -> int:
    with _open(args) as link:
        c = Control(link)
        for _ in range(args.repeat):
            c.press(args.buttons, hold_ms=args.hold, gap_ms=args.gap)
    return 0


def cmd_hold(args) -> int:
    with _open(args) as link:
        Control(link).buttons(Buttons.parse(args.buttons), 0)
    return 0


def cmd_tap(args) -> int:
    with _open(args) as link:
        c = Control(link)
        for _ in range(args.repeat):
            c.tap(args.x, args.y, fingers=args.fingers, hold_ms=args.hold, frame=args.frame)
            if args.gap:
                time.sleep(args.gap / 1000)
    return 0


def cmd_touch(args) -> int:
    with _open(args) as link:
        if args.x is None:
            Control(link).release()
        elif args.y is None:
            raise SystemExit("touch: give x and y (or neither, to lift the finger)")
        else:
            Control(link).touch(args.x, args.y, fingers=args.fingers, frame=args.frame)
    return 0


def cmd_drag(args) -> int:
    with _open(args) as link:
        Control(link).drag(args.x0, args.y0, args.x1, args.y1, duration_ms=args.ms, steps=args.steps,
                           fingers=args.fingers, release=not args.no_release, frame=args.frame)
    return 0


def cmd_save(args) -> int:
    with _open(args) as link:
        Control(link).save(args.slot)
    return 0


def cmd_load(args) -> int:
    with _open(args) as link:
        Control(link).load(args.slot)
    return 0


def cmd_screenshot(args) -> int:
    with _open(args) as link:
        frame = Control(link).frame(progress=_progress("screenshot"))
        if args.byteswap is not None:
            big_endian = args.byteswap
        else:  # every core so far renders little-endian RGB565
            big_endian = frame.format == "rgb565be"
    out = args.output or time.strftime("screenshot-%Y%m%d-%H%M%S.png")
    with open(out, "wb") as f:
        if out.endswith(".png"):
            f.write(frame_to_png(frame, big_endian))
        else:  # the device's own screenshot file format
            f.write(struct.pack(">HH", frame.width, frame.height) + frame.data)
    print(out)
    return 0


def cmd_filter(args) -> int:
    with _open(args) as link:
        r = Control(link).console_filter(args.console)
    print(f"filter: {r.get('filter') or 'all'}  (consoles: {', '.join(r.get('consoles', [])) or 'none'})")
    return 0


def cmd_settings(args) -> int:
    with _open(args) as link:
        c = Control(link)
        r = None
        for change in args.change or [None]:
            r = c.settings(change)
    for name, value in r["settings"].items():
        lo, hi = r["limits"].get(name, ("", ""))
        print(f"{name:<11} {value:>4}   ({lo}..{hi})")
    return 0


def cmd_ls(args) -> int:
    with _open(args) as link:
        for e in Control(link).ls(args.path):
            print(f"{'d' if e['dir'] else '-'} {e['size']:>10} {e['name']}")
    return 0


def cmd_push(args) -> int:
    with _open(args) as link:
        for f in Control(link).push(args.local, args.remote, _progress(os.path.basename(args.local))):
            print(f)
    return 0


def cmd_pull(args) -> int:
    with _open(args) as link:
        data = Control(link).read_file(args.remote, _progress(os.path.basename(args.remote)))
    out = args.local or os.path.basename(args.remote)
    with open(out, "wb") as f:
        f.write(data)
    print(out)
    return 0


def cmd_rm(args) -> int:
    with _open(args) as link:
        Control(link).rm(args.path)
    return 0


def cmd_mkdir(args) -> int:
    with _open(args) as link:
        Control(link).mkdir(args.path)
    return 0


def cmd_add_rom(args) -> int:
    """Copy a game (and its boxart) to the card, list it in metadata.csv, reload."""
    with _open(args) as link:
        c = Control(link)
        rom_remote = f"{args.dir.strip('/')}/{os.path.basename(args.rom)}"
        c.push(args.rom, rom_remote, _progress(os.path.basename(args.rom)))
        boxart = ""
        if args.boxart:
            boxart = f"boxart/{os.path.basename(args.boxart)}"
            c.push(args.boxart, boxart, _progress(os.path.basename(args.boxart)))
        name = args.name or os.path.splitext(os.path.basename(args.rom))[0]
        total = c.add_rom(rom_remote, name, boxart)
    print(f"{rom_remote}: listed as {name!r} ({total} games)")
    return 0


def cmd_remove_rom(args) -> int:
    with _open(args) as link:
        c = Control(link)
        total = c.add_rom(args.rom, "", remove=True)
        if args.delete:
            c.rm(args.rom)
    print(f"{total} games")
    return 0


def cmd_reload(args) -> int:
    with _open(args) as link:
        print(Control(link).reload_roms())
    return 0


def _msc_disk(product: str) -> Optional[str]:
    """macOS: the BSD disk (e.g. disk20) of the emulator's SD card drive."""
    import re
    import subprocess

    try:
        out = subprocess.run(["ioreg", "-p", "IOService", "-l", "-w0", "-r", "-n", product],
                             capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = re.search(r'"BSD Name" = "(disk\d+)"', out)
    return m.group(1) if m else None


def _msc_mount(product: str) -> Optional[str]:
    """macOS: where the emulator's SD card is mounted, once it is."""
    import plistlib
    import subprocess

    disk = _msc_disk(product)
    if not disk:
        return None
    try:
        out = subprocess.run(["diskutil", "info", "-plist", f"{disk}s1"], capture_output=True, timeout=10).stdout
        mount = plistlib.loads(out).get("MountPoint") if out else None
    except (OSError, subprocess.TimeoutExpired, plistlib.InvalidFileException):
        return None
    return mount or None


def cmd_drive(args) -> int:
    """Hand the SD card to the PC (it mounts it), or take it back: on macOS the
    volume is ejected first, which the device needs before it can have it."""
    with _open(args) as link:
        serial = link.serial  # (check this device again, not the first one found)
        c = Control(link)
        if args.state == "on":
            c.usb_drive(True)
            if sys.platform == "darwin":
                deadline = time.monotonic() + 60
                mount = None
                while time.monotonic() < deadline and not mount:
                    time.sleep(0.5)
                    mount = _msc_mount(link.product)
                print(f"the PC has the SD card ({mount or 'not mounted yet'})")
            return 0
        if sys.platform == "darwin":
            disk = _msc_disk(link.product)
            if disk:
                import subprocess

                # Spotlight (mdsync) indexing a freshly mounted volume refuses
                # the unmount for a while: retry
                deadline = time.monotonic() + 60
                while True:
                    r = subprocess.run(["diskutil", "eject", disk], capture_output=True, text=True, timeout=60)
                    if r.returncode == 0 or time.monotonic() >= deadline:
                        break
                    time.sleep(2)
                if r.returncode != 0:
                    print(f"emulink: could not eject {disk}: {r.stderr.strip() or r.stdout.strip()}",
                          file=sys.stderr)
                    return 1
        try:
            c.usb_drive(False)
        except LinkError:
            pass  # the device may drop off the bus for a moment to take the card back
    # (re)connect and check
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            with Link(serial).open(5) as link:
                if not Control(link).status()["usb_drive"]:
                    print("the device has the SD card again")
                    return 0
        except (LinkError, ControlError):
            pass
        time.sleep(0.5)
    print("emulink: the device did not take the SD card back", file=sys.stderr)
    return 1


def cmd_reboot(args) -> int:
    with _open(args) as link:
        try:
            Control(link).reboot(bootloader=args.bootloader)
        except LinkError:
            pass  # the device may drop off the bus before its reply gets out
    if args.bootloader:
        # the ROM's download mode shows up as the chip's USB-Serial-JTAG port
        from serial.tools import list_ports

        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            for p in list_ports.comports():
                if p.vid == 0x303A and p.pid == 0x1001:
                    print(p.device)
                    return 0
            time.sleep(0.5)
        print("emulink: no download-mode port showed up", file=sys.stderr)
        return 1
    return 0


def cmd_log(args) -> int:
    """Follow the console; across a reboot (the port goes away and comes back)
    it reconnects, so a log can span a reset."""
    import serial

    out = open(args.output, "ab") if args.output else None
    write = out.write if out else sys.stdout.buffer.write
    end = time.monotonic() + args.duration if args.duration else None
    until = args.until.encode() if args.until else None
    tail = b""  # (the text can straddle two reads)
    first_wait = time.monotonic() + args.wait
    while end is None or time.monotonic() < end:
        port = find_console_port(args.serial)
        if not port:
            if time.monotonic() > first_wait and out is None and args.duration == 0 and not args.follow:
                print("no emulator console port found", file=sys.stderr)
                return 1
            time.sleep(0.2)
            continue
        try:
            with serial.Serial(port, 115200, timeout=0.2) as s:
                while end is None or time.monotonic() < end:
                    data = s.read(4096)
                    if data:
                        write(data)
                        (out or sys.stdout.buffer).flush()
                        if until:
                            if until in tail + data:
                                return 0
                            tail = (tail + data)[-len(until):]
        except (serial.SerialException, OSError):
            time.sleep(0.2)  # the device went away (reset): wait for it to come back
    return 0


def cmd_coredump(args) -> int:
    cd = espp_tools.load("espp_coredump", "coredump")
    from espp_coredump.client import CoreDumpClient  # type: ignore

    with _open(args) as link:
        client = CoreDumpClient(link)
        size = client.size()
        if not size:
            print("no core dump on the device")
            return 0
        print(client.summary())
        if args.output:
            image = client.read_image()
            with open(args.output, "wb") as f:
                f.write(image)
            print(f"{args.output}: {len(image)} bytes (decode: esp-coredump info_corefile -t raw -c {args.output} "
                  f"build/<app>.elf)")
        if args.erase:
            client.erase()
            print("erased")
    return 0


# esp_app_desc_t::app_elf_sha256 in an app image: after the image header (24
# bytes) and the first segment's (8), at 0x90 in the descriptor
APP_ELF_SHA256_OFFSET = 0xB0
# EmulinkAppDesc (include/devlink.hpp): what an emulator image says about
# itself, right after its esp_app_desc_t: u32 magic "EMLK", u8 version, u8
# flags (bit 0: it serves the OTA service itself)
EMULINK_DESC_OFFSET = 0x120
EMULINK_DESC_MAGIC = b"EMLK"
EMULINK_FLAG_OTA = 0x01


def _cannot_update_itself(image: bytes) -> Optional[str]:
    """Why an image could not take the next update itself (None if it can).
    A device with two emulator slots has no updater app to fall back on: such
    an image would leave it with no way to update over USB (its own OTA
    service refuses it too)."""
    desc = image[EMULINK_DESC_OFFSET:EMULINK_DESC_OFFSET + 8]
    if len(desc) < 8 or desc[:4] != EMULINK_DESC_MAGIC:
        return "it is not an emulator image with the in-app update (one from before it, or another app)"
    if not desc[5] & EMULINK_FLAG_OTA:
        return "that firmware does not take updates itself (built without EMULINK_OTA)"
    return None


def _read_cores(folder: str) -> dict:
    """A build's cores/cores.json (tools/overlay_image.py), with "dir" its folder."""
    manifest = os.path.join(folder, "cores.json")
    m = json.load(open(manifest))
    m["dir"] = folder
    m["path"] = manifest
    return m


def _core_files(binary: str, image: bytes) -> Optional[dict]:
    """The game cores' files the build wrote next to the app (cores/cores.json,
    tab5-emu: their code runs from the SD card), checked to be the same
    build's; None if it has none."""
    folder = os.path.join(os.path.dirname(os.path.abspath(binary)), "cores")
    if not os.path.exists(os.path.join(folder, "cores.json")):
        return None
    m = _read_cores(folder)
    sha = image[APP_ELF_SHA256_OFFSET:APP_ELF_SHA256_OFFSET + 32].hex()
    if sha != m["elf_sha256"]:
        raise ValueError(f"{m['path']} is another build's (ELF {m['elf_sha256'][:8]}, the image's {sha[:8]})")
    return m


# A shared core file (an emulator-SDK core: any firmware with the SDK runs
# it) starts with a 512-byte header that holds the CRCs of everything after
# it, so its size and that header say whether the card's copy is the same
# file (cores.json's header_sha256)
SHARED_HEADER_SIZE = 512


def _same_shared_file(c: Control, path: str, size: int, header_sha256: str) -> bool:
    st = c.stat(path)
    return bool(st) and st["size"] == size and \
        hashlib.sha256(c.read_range(path, 0, SHARED_HEADER_SIZE)).hexdigest() == header_sha256


# A core built without the game it is made from (tab5-emu's tpm.core, without
# the disc) says so where its version is; cores.json marks it a placeholder
_VERSION_OFFSET, _PLACEHOLDER = 84, b"no game"


def _keeps_the_cards(c: Control, path: str, f: dict) -> bool:
    """Whether `f` is a placeholder and the card's file is not: that one, made
    from the player's own disc, stays."""
    if not f.get("placeholder") or not c.stat(path):
        return False
    version = c.read_range(path, 0, SHARED_HEADER_SIZE)[_VERSION_OFFSET:]
    return not version.startswith(_PLACEHOLDER)


def _push_shared_files(c: Control, folder: str, shared_dir: str, files: list, force: bool = False) -> int:
    """Copy shared core files to their folder on the card (cores/, kept across
    firmware updates), each unless the card has the same file; the bytes
    copied"""
    if not files:
        return 0
    c.mkdir(shared_dir)
    pushed = 0
    for f in files:
        local = os.path.join(folder, f["file"])
        path = f"{shared_dir}/{f['file']}"
        if not force and _same_shared_file(c, path, f["size"], f["header_sha256"]):
            continue
        if _keeps_the_cards(c, path, f):
            print(f"{f['file']}: the card's stays (this build's was made without the game)")
            continue
        c.write_file(path, open(local, "rb").read(), _progress(f["file"]))
        pushed += f["size"]
    return pushed


def _push_core_files(c: Control, cores: dict, force: bool = False) -> None:
    """Copy the core files into their folder on the card (cores/<ELF SHA-256
    prefix>: the running firmware keeps its own), skipping files already
    there at their size (the firmware checks each one's CRC when it loads
    it; `force` copies those too, for a damaged one); and the shared ones
    (cores.json's shared_files) into the shared folder, where the card's
    copy differs."""
    card_dir = cores["card_dir"]
    c.mkdir(card_dir)
    there = {} if force else {e["name"]: e["size"] for e in c.ls(card_dir) if not e["dir"]}
    start, pushed = time.monotonic(), 0
    for f in cores["files"]:
        local = os.path.join(cores["dir"], f["file"])
        size = os.path.getsize(local)
        if there.get(f["file"]) == size:
            continue
        c.write_file(f"{card_dir}/{f['file']}", open(local, "rb").read(), _progress(f["file"]))
        pushed += size
    shared = _push_shared_files(c, cores["dir"], cores.get("shared_dir", "cores"), cores.get("shared_files", []),
                                force)
    took = time.monotonic() - start
    print(f"core files: {pushed // 1024} KB copied to {card_dir} in {took:.0f} s"
          if pushed else f"core files: already in {card_dir}")
    if cores.get("shared_files"):
        print(f"shared core files: {shared // 1024} KB copied to {cores.get('shared_dir', 'cores')}"
              if shared else f"shared core files: already in {cores.get('shared_dir', 'cores')}")


def _prune_core_files(c: Control, cores: dict) -> None:
    """Delete the other builds' core folders (only the running firmware's can
    load); the shared core files beside them stay."""
    keep = cores["card_dir"].rsplit("/", 1)[-1]
    parent = cores["card_dir"].rsplit("/", 1)[0]
    for e in c.ls(parent):
        if e["dir"] and e["name"] != keep:
            c.rm(f"{parent}/{e['name']}")
            print(f"core files: removed {parent}/{e['name']} (another build's)")


def cmd_cores(args) -> int:
    """Copy a build's core files to the card for the firmware the device runs
    (after idf.py flash, or an update made without them), then delete the
    other builds' core folders."""
    folder = args.build
    if folder.endswith(".core") and os.path.isfile(folder):
        return _install_shared_core(args, folder)
    if not os.path.exists(os.path.join(folder, "cores.json")):
        folder = os.path.join(folder, "cores")
    if not os.path.exists(os.path.join(folder, "cores.json")):
        raise ValueError(f"no cores.json in {args.build} or {folder} (a tab5-emu build writes build/cores/)")
    cores = _read_cores(folder)
    with _open(args) as link:
        c = Control(link)
        st = c.status()
        running = st.get("elf_sha256") or ""
        if not running or not cores["elf_sha256"].startswith(running):
            raise ValueError(f"{cores['path']} is another build's (ELF {cores['elf_sha256'][:8]}); "
                             f"the device runs ELF {running[:8] or '?'}")
        if st.get("cores") and st["cores"]["dir"] != "/sdcard/" + cores["card_dir"]:
            raise ValueError(f"the device wants its core files in {st['cores']['dir']}, not {cores['card_dir']}")
        _push_core_files(c, cores, force=args.force)
        _prune_core_files(c, cores)
    return 0


def _install_shared_core(args, path: str) -> int:
    """One emulator-SDK core file (<core>.core) into the shared folder: any
    firmware with the SDK it was built for runs it (the firmware says so when
    it does not)"""
    data = open(path, "rb").read()
    if data[:8] != b"EMUCORE\0" or len(data) < SHARED_HEADER_SIZE:
        raise ValueError(f"{path} is not an emulator-SDK core file")
    name = data[32:48].split(b"\0")[0].decode()
    if os.path.basename(path) != name + ".core":
        raise ValueError(f"{path} is the {name} core: name it {name}.core (the firmware loads it by that name)")
    with _open(args) as link:
        c = Control(link)
        st = c.status()
        shared_dir = ((st.get("cores") or {}).get("shared_dir") or "/sdcard/cores").removeprefix("/sdcard/")
        f = {"file": name + ".core", "size": len(data),
             "header_sha256": hashlib.sha256(data[:SHARED_HEADER_SIZE]).hexdigest()}
        n = _push_shared_files(c, os.path.dirname(os.path.abspath(path)), shared_dir, [f], force=args.force)
        print(f"{name}.core: {'copied to ' + shared_dir if n else 'already in ' + shared_dir}")
    return 0


def _wait_for_updater(serial: str) -> Link:
    """The device back as its updater app, after ENTER_UPDATER."""
    time.sleep(2)
    link = Link(serial)
    deadline = time.monotonic() + 30
    while True:
        try:
            link.open(5)
            if "updater" in link.product.lower():
                return link
            link.close()
        except LinkError:
            pass
        if time.monotonic() > deadline:
            raise LinkError("the updater did not show up")
        time.sleep(1)


def _with_screenshots(progress, link, percents):
    """`progress` that also saves the device's screen at those percents, to
    update-<percent>.png. The update has the link, so no other emulink can ask
    for it meanwhile; the requests go between two of its frames."""
    left = sorted(set(percents))

    def cb(done: int, total: int) -> None:
        progress(done, total)
        if not left or not total or 100 * done < left[0] * total:
            return
        out = f"update-{left.pop(0)}.png"
        try:
            frame = Control(link).frame()
            with open(out, "wb") as f:
                f.write(frame_to_png(frame, frame.format == "rgb565be"))
            print(f"\n{out}")
        except (ControlError, LinkError, OSError) as e:  # (the update goes on)
            print(f"\n{out}: {e}", file=sys.stderr)
    return cb


def cmd_ota(args) -> int:
    """Flash a new app over USB. A firmware that updates itself (its discovery
    lists the espp OTA service: two emulator slots) takes the image while it
    runs; one still on a partition table with the updater app reboots into
    that first, which takes it. A build with core files (cores/ next to the app) copies
    those to the card first (or, when the device is in the updater already,
    which has no file service, once the new firmware is up)."""
    espp_tools.load("espp_ota", "ota")
    from espp_ota.client import OtaClient  # type: ignore
    from espp_ota.protocol import PROTOCOL as OTA_PROTOCOL, OtaError  # type: ignore

    image = open(args.binary, "rb").read()
    image_sha = image[APP_ELF_SHA256_OFFSET:APP_ELF_SHA256_OFFSET + 32].hex()
    cores = None if args.no_cores else _core_files(args.binary, image)
    link = _open(args)
    serial = link.serial  # (the updater and the new firmware are this same device)
    in_updater = "updater" in link.product.lower()
    # (an emulator serving the OTA service updates itself; an updater serves it too)
    discovery = None if in_updater else OtaClient(link).discover(timeout_ms=5000)
    in_place = bool(discovery) and any(m.protocol == OTA_PROTOCOL for m in discovery.modules)
    # (the updater app has the OTA and system services only, no card files)
    cores_after = bool(cores) and in_updater
    try:
        if in_place:
            why = _cannot_update_itself(image)
            if why:
                raise ValueError(f"{args.binary}: {why}. This device has no updater app to fall back on, so it "
                                 "could not be updated over USB again (it refuses the image too). Flash it over "
                                 "serial (idf.py flash, or the web console's Full flash) if you mean to.")
        if in_place and Control(link).status().get("state") == "game":
            # (the emulator refuses to write its flash under a game)
            raise ValueError("a game is running: quit it first (emulink quit)")
        if cores and not cores_after:
            _push_core_files(Control(link), cores)
        if in_place:
            print("the emulator takes the update itself (its OTA service)")
        elif not in_updater:
            print("rebooting into the updater ...")
            Control(link).enter_updater()
            link.close()
            link = _wait_for_updater(serial)
        print(f"flashing {args.binary} ({len(image)} bytes) via {link.product} ...")
        progress = _progress("ota")
        if args.screenshot_at:
            if in_place:
                progress = _with_screenshots(progress, link, args.screenshot_at)
            else:  # (an updater draws straight to the panel: it has no picture to send)
                print("--screenshot-at: not through an updater app", file=sys.stderr)
        try:
            OtaClient(link, progress=progress).flash(image, image_size=len(image))
        except OtaError as e:
            # (an updater has written over the emulator it replaces)
            raise LinkError(f"the update failed: {e} (" + ("the firmware running stays" if in_place else
                            "the device stays in its updater: send the update again") + ")") from e
        print("done: the device restarts into the new firmware")
    finally:
        link.close()
    if args.wait:
        # (an emulator that took the image itself restarts a moment after its
        # reply: until then it is the old firmware that answers)
        time.sleep(3 if in_place else 1)
        link = Link(serial)
        last_error, running = None, None
        deadline = time.monotonic() + args.wait
        while time.monotonic() < deadline:
            try:
                link.open(5)
                if "updater" not in link.product.lower():
                    c = Control(link)
                    st = c.status()
                    running = st.get("elf_sha256") or ""
                    if running and image_sha.startswith(running):
                        print(f"up: {st['firmware']} ({st['built']}, elf {running}) on {st['partition']}")
                        if cores and cores["elf_sha256"].startswith(running):
                            if cores_after:
                                _push_core_files(c, cores)
                            _prune_core_files(c, cores)
                        link.close()
                        return 0
                link.close()
            except (LinkError, ControlError) as e:
                last_error = e
                link.close()
            time.sleep(1)
        if running:
            print(f"the device runs elf {running}, not the new firmware ({image_sha[:16]}): "
                  "it may have rolled back (see `emulink status` / `emulink log`)", file=sys.stderr)
        else:
            print(f"the new firmware did not come up ({last_error})", file=sys.stderr)
        return 1
    if cores_after:
        print("core files: not copied (no --wait): run `emulink cores` once the new firmware is up")
    return 0


def _percent(text: str) -> int:
    n = int(text)
    if not 0 <= n <= 100:
        raise argparse.ArgumentTypeError(f"{n} is not a percent (0 to 100)")
    return n


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="emulink", description=__doc__)
    p.add_argument("--serial", help="USB serial number (tab5-emu / esp-box-emu); default: the first one found")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("devices", help="list the emulators on USB").set_defaults(fn=cmd_devices)
    sub.add_parser("status", help="state, running game, memory, firmware").set_defaults(fn=cmd_status)
    sub.add_parser("info", help="chip, firmware, partitions, last reset reason (system service)").set_defaults(fn=cmd_info)
    s = sub.add_parser("roms", help="the game list")
    s.add_argument("--json", action="store_true")
    s.set_defaults(fn=cmd_roms)
    s = sub.add_parser("launch", help="start a game (rom path, or part of a name / path)")
    s.add_argument("match")
    s.add_argument("--no-wait", action="store_true")
    s.add_argument("--timeout", type=float, default=60)
    s.set_defaults(fn=cmd_launch)
    s = sub.add_parser("quit", help="quit the running game")
    s.add_argument("--no-wait", action="store_true")
    s.set_defaults(fn=cmd_quit)
    s = sub.add_parser("press", help="press buttons (a b x y select start up down left right l r l2 r2; a+b = together)")
    s.add_argument("buttons", nargs="+")
    s.add_argument("--hold", type=int, default=100, help="ms each press is held")
    s.add_argument("--gap", type=int, default=100, help="ms after each press")
    s.add_argument("--repeat", type=int, default=1)
    s.set_defaults(fn=cmd_press)
    s = sub.add_parser("hold", help="hold buttons until the next press/hold (hold with none releases)")
    s.add_argument("buttons", nargs="*")
    s.set_defaults(fn=cmd_hold)
    # touch: (x, y) in the screen's logical (landscape) pixels, e.g. 1280x720
    # on the Tab5, 320x240 on the ESP32-S3-BOX; with --frame in the
    # screenshot's pixels (the running game's frame, e.g. 320x200)
    s = sub.add_parser("tap", help="tap the screen at x y (its pixels, landscape)")
    s.add_argument("x", type=int)
    s.add_argument("y", type=int)
    s.add_argument("--hold", type=int, default=100, help="ms the finger stays down")
    s.add_argument("--gap", type=int, default=100, help="ms after each tap")
    s.add_argument("--repeat", type=int, default=1)
    s.add_argument("--fingers", type=int, default=1, help="2 = a two-finger tap (a right click in ScummVM)")
    s.add_argument("--frame", action="store_true", help="x, y in the screenshot's pixels (the game's frame)")
    s.set_defaults(fn=cmd_tap)
    s = sub.add_parser("touch", help="put a finger down at x y until the next touch/tap/drag (touch with none lifts it)")
    s.add_argument("x", type=int, nargs="?")
    s.add_argument("y", type=int, nargs="?")
    s.add_argument("--fingers", type=int, default=1)
    s.add_argument("--frame", action="store_true", help="x, y in the screenshot's pixels (the game's frame)")
    s.set_defaults(fn=cmd_touch)
    s = sub.add_parser("drag", help="slide a finger from x0 y0 to x1 y1")
    for a in ("x0", "y0", "x1", "y1"):
        s.add_argument(a, type=int)
    s.add_argument("--ms", type=int, default=300, help="how long the slide takes")
    s.add_argument("--steps", type=int, default=0, help="moves along the way (0: one per ~16 ms)")
    s.add_argument("--fingers", type=int, default=1)
    s.add_argument("--no-release", action="store_true", help="leave the finger down at the end")
    s.add_argument("--frame", action="store_true", help="x, y in the screenshot's pixels (the game's frame)")
    s.set_defaults(fn=cmd_drag)
    for name, fn in (("save", cmd_save), ("load", cmd_load)):
        s = sub.add_parser(name, help=f"{name} a save state")
        s.add_argument("slot", type=int)
        s.set_defaults(fn=fn)
    s = sub.add_parser("screenshot", help="the running game's frame (or the launcher's screen) as a PNG")
    s.add_argument("-o", "--output")
    s.add_argument("--byteswap", action=argparse.BooleanOptionalAction, default=None,
                   help="RGB565 big-endian (default: the byte order the device reports)")
    s.set_defaults(fn=cmd_screenshot)
    s = sub.add_parser("ls", help="list a directory on the SD card")
    s.add_argument("path", nargs="?", default="")
    s.set_defaults(fn=cmd_ls)
    s = sub.add_parser("push", help="copy a file / directory to the SD card (relative paths are from its root)")
    s.add_argument("local")
    s.add_argument("remote")
    s.set_defaults(fn=cmd_push)
    s = sub.add_parser("pull", help="copy a file from the SD card")
    s.add_argument("remote")
    s.add_argument("local", nargs="?")
    s.set_defaults(fn=cmd_pull)
    s = sub.add_parser("rm", help="delete a file / directory on the SD card")
    s.add_argument("path")
    s.set_defaults(fn=cmd_rm)
    s = sub.add_parser("mkdir")
    s.add_argument("path")
    s.set_defaults(fn=cmd_mkdir)
    s = sub.add_parser("add-rom", help="copy a game to the card and list it in metadata.csv")
    s.add_argument("rom")
    s.add_argument("--dir", required=True, help="directory on the card, e.g. genesis")
    s.add_argument("--name")
    s.add_argument("--boxart", help="a JPEG, copied to boxart/")
    s.set_defaults(fn=cmd_add_rom)
    s = sub.add_parser("remove-rom", help="take a game out of metadata.csv")
    s.add_argument("rom", help="its path on the card, as in metadata.csv")
    s.add_argument("--delete", action="store_true", help="also delete the file")
    s.set_defaults(fn=cmd_remove_rom)
    sub.add_parser("reload", help="re-read metadata.csv").set_defaults(fn=cmd_reload)
    s = sub.add_parser("settings", help="the launcher's settings; name=value changes one (volume=40, muted=1, ...)")
    s.add_argument("change", nargs="*", help="name=value")
    s.set_defaults(fn=cmd_settings)
    s = sub.add_parser("filter", help="show only one console's games in the launcher (a key such as snes, or all)")
    s.add_argument("console", nargs="?", help="console key, or all (default: show the current filter)")
    s.set_defaults(fn=cmd_filter)
    s = sub.add_parser("drive", help="hand the SD card to the PC as a USB drive (on) or take it back (off)")
    s.add_argument("state", choices=("on", "off"))
    s.set_defaults(fn=cmd_drive)
    s = sub.add_parser("reboot")
    s.add_argument("--bootloader", action="store_true", help="into the ROM download mode (for idf.py flash)")
    s.set_defaults(fn=cmd_reboot)
    s = sub.add_parser("log", help="print (or save) the console")
    s.add_argument("-o", "--output")
    s.add_argument("--duration", type=float, default=0, help="seconds (0 = until ^C)")
    s.add_argument("--until", help="stop once this text is seen")
    s.add_argument("--follow", action="store_true", help="keep waiting for the port to (re)appear")
    s.add_argument("--wait", type=float, default=10, help="seconds to wait for the port")
    s.set_defaults(fn=cmd_log)
    s = sub.add_parser("coredump", help="the last crash: summary, image, erase")
    s.add_argument("-o", "--output", help="save the raw core dump")
    s.add_argument("--erase", action="store_true")
    s.set_defaults(fn=cmd_coredump)
    s = sub.add_parser("cores", help="copy a build's game core files (build/cores) to the card, for the firmware "
                                     "running; or one emulator-SDK core file (<core>.core) to the shared folder")
    s.add_argument("build", help="the build folder (or its cores/ folder), or a <core>.core file")
    s.add_argument("--force", action="store_true", help="copy every file, also those already there at their size")
    s.set_defaults(fn=cmd_cores)
    s = sub.add_parser("ota", help="flash a new app (build/<app>.bin) over USB: through the emulator's own OTA "
                                   "service where it has one, else its updater app")
    s.add_argument("binary")
    s.add_argument("--wait", type=float, default=90, help="seconds to wait for it to come up (0 = do not)")
    s.add_argument("--no-cores", action="store_true", help="do not copy the build's core files (cores/) to the card")
    s.add_argument("--screenshot-at", type=_percent, action="append", metavar="PERCENT",
                   help="save the device's update screen at this percent (0 to 100), to update-<percent>.png (may be "
                        "repeated); the firmware being replaced draws it")
    s.set_defaults(fn=cmd_ota)
    return p


def main(argv: Optional[list] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.fn(args)
    except (LinkError, ControlError, ValueError) as e:
        print(f"emulink: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
