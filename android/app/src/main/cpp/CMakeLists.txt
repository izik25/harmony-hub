cmake_minimum_required(VERSION 3.22.1)
project(native_monitor CXX)

set(CMAKE_CXX_STANDARD 17)

find_package(oboe REQUIRED CONFIG)

add_library(native-monitor SHARED audio_engine.cpp)
target_link_libraries(native-monitor oboe::oboe android log)
# Optimised even in the debug APK the owner installs: the audio callback runs every 2ms and the
# backing resampler goes through every sample of the song, neither belongs at -O0.
target_compile_options(native-monitor PRIVATE -O2)
