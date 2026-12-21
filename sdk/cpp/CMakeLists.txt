cmake_minimum_required(VERSION 3.14)
project(keystamp_cpp CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Header-only library: link `keystamp` to get the include path and dependencies.
find_package(CURL REQUIRED)
find_package(OpenSSL 1.1.1 REQUIRED)
find_package(Threads REQUIRED)
add_library(keystamp INTERFACE)
target_include_directories(keystamp INTERFACE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(keystamp INTERFACE CURL::libcurl OpenSSL::Crypto Threads::Threads)

add_executable(keystamp_quickstart quickstart.cpp)
target_link_libraries(keystamp_quickstart keystamp)
add_executable(keystamp_selftest selftest/selftest.cpp)
target_link_libraries(keystamp_selftest keystamp)
