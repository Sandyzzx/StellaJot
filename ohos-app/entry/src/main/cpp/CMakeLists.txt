cmake_minimum_required(VERSION 3.15)
project(stellajot_core LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(RUST_STATIC_LIB "${CMAKE_CURRENT_SOURCE_DIR}/prebuilt/${OHOS_ARCH}/libstellajot_ohos_napi.a")

if(NOT EXISTS "${RUST_STATIC_LIB}")
  message(FATAL_ERROR "Missing prebuilt Rust static library: ${RUST_STATIC_LIB}. Run scripts/build-ohos-core.ps1 first.")
endif()

add_library(stellajot_core SHARED
  napi_bridge.cpp
)

target_link_libraries(stellajot_core PRIVATE
  "${RUST_STATIC_LIB}"
  ace_napi.z
  hilog_ndk.z
  time_service_ndk
  m
  dl
  pthread
)
