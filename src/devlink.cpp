#include "devlink.hpp"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <iterator>
#include <mutex>
#include <thread>

#include <esp_attr.h>
#include <esp_ota_ops.h>
#include <esp_timer.h>
#include <sdkconfig.h>
#if CONFIG_IDF_TARGET_ARCH_XTENSA
#include <esp_cpu_utils.h>
#include <xtensa_context.h>
#endif
#include <esp_debug_helpers.h>
#include <esp_private/cache_err_int.h>
#if CONFIG_IDF_TARGET_ESP32S3
#include <soc/extmem_reg.h>
#endif
#include <esp_private/panic_internal.h>
#include <freertos/FreeRTOS.h>
#include <freertos/idf_additions.h>
#include <freertos/task.h>

#include "box-emu.hpp"

#if DEVLINK_HAS_OTA && CONFIG_SPI_FLASH_ROM_IMPL && CONFIG_ESPTOOLPY_FLASHFREQ_120M
// (an sdkconfig from before the option was turned off keeps it on)
#error "CONFIG_SPI_FLASH_ROM_IMPL: the ROM's flash driver does not know the 120 MHz timing, its writes leave garbage: turn it off (idf.py menuconfig, or delete sdkconfig)"
#endif

void DevLink::send(std::span<const uint8_t> frame) { BoxEmu::get().vendor_write(frame); }

// What this image says about itself (see EmulinkAppDesc): the linker keeps it
// (-u emulink_app_desc, CMakeLists.txt) and puts it right after the app's
// esp_app_desc_t.
extern "C" const __attribute__((section(".rodata_custom_desc"), used)) EmulinkAppDesc emulink_app_desc = {
    .magic = EmulinkAppDesc::kMagic,
    .version = EmulinkAppDesc::kVersion,
    .flags = DEVLINK_HAS_OTA ? EmulinkAppDesc::kFlagOta : uint8_t(0),
    .reserved = 0,
};

namespace {
// the app's update listener / guard, and whether the OTA module is up
std::mutex s_update_mutex;
DevLink::UpdateListener s_update_listener;
DevLink::UpdateGuard s_update_guard;
bool s_updates_in_place = false;

#if DEVLINK_HAS_OTA
// The app slot an update would write, if it can hold this app: at least the
// size of the slot it runs from. On the Tab5's older layout ota_1 is a 1 MB
// updater app, which an emulator image must never overwrite.
const esp_partition_t *update_slot() {
  const esp_partition_t *running = esp_ota_get_running_partition();
  const esp_partition_t *next = esp_ota_get_next_update_partition(nullptr);
  if (!running || !next || next == running || next->size < running->size) return nullptr;
  return next;
}
#endif
} // namespace

bool DevLink::updates_in_place() {
  std::lock_guard<std::mutex> lk(s_update_mutex);
  return s_updates_in_place;
}

void DevLink::set_update_listener(UpdateListener listener) {
  std::lock_guard<std::mutex> lk(s_update_mutex);
  s_update_listener = std::move(listener);
}

void DevLink::report_update(const UpdateStatus &status) {
  UpdateListener listener;
  {
    std::lock_guard<std::mutex> lk(s_update_mutex);
    listener = s_update_listener;
  }
  if (listener) listener(status);
}

void DevLink::set_update_guard(UpdateGuard guard) {
  std::lock_guard<std::mutex> lk(s_update_mutex);
  s_update_guard = std::move(guard);
}

std::string DevLink::update_refused() {
  UpdateGuard guard;
  {
    std::lock_guard<std::mutex> lk(s_update_mutex);
    guard = s_update_guard;
  }
  return guard ? guard() : std::string();
}

#if DEVLINK_HAS_OTA
DevLinkOta::DevLinkOta()
    : service_(ota_, espp::OtaService::Config{
                         .send = [this](std::span<const uint8_t> frame) { on_reply(frame); },
                         // (time for the screen to say so before the restart)
                         .restart_delay = std::chrono::milliseconds(1500),
                         .on_update_finished = [this] { finished_ = true; },
                         .log_level = espp::Logger::Verbosity::INFO,
                     }) {}

// Every reply goes out through here: what it said tells how a request went.
void DevLinkOta::on_reply(std::span<const uint8_t> frame) {
  if (quiet_) return;
  {
    espp::stream_frame::StreamParser parser;
    const auto frames = parser.feed(frame);
    std::lock_guard<std::mutex> lk(reply_mutex_);
    for (const auto &f : frames) {
      using T = espp::OtaService::MessageType;
      if (f.type == static_cast<uint8_t>(T::Ok)) {
        last_ok_ = true;
      } else if (f.type == static_cast<uint8_t>(T::Error)) {
        last_ok_ = false;
        const auto info = espp::detail::ota_stream::parse_error(f);
        last_code_ = info ? info->code : 0;
        last_error_ = info ? info->message : "unknown error";
      }
    }
  }
  DevLink::send(frame);
}

std::string DevLinkOta::refuse_image() const {
  EmulinkAppDesc desc;
  std::memcpy(&desc, head_.data() + EmulinkAppDesc::kImageOffset, sizeof(desc));
  const char *why = nullptr;
  if (desc.magic != EmulinkAppDesc::kMagic) {
    why = "this image is not an emulator with the in-app update (one from before it, or another app)";
  } else if (!(desc.flags & EmulinkAppDesc::kFlagOta)) {
    why = "this firmware does not take updates itself";
  }
  if (!why) return "";
  return fmt::format("refused: {}. This device has no updater app to fall back on: it could not be updated over USB "
                     "again. Flash it over serial (idf.py flash, or the web console's Full flash) if you mean to",
                     why);
}

void DevLinkOta::handle(const espp::stream_frame::Frame &frame) {
  if (frame.module != module_id() || frame.is_reply()) return;
  using T = espp::OtaService::MessageType;
  using Stage = UpdateStatus::Stage;
  const auto type = static_cast<T>(frame.type);
  const bool writes = type == T::Begin || type == T::Data || type == T::Finish || type == T::MarkValid ||
                      type == T::MarkInvalid;
  const bool had_session = ota_.session_active();
  if (writes && restarting_) {
    // the slot a BEGIN would erase is the one that boots now
    on_reply(espp::detail::ota_stream::make_error(static_cast<uint32_t>(std::errc::operation_not_permitted),
                                                  "refused: the device is about to restart into its new firmware",
                                                  module_id()));
    return;
  }
  if (type == T::Begin && frame.payload.size() == 4) {
    // The screen first: Play stops starting games, and the erase holds the
    // LVGL lock (the screen) for seconds.
    DevLink::report_update({.stage = Stage::PREPARING, .total = espp::stream_frame::get_u32(frame.payload)});
  }
  if (writes) {
    if (const auto why = DevLink::update_refused(); !why.empty()) {
      if (type == T::Begin) DevLink::report_update({.stage = Stage::NONE});
      on_reply(espp::detail::ota_stream::make_error(static_cast<uint32_t>(std::errc::operation_not_permitted),
                                                    fmt::format("refused: {}", why), module_id()));
      return;
    }
  }
  if (type == T::Data && had_session && head_.size() < kHeadSize) {
    // The image's first bytes, up to its EmulinkAppDesc (the first DATA holds
    // them): one that cannot update itself does not go in.
    const size_t take = std::min(kHeadSize - head_.size(), frame.payload.size());
    head_.insert(head_.end(), frame.payload.begin(), frame.payload.begin() + take);
    if (head_.size() == kHeadSize) {
      if (const auto why = refuse_image(); !why.empty()) {
        // the session goes, the service's hold on it too (the slot it erased
        // is not the one that boots); the reply is the one below
        quiet_ = true;
        service_.on_rx_overflow();
        quiet_ = false;
        on_reply(espp::detail::ota_stream::make_error(static_cast<uint32_t>(std::errc::operation_not_permitted), why,
                                                      module_id()));
        DevLink::report_update(
            {.stage = Stage::FAILED, .message = "refused: that firmware cannot update itself (flash it over serial)"});
        return;
      }
    }
  }
  if (type == T::Begin) {
    head_.clear();
    // (the GUI's task draws it meanwhile)
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
  } else if (type == T::Finish && had_session) {
    // (the check reads the whole image back, under the lock: a second or so)
    DevLink::report_update(
        {.stage = Stage::VERIFYING, .written = (uint32_t)ota_.bytes_written(), .total = (uint32_t)ota_.image_size()});
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  {
    std::lock_guard<std::mutex> lk(reply_mutex_);
    last_ok_ = false;
    last_code_ = 0;
    last_error_.clear();
  }
  finished_ = false;
  guarded_.handle(frame);
  bool ok;
  uint32_t code;
  std::string error;
  {
    std::lock_guard<std::mutex> lk(reply_mutex_);
    ok = last_ok_;
    code = last_code_;
    error = last_error_;
  }
  const auto written = static_cast<uint32_t>(ota_.bytes_written());
  const auto total = static_cast<uint32_t>(ota_.image_size());
  switch (type) {
  case T::Begin:
    stale_abort_ = false;
    if (ok) {
      DevLink::report_update({.stage = Stage::WRITING, .written = 0, .total = total});
    } else if (code == static_cast<uint32_t>(std::errc::device_or_resource_busy)) {
      // a session an earlier host left behind, which the host aborts before
      // it begins again: that ABORT is no cancelled update
      stale_abort_ = true;
      DevLink::report_update({.stage = Stage::NONE});
    } else {
      DevLink::report_update({.stage = Stage::FAILED, .message = error});
    }
    break;
  case T::Data:
    if (ok) DevLink::report_update({.stage = Stage::WRITING, .written = written, .total = total});
    else if (had_session) DevLink::report_update({.stage = Stage::FAILED, .message = error});
    break;
  case T::Finish:
    if (finished_) {
      restarting_ = true;
      DevLink::report_update({.stage = Stage::RESTARTING, .written = written, .total = total});
    } else if (had_session) {
      DevLink::report_update({.stage = Stage::FAILED, .message = error});
    }
    break;
  case T::Abort:
    // an update its host stopped, from BEGIN on (not the cleanup of a session
    // an earlier host left, before a new BEGIN)
    if (had_session && !stale_abort_) {
      DevLink::report_update({.stage = Stage::FAILED, .message = "the update was cancelled"});
    }
    stale_abort_ = false;
    break;
  default:
    break;
  }
}

void DevLinkOta::on_rx_overflow() {
  if (service_.on_rx_overflow()) {
    DevLink::report_update(
        {.stage = UpdateStatus::Stage::FAILED, .message = "bytes from the PC were lost; the update was stopped"});
  }
}
#endif

DevLink::DevLink(const Config &config) {
  auto &emu = BoxEmu::get();
  worker_ = std::make_unique<espp::DispatcherWorker>(espp::DispatcherWorker::Config{
      .send = &DevLink::send,
      .on_overflow =
          [this]() {
#if DEVLINK_HAS_OTA
            if (ota_) ota_->on_rx_overflow();
#endif
          },
      // ~3.5 KB used at the high-water mark (file transfers, core dump reads);
      // internal RAM, since the core dump service reads the flash. Priority
      // 5 on core 1, as TinyUSB's task: at 0 (the default, the idle tasks'
      // level) and unpinned it ran only when both cores had nothing else to
      // do, so a game that keeps them busy (SNES on the Tab5) left requests
      // unanswered for 15-35 s; unpinned at 5 it took core 0 from Metal Gear
      // Solid's threads (also 5, on core 0). The games' own tasks run on core
      // 0; core 1 has the display and audio tasks, which mostly wait.
      .task_config = {.name = "devlink", .stack_size_bytes = 6144, .priority = 5, .core_id = 1},
  });
  core_dump_service_ = std::make_unique<espp::CoreDumpService>(core_dump_, espp::CoreDumpService::Config{
                                                                               .send = &DevLink::send,
                                                                           });
  system_service_ = std::make_unique<espp::SystemService>(espp::SystemService::Config{
      .send = &DevLink::send,
      .on_reboot_request =
          [](espp::SystemService::RebootKind kind) {
            if (kind == espp::SystemService::RebootKind::Bootloader) {
              BoxEmu::get().usb_prepare_for_rom_download();
            }
            return true;
          },
  });
  monitor_service_ = std::make_unique<espp::MonitorService>(espp::MonitorService::Config{
      .send = &DevLink::send,
  });
  core_dump_guarded_ = std::make_unique<FlashGuarded<espp::CoreDumpService>>(*core_dump_service_);
  worker_->register_module(*core_dump_guarded_);
  worker_->register_module(*system_service_);
  worker_->register_module(*monitor_service_);
#if DEVLINK_HAS_OTA
  if (const esp_partition_t *slot = update_slot()) {
    ota_ = std::make_unique<DevLinkOta>();
    worker_->register_module(*ota_);
    std::lock_guard<std::mutex> lk(s_update_mutex);
    s_updates_in_place = true;
    fmt::print("devlink: updates go to {} ({} KB) through the OTA service\n", slot->label, slot->size / 1024);
  } else {
    const esp_partition_t *next = esp_ota_get_next_update_partition(nullptr);
    fmt::print("devlink: no OTA service: the other app slot ({}) cannot hold this app; updates go through the "
               "updater (ENTER_UPDATER)\n",
               next ? next->label : "none");
  }
#endif
  worker_->serve_discovery(config.device_name, config.firmware);
  emu.set_vendor_rx([this](std::span<const uint8_t> data) {
    // A frame cut off (the host killed while sending it) would take the bytes of the requests after it as
    // its own until its length was made up -- up to 4 KB: nothing answered. The host writes a frame at
    // once, so a pause in the bytes means a new frame: drop whatever was half received. Only when the
    // worker has taken all the bytes before the pause, though: request_reset() drops the queued ones too,
    // and those may be whole frames (the web console keeps several requests in flight) that a busy worker
    // hasn't read yet. (Only this task pushes, so the queue can't grow between the two calls.)
    const int64_t now = esp_timer_get_time();
    if (now - last_rx_us_ > kRxGapUs && worker_->queued_bytes() == 0) {
      worker_->request_reset();
    }
    last_rx_us_ = now;
    worker_->push(data);
  });
}

DevLink::~DevLink() { BoxEmu::get().set_vendor_rx(nullptr); }

void DevLink::mark_app_valid() {
  esp_ota_img_states_t state;
  const esp_partition_t *running = esp_ota_get_running_partition();
  if (running && esp_ota_get_state_partition(running, &state) == ESP_OK && state == ESP_OTA_IMG_PENDING_VERIFY) {
    const esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    // (read back: the entry, written over, decides what boots next)
    if (err == ESP_OK && esp_ota_get_state_partition(running, &state) == ESP_OK && state == ESP_OTA_IMG_VALID) {
      fmt::print("devlink: the updated firmware is up; marked valid\n");
    } else {
      fmt::print("devlink: the updated firmware is up but could NOT be marked valid ({}): the next reset goes back to "
                 "the firmware before it\n",
                 esp_err_to_name(err));
    }
  }
}

// The last panic, kept across the reset in RTC memory: a crash in the middle of
// a flash operation (an OTA erase) cannot write its core dump, and the console
// is the USB CDC port, which dies with the chip. The wrappers run in the panic
// path (possibly with the cache off): IRAM, and only plain byte copies.
namespace {
struct LastPanic {
  uint32_t magic;
  uint32_t addr;
  int32_t core;
  int32_t exception;
  char reason[64];
  char detail[96];
  char task[16];
  uint32_t excvaddr;
  uint32_t backtrace[20]; // Xtensa: the abort()'s caller chain
};
constexpr uint32_t kPanicMagic = 0x50414e43; // "PANC"
RTC_NOINIT_ATTR LastPanic s_last_panic;
DRAM_ATTR volatile bool s_aborting = false;
IRAM_ATTR void copy_str(char *dst, size_t n, const char *src) {
  size_t i = 0;
  if (src) {
    for (; i + 1 < n && src[i]; ++i) dst[i] = src[i];
  }
  dst[i] = 0;
}
} // namespace

extern "C" void __real_esp_panic_handler(panic_info_t *info);
extern "C" IRAM_ATTR void __wrap_esp_panic_handler(panic_info_t *info) {
  // an abort() gets here too (panic_abort() traps): keep its message
  if (s_aborting) {
    __real_esp_panic_handler(info);
    return;
  }
  s_last_panic.magic = kPanicMagic;
  s_last_panic.addr = (uint32_t)info->addr;
  s_last_panic.core = info->core;
  s_last_panic.exception = (int32_t)info->exception;
  copy_str(s_last_panic.reason, sizeof(s_last_panic.reason), info->reason);
  copy_str(s_last_panic.detail, sizeof(s_last_panic.detail), info->description);
  // (not xTaskGetCurrentTaskHandle(): on Xtensa it lets interrupts of level 4 in
  // again, and a watchdog's, which is still pending, came right back here)
  // (a cache error that is nobody's, as the ESP32-S3's access to a page that is
  // not mapped: core -1, which the call below asserts on, and that abort's note
  // took this one's place)
  const int core = info->core >= 0 && info->core < portNUM_PROCESSORS ? info->core : esp_cpu_get_core_id();
  TaskHandle_t t = xTaskGetCurrentTaskHandleForCore(core);
  copy_str(s_last_panic.task, sizeof(s_last_panic.task), t ? pcTaskGetName(t) : "?");
  std::fill(std::begin(s_last_panic.backtrace), std::end(s_last_panic.backtrace), 0);
#if CONFIG_IDF_TARGET_ARCH_XTENSA
  // an exception or interrupt (a cache error) has no address of its own: keep
  // the interrupted code's PC, the faulting address and its caller chain
  if (const auto *f = static_cast<const XtExcFrame *>(info->frame)) {
    if (!s_last_panic.addr) s_last_panic.addr = esp_cpu_process_stack_pc(f->pc);
    s_last_panic.excvaddr = f->excvaddr;
    if (info->reason && info->reason[0] == 'C' && info->reason[1] == 'a' && info->reason[2] == 'c') { // "Cache error"
      // which access the cache refused (another core or a DMA may have made it)
      esp_cache_err_info_t err = {};
      esp_cache_err_get_panic_info(&err);
      copy_str(s_last_panic.detail, sizeof(s_last_panic.detail), err.err_str ? err.err_str : "cache disabled");
      s_last_panic.excvaddr = err.vaddr;
#if CONFIG_IDF_TARGET_ESP32S3
      // the MMU fault's virtual address and source (code bits 19:16: 1 cpu
      // miss, 2 preload, 3 writeback, 6/7 external DMA tx/rx)
      s_last_panic.excvaddr = REG_READ(EXTMEM_CACHE_MMU_FAULT_VADDR_REG);
      s_last_panic.exception = (int32_t)REG_READ(EXTMEM_CACHE_MMU_FAULT_CONTENT_REG);
#endif
    }
    esp_backtrace_frame_t frame{.pc = (uint32_t)f->pc, .sp = (uint32_t)f->a1, .next_pc = (uint32_t)f->a0, .exc_frame = f};
    for (int i = 0; i < 20; ++i) {
      s_last_panic.backtrace[i] = esp_cpu_process_stack_pc(frame.pc);
      if (!frame.next_pc || !esp_backtrace_get_next_frame(&frame)) break;
    }
  }
#endif
  __real_esp_panic_handler(info);
}

extern "C" void __real_panic_abort(const char *details);
IRAM_ATTR void note_task_and_backtrace() {
  TaskHandle_t t = xTaskGetCurrentTaskHandleForCore(esp_cpu_get_core_id());
  copy_str(s_last_panic.task, sizeof(s_last_panic.task), t ? pcTaskGetName(t) : "?");
  std::fill(std::begin(s_last_panic.backtrace), std::end(s_last_panic.backtrace), 0);
#if CONFIG_IDF_TARGET_ARCH_XTENSA
  esp_backtrace_frame_t frame{};
  esp_backtrace_get_start(&frame.pc, &frame.sp, &frame.next_pc);
  for (int i = 0; i < 20; ++i) {
    s_last_panic.backtrace[i] = esp_cpu_process_stack_pc(frame.pc);
    if (!esp_backtrace_get_next_frame(&frame)) break;
  }
#endif
}

extern "C" IRAM_ATTR void __wrap_panic_abort(const char *details) {
  s_aborting = true;
  note_task_and_backtrace();
  s_last_panic.magic = kPanicMagic;
  s_last_panic.addr = 0;
  s_last_panic.excvaddr = 0;
  s_last_panic.core = -1;
  s_last_panic.exception = -1;
  copy_str(s_last_panic.reason, sizeof(s_last_panic.reason), "abort");
  copy_str(s_last_panic.detail, sizeof(s_last_panic.detail), details);
  __real_panic_abort(details);
}

std::string DevLink::last_panic() {
  // (a watchdog's panic has a reset reason of its own)
  const auto reset = esp_reset_reason();
  if ((reset != ESP_RST_PANIC && reset != ESP_RST_INT_WDT && reset != ESP_RST_TASK_WDT) ||
      s_last_panic.magic != kPanicMagic) {
    return "";
  }
  s_last_panic.reason[sizeof(s_last_panic.reason) - 1] = 0;
  s_last_panic.detail[sizeof(s_last_panic.detail) - 1] = 0;
  s_last_panic.task[sizeof(s_last_panic.task) - 1] = 0;
  std::string bt;
  for (auto pc : s_last_panic.backtrace) {
    if (pc) bt += fmt::format(" {:#010x}", pc);
  }
  return fmt::format("{} ({}) at {:#010x} on core {} in task '{}', exception {:#x}{}{}{}", s_last_panic.reason,
                     s_last_panic.detail, s_last_panic.addr, s_last_panic.core, s_last_panic.task,
                     (uint32_t)s_last_panic.exception,
                     s_last_panic.excvaddr ? fmt::format(", address {:#010x}", s_last_panic.excvaddr) : "",
                     bt.empty() ? "" : "; backtrace", bt);
}
