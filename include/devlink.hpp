#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "coredump.hpp"
#include "coredump_service.hpp"
#include "dispatcher_worker.hpp"
#include "monitor_service.hpp"
#include "system_service.hpp"

#include <esp_heap_caps.h>
#include <esp_system.h>

#include "box-emu.hpp"

/// Check the heap around every flash-touching request (debugging aid).
#ifndef DEVLINK_HEAP_CHECK
#define DEVLINK_HEAP_CHECK 0
#endif
#if DEVLINK_HAS_OTA
#include "ota.hpp"
#include "ota_service.hpp"
#endif

/// What an emulator image says about itself, at a fixed place in it: ESP-IDF's
/// custom app description (.rodata_custom_desc), right after esp_app_desc_t,
/// so the first DATA of an update holds it. Every firmware with emulink
/// carries one (devlink.cpp). A device with two emulator slots has no updater
/// app to fall back on: an image that cannot update itself (one from before
/// the in-app OTA, or built without EMULINK_OTA) would leave it with no way
/// to update over USB again (its ENTER_UPDATER would boot the other emulator
/// slot, or itself). So the OTA service takes only images with kFlagOta, and
/// emulink ota checks it before it sends one.
struct EmulinkAppDesc {
  static constexpr uint32_t kMagic = 0x4B4C4D45; ///< "EMLK" (little endian)
  /// in the image: its header (24 bytes), the first segment's (8), esp_app_desc_t (256)
  static constexpr uint32_t kImageOffset = 0x120;
  static constexpr uint8_t kVersion = 1;
  static constexpr uint8_t kFlagOta = 0x01; ///< serves the OTA service itself (DEVLINK_HAS_OTA)
  uint32_t magic;
  uint8_t version;
  uint8_t flags;
  uint16_t reserved;
};
static_assert(sizeof(EmulinkAppDesc) == 8);

/// A firmware update's progress, for the app's screen (DevLink::set_update_listener()).
struct UpdateStatus {
  enum class Stage : uint8_t {
    NONE,       ///< no update: the screen for one can go
    PREPARING,  ///< the other app slot is erased for `total` bytes (seconds, under the LVGL lock: the screen holds still)
    WRITING,    ///< `written` of `total` bytes are in
    VERIFYING,  ///< the new image is checked
    RESTARTING, ///< it checked out: the device restarts into it
    FAILED,     ///< the update failed or was cancelled (`message`); the firmware running stays
    TO_UPDATER, ///< ENTER_UPDATER: the device restarts into its updater app (ota_1), which takes the image
  };
  Stage stage{Stage::NONE};
  uint32_t written{0};
  uint32_t total{0};
  std::string message{};

  /// written / total in percent (0 without a total)
  int percent() const { return total ? static_cast<int>(uint64_t(written) * 100 / total) : 0; }
};

/// A module whose requests touch the flash (erase / write / read), run under
/// the launcher's LVGL lock: no drawing starts while the flash is busy. The
/// cache is off then and only interrupt handlers in internal RAM run. The
/// display's "transfer done" interrupt calls into LVGL (flash / PSRAM), so it
/// must not be one of them (CONFIG_SPI_MASTER_ISR_IN_IRAM off, no IRAM flag):
/// it waits until the flash is done. The lock alone does not keep it out: the
/// last strip of a screen update can still be in flight when LVGL lets go.
template <espp::DispatcherModuleConcept Module> class FlashGuarded {
public:
  explicit FlashGuarded(Module &module) : module_(module) {}
  uint8_t module_id() const { return module_.module_id(); }
  espp::DispatcherModuleInfo module_info() const { return module_.module_info(); }
  void handle(const espp::stream_frame::Frame &frame) {
    std::lock_guard<std::recursive_mutex> lk(BoxEmu::lvgl_mutex());
#if DEVLINK_HEAP_CHECK
    if (!heap_caps_check_integrity_all(true)) abort_corrupt("before", frame);
#endif
    module_.handle(frame);
#if DEVLINK_HEAP_CHECK
    if (!heap_caps_check_integrity_all(true)) abort_corrupt("after", frame);
#endif
  }

protected:
#if DEVLINK_HEAP_CHECK
  [[noreturn]] static void abort_corrupt(const char *when, const espp::stream_frame::Frame &frame) {
    static char msg[80];
    const bool internal_ok = heap_caps_check_integrity(MALLOC_CAP_INTERNAL, false);
    const bool psram_ok = heap_caps_check_integrity(MALLOC_CAP_SPIRAM, false);
    snprintf(msg, sizeof(msg), "heap corrupt %s request: internal %s, psram %s (frame @%p)", when,
             internal_ok ? "ok" : "BAD", psram_ok ? "ok" : "BAD", (const void *)&frame);
    esp_system_abort(msg);
  }
#endif
  Module &module_;
};

#if DEVLINK_HAS_OTA
/// The espp OTA service as the emulator serves it (module 0): its requests
/// that write the flash run under the LVGL lock (FlashGuarded) and are
/// refused while the app says no (DevLink::set_update_guard(): a game
/// running), and its progress goes to the app's screen
/// (DevLink::set_update_listener()). It writes the app slot this firmware
/// is not running from and restarts into it.
class DevLinkOta {
public:
  DevLinkOta();
  uint8_t module_id() const { return service_.module_id(); }
  espp::DispatcherModuleInfo module_info() const { return service_.module_info(); }
  void handle(const espp::stream_frame::Frame &frame);
  /// The link dropped received bytes: an image being received is lost.
  void on_rx_overflow();

protected:
  void on_reply(std::span<const uint8_t> frame);
  /// Why the image whose first bytes are head_ must not go in ("" if it may)
  std::string refuse_image() const;

  espp::Ota ota_{espp::Ota::Config{}};
  espp::OtaService service_;
  FlashGuarded<espp::OtaService> guarded_{service_};
  std::mutex reply_mutex_;
  bool last_ok_{false};      ///< the last reply was OK (else ERROR, with last_error_)
  uint32_t last_code_{0};    ///< (errno-like: std::errc)
  std::string last_error_;
  bool finished_{false};     ///< this FINISH went through
  bool restarting_{false};   ///< one did: the restart is on its way, and nothing more is written
  bool quiet_{false};        ///< the service's replies are dropped (its session ended from here)
  bool stale_abort_{false};  ///< a BEGIN met a session an earlier host left: its ABORT is the cleanup
  /// the image's first bytes, up to its EmulinkAppDesc
  static constexpr size_t kHeadSize = EmulinkAppDesc::kImageOffset + sizeof(EmulinkAppDesc);
  std::vector<uint8_t> head_;
};
#endif

/// The framed services on the composite USB device's vendor interface, one
/// espp::DispatcherWorker routing them (shared by esp-box-emu and tab5-emu):
///
/// | module | service                                   | host tool                |
/// |--------|-------------------------------------------|--------------------------|
/// | 0      | OTA (DEVLINK_HAS_OTA, two app slots)      | emulink ota, espp_ota    |
/// | 4      | core dump of the last crash               | espp_coredump, emulink   |
/// | 7      | system info, reboot, ROM download mode    | emulink reboot           |
/// | 8      | heap / task monitor                       | the espp Device Hub      |
/// | 0x20   | test control (registered by the app)      | emulink                  |
///
/// The device answers discovery, so the hosted espp web consoles find them;
/// the hosts update the firmware through module 0 when discovery lists it,
/// else through the updater app (the test control's ENTER_UPDATER).
class DevLink {
public:
  struct Config {
    std::string device_name; ///< advertised through discovery
    std::string firmware;    ///< firmware version, advertised through discovery
  };

  explicit DevLink(const Config &config);
  ~DevLink();

  /// Register an application module (e.g. the test control service).
  template <espp::DispatcherModuleConcept Module> void register_module(Module &module) {
    worker_->register_module(module);
  }

  /// Send one frame to the host (serialized; all or nothing).
  static void send(std::span<const uint8_t> frame);

  /// The running image booted after an update and has not been confirmed
  /// yet: confirm it (call once the app is up, its USB device too: without it
  /// no other update could come in). No-op otherwise.
  static void mark_app_valid();

  /// After a panic reset: what it was ("reason (detail) at PC on core N"),
  /// kept in RTC memory (no core dump needed); "" otherwise.
  static std::string last_panic();

  /// Whether this firmware takes updates itself: DEVLINK_HAS_OTA, and the app
  /// slot it is not running from can hold it (at least the running slot's
  /// size). A device still on a partition table whose ota_1 is the small
  /// updater app does not, so its updater is never overwritten; there the
  /// test control's ENTER_UPDATER restarts into it instead.
  static bool updates_in_place();

  /// What the app's screen shows of an update: called with each change, on
  /// the link's worker task (a link overflow is handled there too), or on
  /// the test control's (ENTER_UPDATER). Keep it short and leave LVGL alone:
  /// store it for the GUI's task (the caller may hold the LVGL lock).
  using UpdateListener = std::function<void(const UpdateStatus &status)>;
  static void set_update_listener(UpdateListener listener);
  /// Report an update's progress to the listener (the OTA service's, and the
  /// test control's ENTER_UPDATER).
  static void report_update(const UpdateStatus &status);

  /// Asked before each OTA request that writes the flash: "" lets it through,
  /// else why not (e.g. "a game is running"), which the host is told. A
  /// flash write stalls everything that runs from flash or PSRAM, the
  /// running game too.
  using UpdateGuard = std::function<std::string()>;
  static void set_update_guard(UpdateGuard guard);
  /// The guard's answer ("" without one).
  static std::string update_refused();

protected:
  /// A pause in the bytes from the host longer than this drops a half-received
  /// frame (a host killed in the middle of one): see the constructor. (A
  /// second: TinyUSB's task can itself stall for a while in the middle of a
  /// frame, e.g. in an SD card write for the USB drive.)
  static constexpr int64_t kRxGapUs = 1000 * 1000;

  std::unique_ptr<espp::DispatcherWorker> worker_;
  int64_t last_rx_us_ = 0; // (TinyUSB's task's: the only one that receives)
  espp::CoreDump core_dump_;
  std::unique_ptr<espp::CoreDumpService> core_dump_service_;
  std::unique_ptr<FlashGuarded<espp::CoreDumpService>> core_dump_guarded_;
  std::unique_ptr<espp::SystemService> system_service_;
  std::unique_ptr<espp::MonitorService> monitor_service_;
#if DEVLINK_HAS_OTA
  std::unique_ptr<DevLinkOta> ota_; ///< (when updates_in_place())
#endif
};
