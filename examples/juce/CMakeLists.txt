# A small audio plugin with a Keystamp license check. See README.md.
#   cmake -B build -DCMAKE_BUILD_TYPE=Release -DKEYSTAMP_SERVER=https://licenses.example.com \
#         -DKEYSTAMP_PRODUCT=myplugin -DKEYSTAMP_PUBLIC_KEY=BASE64...
#   cmake --build build --config Release
cmake_minimum_required(VERSION 3.22)
if(POLICY CMP0135)
    cmake_policy(SET CMP0135 NEW)
endif()
project(KeystampJuceExample VERSION 1.0.0 LANGUAGES C CXX)
if(APPLE)
    enable_language(OBJC OBJCXX)
endif()
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_VISIBILITY_PRESET hidden)
set(CMAKE_C_VISIBILITY_PRESET hidden)

set(KEYSTAMP_SERVER "https://licenses.example.com" CACHE STRING "Your Keystamp server")
set(KEYSTAMP_PRODUCT "myplugin" CACHE STRING "Your product's id")
set(KEYSTAMP_PUBLIC_KEY "" CACHE STRING "From: npm run admin -- product pubkey")
set(KEYSTAMP_JUCE_PATH "" CACHE PATH "Your own copy of JUCE 8 or 9 (empty: download it)")
option(KEYSTAMP_EXAMPLE_TESTS "Build the test program that test/run.js uses" OFF)

include(FetchContent)

# ---- JUCE (AGPLv3 or a JUCE licence of your own: https://juce.com/get-juce) ----
if(KEYSTAMP_JUCE_PATH)
    add_subdirectory("${KEYSTAMP_JUCE_PATH}" juce EXCLUDE_FROM_ALL)
else()
    FetchContent_Declare(juce GIT_REPOSITORY https://github.com/juce-framework/JUCE.git GIT_TAG 9.0.7 GIT_SHALLOW TRUE)
    FetchContent_MakeAvailable(juce)
endif()

# ---- libsodium, built into the plugin ----
# A plugin shares its process with the host and other plugins, so it must not depend on a libsodium or
# OpenSSL that happens to be installed. These are the official sources, without CPU-specific parts.
FetchContent_Declare(sodium_source
    URL https://github.com/jedisct1/libsodium/releases/download/1.0.23-RELEASE/libsodium-1.0.23.tar.gz
    URL_HASH SHA256=7a43b97568d3a6b6dbfe1ccef8f13a7a0a04d8ec06499c0353014d5bfe47adf4)
FetchContent_MakeAvailable(sodium_source)
set(SODIUM_DIR "${sodium_source_SOURCE_DIR}/src/libsodium")
set(VERSION 1.0.23)
set(SODIUM_LIBRARY_VERSION_MAJOR 26)
set(SODIUM_LIBRARY_VERSION_MINOR 5)
configure_file("${SODIUM_DIR}/include/sodium/version.h.in" "${SODIUM_DIR}/include/sodium/version.h" @ONLY)
file(GLOB_RECURSE SODIUM_FILES CONFIGURE_DEPENDS "${SODIUM_DIR}/*.c")
add_library(sodium STATIC ${SODIUM_FILES})
target_include_directories(sodium SYSTEM PUBLIC "${SODIUM_DIR}/include" PRIVATE "${SODIUM_DIR}/include/sodium")
target_compile_definitions(sodium PUBLIC SODIUM_STATIC=1 PRIVATE CONFIGURED=1 $<$<C_COMPILER_ID:MSVC>:_CRT_SECURE_NO_WARNINGS>)
target_compile_options(sodium PRIVATE $<IF:$<C_COMPILER_ID:MSVC>,/w,-w>)
set_target_properties(sodium PROPERTIES POSITION_INDEPENDENT_CODE ON)

# ---- the license code, shared by the plugin and the test ----
function(use_plugin_license target)
    target_sources(${target} PRIVATE Source/PluginLicense.cpp)
    target_include_directories(${target} PRIVATE Source)
    target_include_directories(${target} SYSTEM PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../sdk/cpp")
    target_link_libraries(${target} PRIVATE sodium)
endfunction()

juce_add_plugin(KeystampExample
    PRODUCT_NAME "Keystamp Example"
    COMPANY_NAME "Your Company"
    BUNDLE_ID com.yourcompany.keystampexample
    PLUGIN_MANUFACTURER_CODE Yrco
    PLUGIN_CODE Ksex
    FORMATS VST3 AU Standalone
    NEEDS_CURL TRUE     # only matters on Linux, where JUCE has no HTTPS without libcurl
    NEEDS_WEB_BROWSER FALSE)
use_plugin_license(KeystampExample)
target_sources(KeystampExample PRIVATE Source/PluginProcessor.cpp Source/PluginEditor.cpp Source/LicenseSettings.cpp)
target_compile_definitions(KeystampExample
    PUBLIC JUCE_WEB_BROWSER=0 JUCE_VST3_CAN_REPLACE_VST2=0
    PRIVATE "KEYSTAMP_SERVER=\"${KEYSTAMP_SERVER}\"" "KEYSTAMP_PRODUCT=\"${KEYSTAMP_PRODUCT}\"" "KEYSTAMP_PUBLIC_KEY=\"${KEYSTAMP_PUBLIC_KEY}\"")
target_link_libraries(KeystampExample
    PRIVATE juce::juce_audio_utils
    PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
if(NOT KEYSTAMP_PUBLIC_KEY)
    message(WARNING "KEYSTAMP_PUBLIC_KEY is empty, so this plugin will always be locked.")
endif()

if(KEYSTAMP_EXAMPLE_TESTS)
    juce_add_console_app(KeystampExampleTest PRODUCT_NAME "KeystampExampleTest" NEEDS_CURL TRUE NEEDS_WEB_BROWSER FALSE)
    use_plugin_license(KeystampExampleTest)
    target_sources(KeystampExampleTest PRIVATE test/PluginTest.cpp Source/PluginProcessor.cpp Source/PluginEditor.cpp)
    target_compile_definitions(KeystampExampleTest PRIVATE JUCE_WEB_BROWSER=0 JUCE_MODAL_LOOPS_PERMITTED=1 "JucePlugin_Name=\"Keystamp Example\"")
    target_link_libraries(KeystampExampleTest PRIVATE juce::juce_audio_utils
        PUBLIC juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
endif()
