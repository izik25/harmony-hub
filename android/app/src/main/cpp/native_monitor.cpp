// The app's "hear yourself" monitor: mic -> volume -> soft limiter -> headphones, in native code.
//
// In Chrome the monitor went through Web Audio (MediaStreamAudioSourceNode FIFO, the renderer's
// output buffer, the audio service's own buffering), which on a Samsung phone stayed audibly late
// whatever the page did. Here the mic and the headphones are one Oboe full-duplex pair on AAudio,
// both in low-latency mode and exclusive (MMAP) where the phone allows it, and the input preset is
// VoicePerformance: the Android source meant for live monitoring, with no echo canceller, noise
// suppressor or AGC in the path. The voice is not processed live at all, same as on the web: the
// take is recorded clean by the page, and all processing happens after it, in Studio.

#include <jni.h>
#include <android/log.h>
#include <oboe/Oboe.h>
#include <oboe/FullDuplexStream.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <memory>
#include <mutex>
#include <thread>

#define LOG_TAG "NativeMonitor"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace {

// Same ceiling as the web monitor's WaveShaper (live-monitor.ts): a straight line up to half the
// ceiling, then a tanh bend into it. Per sample, no lookahead, so it adds no delay.
constexpr float kCeiling = 0.35f;

inline float softLimit(float x) {
    const float knee = kCeiling / 2.0f;
    const float a = std::fabs(x);
    if (a <= knee) return x;
    const float y = knee + (kCeiling - knee) * std::tanh((a - knee) / (kCeiling - knee));
    return x < 0 ? -y : y;
}

class Monitor : public oboe::FullDuplexStream, public oboe::AudioStreamErrorCallback {
public:
    std::atomic<float> gain{0.28f};

    oboe::DataCallbackResult onBothStreamsReady(const void *inputData, int numInputFrames,
                                                void *outputData, int numOutputFrames) override {
        const auto *in = static_cast<const float *>(inputData);
        auto *out = static_cast<float *>(outputData);
        const int inCh = getInputStream()->getChannelCount();
        const int outCh = getOutputStream()->getChannelCount();
        const float g = gain.load(std::memory_order_relaxed);
        const int frames = std::min(numInputFrames, numOutputFrames);
        for (int i = 0; i < frames; i++) {
            const float y = softLimit(in[i * inCh] * g);
            for (int c = 0; c < outCh; c++) out[i * outCh + c] = y;
        }
        std::fill(out + frames * outCh, out + numOutputFrames * outCh, 0.0f);
        return oboe::DataCallbackResult::Continue;
    }

    // Headphones plugged or pulled, Bluetooth connecting: AAudio closes the streams. Reopen on the
    // new route, off the callback thread as Oboe requires.
    void onErrorAfterClose(oboe::AudioStream *, oboe::Result error) override;
};

std::mutex gLock;
std::shared_ptr<Monitor> gMonitor;
std::shared_ptr<oboe::AudioStream> gInput;
std::shared_ptr<oboe::AudioStream> gOutput;
std::atomic<bool> gWanted{false};

void closeLocked() {
    if (gMonitor) gMonitor->stop();
    if (gInput) gInput->close();
    if (gOutput) gOutput->close();
    gInput.reset();
    gOutput.reset();
}

bool openLocked(float gain) {
    closeLocked();
    if (!gMonitor) gMonitor = std::make_shared<Monitor>();
    gMonitor->gain.store(gain);

    oboe::AudioStreamBuilder out;
    out.setDirection(oboe::Direction::Output)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Stereo)
        ->setUsage(oboe::Usage::Media)
        ->setContentType(oboe::ContentType::Music)
        ->setDataCallback(gMonitor)
        ->setErrorCallback(gMonitor);
    oboe::Result r = out.openStream(gOutput);
    if (r != oboe::Result::OK) {
        LOGW("output open failed: %s", oboe::convertToText(r));
        gOutput.reset();
        return false;
    }

    oboe::AudioStreamBuilder in;
    in.setDirection(oboe::Direction::Input)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Mono)
        ->setSampleRate(gOutput->getSampleRate())
        ->setFormatConversionAllowed(true)
        ->setChannelConversionAllowed(true)
        ->setInputPreset(oboe::InputPreset::VoicePerformance)
        ->setBufferCapacityInFrames(gOutput->getFramesPerBurst() * 2)
        ->setErrorCallback(gMonitor);
    r = in.openStream(gInput);
    if (r != oboe::Result::OK) {
        // Older phones without VoicePerformance: the plain unprocessed source.
        in.setInputPreset(oboe::InputPreset::Unprocessed);
        r = in.openStream(gInput);
    }
    if (r != oboe::Result::OK) {
        LOGW("input open failed: %s", oboe::convertToText(r));
        gInput.reset();
        closeLocked();
        return false;
    }

    // The output's buffer as small as it goes: two bursts, the floor AAudio recommends.
    gOutput->setBufferSizeInFrames(gOutput->getFramesPerBurst() * 2);

    gMonitor->setSharedInputStream(gInput);
    gMonitor->setSharedOutputStream(gOutput);
    r = gMonitor->start();
    if (r != oboe::Result::OK) {
        LOGW("start failed: %s", oboe::convertToText(r));
        closeLocked();
        return false;
    }
    LOGI("running: %d Hz, burst %d, in %s/%s, out %s/%s", gOutput->getSampleRate(),
         gOutput->getFramesPerBurst(),
         gInput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared",
         oboe::convertToText(gInput->getPerformanceMode()),
         gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared",
         oboe::convertToText(gOutput->getPerformanceMode()));
    return true;
}

void Monitor::onErrorAfterClose(oboe::AudioStream *, oboe::Result error) {
    LOGI("stream closed: %s", oboe::convertToText(error));
    if (error != oboe::Result::ErrorDisconnected) return;
    std::thread([] {
        std::lock_guard<std::mutex> lock(gLock);
        if (gWanted.load() && gMonitor) openLocked(gMonitor->gain.load());
    }).detach();
}

double latencyMs(const std::shared_ptr<oboe::AudioStream> &s) {
    if (!s) return -1;
    auto r = s->calculateLatencyMillis();
    return r ? r.value() : -1;
}

}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_studio26_app_NativeMonitorPlugin_nativeStart(JNIEnv *, jclass, jfloat gain) {
    std::lock_guard<std::mutex> lock(gLock);
    gWanted.store(true);
    return openLocked(gain) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_studio26_app_NativeMonitorPlugin_nativeStop(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    gWanted.store(false);
    closeLocked();
}

JNIEXPORT void JNICALL
Java_com_studio26_app_NativeMonitorPlugin_nativeSetGain(JNIEnv *, jclass, jfloat gain) {
    std::lock_guard<std::mutex> lock(gLock);
    if (gMonitor) gMonitor->gain.store(gain);
}

// [input ms, output ms, sample rate, input exclusive (1/0), output exclusive (1/0)]; -1 = unknown.
JNIEXPORT jdoubleArray JNICALL
Java_com_studio26_app_NativeMonitorPlugin_nativeInfo(JNIEnv *env, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    double v[5] = {latencyMs(gInput), latencyMs(gOutput),
                   gOutput ? (double) gOutput->getSampleRate() : -1,
                   gInput ? (gInput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1,
                   gOutput ? (gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1};
    jdoubleArray arr = env->NewDoubleArray(5);
    env->SetDoubleArrayRegion(arr, 0, 5, v);
    return arr;
}

}  // extern "C"
