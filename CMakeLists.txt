# emulink: the emulators' USB link, firmware side.
#
# - DevLink (include/devlink.hpp): the espp dispatcher on the USB vendor
#   interface, with the espp system / monitor / coredump services
# - RemoteControl (include/remote_control.hpp): the emulator's test control
#   (module 0x20, "emu.control"), header only: the app's main includes it
#
# The emulator's board component provides box-emu.hpp (class BoxEmu). It is
# box-emu unless the project names another before project():
#   idf_build_set_property(EMULINK_BOARD_COMPONENT tab5-emu)
idf_build_get_property(emulink_board EMULINK_BOARD_COMPONENT)
if(NOT emulink_board)
  set(emulink_board box-emu)
endif()

# The OTA service (module 0) in the emulator itself, for a board whose
# partition table has two emulator slots (tab5-emu), before project():
#   idf_build_set_property(EMULINK_OTA ON)
# Off, an update goes through the updater app in ota_1 (ENTER_UPDATER): the
# box's app cannot write its own flash (it runs its code from PSRAM, with the
# flash at 120 MHz its writes do not land). On, DevLink still serves it only
# where the other slot can hold this app (DevLink::updates_in_place()): a
# device on an older layout keeps its updater.
idf_build_get_property(emulink_ota EMULINK_OTA)
if(emulink_ota)
  set(emulink_has_ota 1)
  set(emulink_ota_requires ota)
else()
  set(emulink_has_ota 0)
  set(emulink_ota_requires)
endif()

idf_component_register(
  INCLUDE_DIRS "include"
  SRCS "src/devlink.cpp"
  PRIV_REQUIRES esp_system esp_timer
  REQUIRES app_update coredump dispatcher monitor system ${emulink_ota_requires} ${emulink_board})
target_compile_definitions(${COMPONENT_LIB} PUBLIC DEVLINK_HAS_OTA=${emulink_has_ota})
# keep the last panic's reason across the reset (DevLink::last_panic())
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler" "-Wl,--wrap=panic_abort")
# the image's EmulinkAppDesc (devlink.hpp): nothing refers to it, so the
# linker is told to keep it (ESP-IDF's custom app description)
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,-u,emulink_app_desc")
