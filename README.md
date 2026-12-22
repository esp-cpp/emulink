# emulink

The USB link of the esp-cpp emulators,
[esp-box-emu](https://github.com/esp-cpp/esp-box-emu) and
[tab5-emu](https://github.com/esp-cpp/tab5-emu): one copy of everything both
of them use, as a submodule of each (at `components/emulink`).

- **Firmware** (an ESP-IDF component, `emulink`):
  - `DevLink` ([include/devlink.hpp](include/devlink.hpp)): the espp
    dispatcher on the USB vendor interface, with the espp system, monitor and
    coredump services, the OTA service on a board with two emulator slots,
    and the last panic kept across the reset.
  - `RemoteControl` ([include/remote_control.hpp](include/remote_control.hpp)):
    the test control (module `0x20`, `emu.control`): status, the game list,
    launch / quit, buttons, touch, save states, screenshots, the SD card's
    files, its USB drive mode, the launcher's settings, the updater. Header
    only: the app's `main` includes it, with its own `cart.hpp`, `gui.hpp`
    and `settings.hpp`.
- **[tools/emulink](tools/emulink)**: the command line and Python API on the
  host (`python -m emulink --help` from that directory).
- **[web](web)**: the Emulator Console, the WebUSB page the firmware
  advertises (each emulator's GitHub Pages publish it).

## Using it in an emulator

```cmake
# CMakeLists.txt, before project(): the board component, which provides
# box-emu.hpp (class BoxEmu); box-emu when not set
idf_build_set_property(EMULINK_BOARD_COMPONENT tab5-emu)
```

and `emulink` in the project's component list. The board's `BoxEmu` gives the
link its USB vendor interface (`vendor_write`, `set_vendor_rx`,
`usb_prepare_for_rom_download`), the LVGL lock (`lvgl_mutex`), and the
scripted input (`set_remote_buttons`, `set_remote_touch`, `frame_to_screen`).

### Firmware updates

Two ways, and the hosts (`emulink ota`, the web console) pick one by what
the device's discovery lists:

- **The emulator updates itself** (tab5-emu, esp-box-emu): its partition
  table has two emulator slots, and the project turns the OTA service on:

  ```cmake
  idf_build_set_property(EMULINK_OTA ON)   # before project()
  ```

  DevLink serves the espp OTA service (module 0, `espp.ota`), which writes
  the slot the firmware is not running from and restarts into it. It does
  so only where that slot can hold the running app
  (`DevLink::updates_in_place()`): on a device still on a table whose
  `ota_1` is a small updater app, the service stays off, and the updater
  stays. Its flash writes run under the LVGL lock (`FlashGuarded`), and
  are refused while a game runs (`RemoteControl` sets
  `DevLink::set_update_guard()`). On an ESP32-S3 with its flash at 120 MHz,
  keep `CONFIG_SPI_FLASH_ROM_IMPL` off: the ROM's flash driver does not know
  that speed's timing, and its writes report success but leave garbage.
- **Through an updater app** (a device still on its older table): the test
  control's `ENTER_UPDATER` restarts into the updater in `ota_1`, which
  takes the image.

A device with two emulator slots has no updater to fall back on, so it only
takes an image that can update itself in turn. Every emulink firmware says
so in its image: `EmulinkAppDesc` (devlink.hpp), ESP-IDF's custom app
description, at 0x120 (right after `esp_app_desc_t`): `"EMLK"`, a version,
and flags (bit 0: it serves the OTA service). The OTA service checks it in
the first DATA and refuses anything else (an image from before the in-app
OTA, built without `EMULINK_OTA`, or another app): that firmware's
`ENTER_UPDATER` would boot the other emulator slot, or itself, and USB
updates would be over until a serial flash. `emulink ota` checks it before
sending. A serial flash (`idf.py flash`, the web console's Full flash) still
installs anything.

Either way the app can show it on its screen: `DevLink::set_update_listener()`
gets each step (`UpdateStatus`: preparing, `written` of `total` bytes,
checking, restarting, failed with why, or restarting into the updater), on
the link's task. The app stores it and draws it from its GUI task: the link
may hold the LVGL lock, and the screen holds still while the flash is
written. Before restarting into the updater, `ENTER_UPDATER` waits (a few
seconds at most) for the launcher's update screen (`Gui::update_shown()`),
quitting a running game for it.

## emulink

```sh
cd tools/emulink
python -m emulink devices               # the emulators on USB
python -m emulink status
python -m emulink launch "Dark Forces"
python -m emulink press a               # buttons
python -m emulink tap 640 360           # touch (screen pixels)
python -m emulink drag --frame 100 90 200 90 --ms 400   # in screenshot pixels
python -m emulink screenshot -o shot.png
python -m emulink ota build/app.bin     # the firmware (to the emulator, or through its updater)
python -m emulink ota build/app.bin --screenshot-at 50   # and its screen half way, to update-50.png
python -m emulink cores build           # the build's game core files, to the SD card
python -m emulink cores genesis.core    # one emulator-SDK core file, to the shared folder
```

tab5-emu keeps its game cores' code on the SD card, in files that only the
build that made them can load (`build/cores/`, listed in `cores.json`; on the
card `/sdcard/cores/<the first 8 hex digits of the ELF SHA-256>/`).
`emulink ota` copies a build's files before the update and deletes other
builds' folders after it (once the new firmware is up: it waits for the
device to run the image's ELF); `emulink cores` does that for the firmware
already running; on a device that is in the updater already (no file
service there) `emulink ota` copies them once the new firmware is up. STATUS reports where
they go and which files the firmware needs (`cores: {dir, files: {name:
size}}`, null for a firmware without them), and why the last game did not
start (`launch_error`, with `launch_failures` counting them), which `emulink
launch` fails with.

Emulator-SDK core files ([emu-sdk](https://github.com/esp-cpp/emu-sdk):
`<core>.core`, which any firmware with the SDK runs) are shared: on the card
they're in `/sdcard/cores/` itself, beside the builds' folders, and stay
across updates. A build lists them in `cores.json`'s `shared_files`, with
each file's size and the SHA-256 of its 512-byte header (which holds the
CRCs of the rest). `emulink ota`, `emulink cores` and the web console copy a
build's shared file only where the card's differs. They read the card's
header to check, so an update whose cores didn't change copies none of them.
`emulink cores <core>.core` puts one core file there, with or without a
firmware update. STATUS's `cores` adds `shared_dir` and `shared` (the
shared files the firmware ships, `{name: size}`).

`--serial tab5-emu` / `--serial esp-box-emu` picks one when both are plugged in.

## License

MIT
