cmake_minimum_required(VERSION 3.22.1)
project(native_monitor CXX)

set(CMAKE_CXX_STANDARD 17)

find_package(oboe REQUIRED CONFIG)

add_library(native-monitor SHARED native_monitor.cpp)
target_link_libraries(native-monitor oboe::oboe android log)
