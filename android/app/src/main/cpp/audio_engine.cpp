// The app's native audio engine: one Oboe full-duplex stream (AAudio, low-latency, exclusive/MMAP
// where the phone allows) that does everything the singer hears and everything that's recorded.
//
//  - Hear yourself: mic -> volume -> soft limiter -> headphones, with no Chrome audio pipeline in
//    between. Nothing processes the voice live; the take is processed after it, in Studio.
//  - The backing: the karaoke track's audio, decoded by the app (NativeMonitorPlugin.java) and
//    played from this same callback. The <video> on the page is muted and only shows the picture.
//  - The take: the mic recorded from this same callback, starting in the very callback the backing
//    starts in.
//
// Because the backing and the mic run on one stream, the take's sync isn't guessed: AAudio's
// timestamps say when each recorded sample was captured at the mic and when each backing sample
// reached the headphones, so the engine knows which moment of the song the singer was hearing for
// every sample of the take. In Chrome that delay was estimated from the page and ran ~220ms short
// on the owner's Samsung (2026-12-23).
//
// A take is built from segments (every pause, scrub and cut on the record page starts a new one).
// Each segment is placed by that same rule, so the whole take keeps one timeline against the song:
// take sample i is what the singer sang while hearing song second heardStart + i / sampleRate.

#include <jni.h>
#include <android/log.h>
#include <oboe/Oboe.h>
#include <oboe/FullDuplexStream.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#define LOG_TAG "AudioEngine"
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

inline int16_t toPcm16(float x) {
    x = std::max(-1.0f, std::min(1.0f, x));
    return static_cast<int16_t>(std::lrintf(x * 32767.0f));
}

// ---- Backing track -------------------------------------------------------------------------

struct Backing {
    std::vector<int16_t> pcm;  // stereo, interleaved
    int rate = 48000;
    int64_t frames() const { return static_cast<int64_t>(pcm.size() / 2); }
};

// ---- Recording FIFO: callback -> writer thread (single producer, single consumer) -------------

class Fifo {
public:
    static constexpr int64_t kSize = 1 << 21;  // ~43s at 48kHz, far more than the writer lags
    bool push(const float *data, int n) {
        const int64_t w = mWrite.load(std::memory_order_relaxed);
        const int64_t r = mRead.load(std::memory_order_acquire);
        if (w - r + n > kSize) return false;
        for (int i = 0; i < n; i++) mBuf[(w + i) & (kSize - 1)] = data[i];
        mWrite.store(w + n, std::memory_order_release);
        return true;
    }
    template <typename F>
    void drain(F &&sink) {
        const int64_t r = mRead.load(std::memory_order_relaxed);
        const int64_t w = mWrite.load(std::memory_order_acquire);
        for (int64_t i = r; i < w; i++) sink(mBuf[i & (kSize - 1)]);
        mRead.store(w, std::memory_order_release);
    }
    void clear() { mRead.store(mWrite.load()); }

private:
    std::vector<float> mBuf = std::vector<float>(kSize);
    std::atomic<int64_t> mWrite{0};
    std::atomic<int64_t> mRead{0};
};

// Where a segment started, captured by the callback that started it.
struct SegmentStart {
    int64_t inputFrame = 0;   // index of the first recorded mic frame (input stream counter)
    int64_t outputFrame = 0;  // index of the first output frame carrying the backing from there
    double backingSeconds = 0;
    int sampleRate = 48000;
    int generation = 0;       // stream generation (bumped on every reopen)
};

class Engine;
Engine *gEngine = nullptr;

class Engine : public oboe::FullDuplexStream, public oboe::AudioStreamErrorCallback {
public:
    // -- Settings read by the callback.
    std::atomic<bool> monitorOn{false};
    std::atomic<float> monitorGain{0.28f};
    std::atomic<float> backingGain{1.0f};
    std::atomic<Backing *> backing{nullptr};

    // -- Commands to the callback.
    std::atomic<bool> cmdStart{false};
    std::atomic<double> cmdFrom{NAN};  // NaN: carry on from where the backing is
    std::atomic<bool> cmdStop{false};

    // -- State the callback reports.
    std::atomic<bool> playing{false};
    std::atomic<bool> recording{false};
    std::atomic<double> positionSeconds{0};
    std::atomic<int> generation{0};
    std::atomic<int64_t> droppedFrames{0};
    SegmentStart segStart;  // written by the callback before `recording` goes true
    std::atomic<bool> segStarted{false};

    Fifo fifo;

    oboe::DataCallbackResult onBothStreamsReady(const void *inputData, int numInputFrames,
                                                void *outputData, int numOutputFrames) override {
        auto *in = static_cast<const float *>(inputData);
        auto *out = static_cast<float *>(outputData);
        auto *input = getInputStream();
        auto *output = getOutputStream();
        const int inCh = input->getChannelCount();
        const int outCh = output->getChannelCount();
        const int rate = output->getSampleRate();
        Backing *b = backing.load(std::memory_order_acquire);

        if (cmdStop.exchange(false)) {
            playing.store(false);
            recording.store(false);
        }
        if (cmdStart.exchange(false)) {
            const double from = cmdFrom.load();
            if (!std::isnan(from) && b) mSrcPos = std::max(0.0, from) * b->rate;
            segStart.inputFrame = input->getFramesRead() - numInputFrames;
            segStart.outputFrame = output->getFramesWritten();
            segStart.backingSeconds = b ? mSrcPos / b->rate : (std::isnan(from) ? 0 : from);
            segStart.sampleRate = rate;
            segStart.generation = generation.load();
            segStarted.store(true, std::memory_order_release);
            playing.store(true);
            recording.store(true);
        }

        // The take: this callback's mic frames, mono.
        if (recording.load(std::memory_order_relaxed) && numInputFrames > 0) {
            float mono[1024];
            int done = 0;
            while (done < numInputFrames) {
                const int n = std::min(1024, numInputFrames - done);
                for (int i = 0; i < n; i++) mono[i] = in[(done + i) * inCh];
                if (!fifo.push(mono, n)) droppedFrames.fetch_add(n);
                done += n;
            }
        }

        // Backing, linearly resampled from its own rate to the stream's.
        const bool play = playing.load(std::memory_order_relaxed) && b;
        const float bg = backingGain.load(std::memory_order_relaxed);
        const double step = b ? static_cast<double>(b->rate) / rate : 1.0;
        const int64_t total = b ? b->frames() : 0;
        const bool mon = monitorOn.load(std::memory_order_relaxed);
        const float mg = monitorGain.load(std::memory_order_relaxed);
        for (int i = 0; i < numOutputFrames; i++) {
            float l = 0, r = 0;
            if (play) {
                const int64_t i0 = static_cast<int64_t>(mSrcPos);
                if (i0 >= 0 && i0 + 1 < total) {
                    const float f = static_cast<float>(mSrcPos - i0);
                    const int16_t *p = &b->pcm[i0 * 2];
                    l = ((1 - f) * p[0] + f * p[2]) * (bg / 32768.0f);
                    r = ((1 - f) * p[1] + f * p[3]) * (bg / 32768.0f);
                }
                mSrcPos += step;
            }
            if (mon && i < numInputFrames) {
                const float v = softLimit(in[i * inCh] * mg);
                l += v;
                r += v;
            }
            if (outCh >= 2) {
                out[i * outCh] = l;
                out[i * outCh + 1] = r;
                for (int c = 2; c < outCh; c++) out[i * outCh + c] = 0;
            } else {
                out[i] = 0.5f * (l + r);
            }
        }
        if (b) positionSeconds.store(mSrcPos / b->rate, std::memory_order_relaxed);
        return oboe::DataCallbackResult::Continue;
    }

    // Headphones plugged or pulled, Bluetooth connecting: AAudio closes the streams. Reopen on the
    // new route, off the callback thread as Oboe requires.
    void onErrorAfterClose(oboe::AudioStream *, oboe::Result error) override;

    double sourcePositionSeconds() const {
        Backing *b = backing.load();
        return b ? mSrcPos / b->rate : 0;
    }
    void setSourcePosition(double seconds) {
        Backing *b = backing.load();
        if (b) mSrcPos = seconds * b->rate;
    }

private:
    double mSrcPos = 0;  // backing position in its own frames; the callback owns it while playing
};

std::mutex gLock;  // streams, backing swaps, take
std::shared_ptr<Engine> gEngineHolder;
std::shared_ptr<oboe::AudioStream> gInput;
std::shared_ptr<oboe::AudioStream> gOutput;
bool gWantMonitor = false;
std::unique_ptr<Backing> gBacking;   // owned here, published to the callback through Engine::backing
std::unique_ptr<Backing> gLoading;   // being decoded
int64_t gLoadingSkip = 0;            // leading frames still to drop (negative first timestamp)
bool gLoadingFirst = true;

// The segment being recorded, filled by the writer thread from the FIFO.
std::mutex gSegLock;
std::vector<int16_t> gSegment;
std::thread gWriter;
std::atomic<bool> gWriterRun{false};

// The take.
std::vector<int16_t> gTake;
int gTakeRate = 0;
double gHeardStart = NAN;   // song second the take's first sample lines up with
double gFirstLatency = NAN;

Engine &engine() {
    if (!gEngineHolder) {
        gEngineHolder = std::make_shared<Engine>();
        gEngine = gEngineHolder.get();
    }
    return *gEngineHolder;
}

void drainFifo() {
    std::lock_guard<std::mutex> lock(gSegLock);
    engine().fifo.drain([](float v) { gSegment.push_back(toPcm16(v)); });
}

void startWriter() {
    if (gWriterRun.exchange(true)) return;
    gWriter = std::thread([] {
        while (gWriterRun.load()) {
            drainFifo();
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
        }
    });
}

void stopWriter() {
    if (!gWriterRun.exchange(false)) return;
    if (gWriter.joinable()) gWriter.join();
}

void closeLocked() {
    Engine &e = engine();
    e.stop();
    if (gInput) gInput->close();
    if (gOutput) gOutput->close();
    gInput.reset();
    gOutput.reset();
}

bool isOpenLocked() { return gInput && gOutput; }

bool openLocked() {
    closeLocked();
    Engine &e = engine();
    auto self = gEngineHolder;

    oboe::AudioStreamBuilder out;
    out.setDirection(oboe::Direction::Output)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Stereo)
        ->setUsage(oboe::Usage::Media)
        ->setContentType(oboe::ContentType::Music)
        ->setDataCallback(self)
        ->setErrorCallback(self);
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
        ->setBufferCapacityInFrames(gOutput->getFramesPerBurst() * 4)
        ->setErrorCallback(self);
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

    e.generation.fetch_add(1);
    e.setSharedInputStream(gInput);
    e.setSharedOutputStream(gOutput);
    r = e.start();
    if (r != oboe::Result::OK) {
        LOGW("start failed: %s", oboe::convertToText(r));
        closeLocked();
        return false;
    }
    startWriter();
    LOGI("running: %d Hz, burst %d, in %s, out %s", gOutput->getSampleRate(),
         gOutput->getFramesPerBurst(),
         gInput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared",
         gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared");
    return true;
}

bool neededLocked() {
    return gWantMonitor || gBacking || engine().recording.load();
}

// Opens the stream if anything needs it, closes it if nothing does.
bool refreshLocked() {
    if (neededLocked()) return isOpenLocked() || openLocked();
    if (isOpenLocked()) closeLocked();
    stopWriter();
    return true;
}

void Engine::onErrorAfterClose(oboe::AudioStream *, oboe::Result error) {
    LOGI("stream closed: %s", oboe::convertToText(error));
    if (error != oboe::Result::ErrorDisconnected) return;
    std::thread([] {
        std::lock_guard<std::mutex> lock(gLock);
        if (neededLocked()) openLocked();
    }).detach();
}

double streamLatencyMs(const std::shared_ptr<oboe::AudioStream> &s) {
    if (!s) return -1;
    auto r = s->calculateLatencyMillis();
    return r ? r.value() : -1;
}

/**
 * Seconds from the moment the segment's first mic sample was captured to the moment its first
 * backing sample reached the headphones: how far ahead of the singer the recording started.
 * From the streams' timestamps (capture time at the mic, presentation time at the output), which
 * are linear in frames, so they can be read any time after the segment started.
 */
double segmentLatencyLocked(const SegmentStart &s) {
    Engine &e = engine();
    if (gInput && gOutput && s.generation == e.generation.load()) {
        auto ti = gInput->getTimestamp(CLOCK_MONOTONIC);
        auto to = gOutput->getTimestamp(CLOCK_MONOTONIC);
        if (ti && to) {
            const double inRate = gInput->getSampleRate();
            const double outRate = gOutput->getSampleRate();
            const double tIn = ti.value().timestamp / 1e9 +
                               static_cast<double>(s.inputFrame - ti.value().position) / inRate;
            const double tOut = to.value().timestamp / 1e9 +
                                static_cast<double>(s.outputFrame - to.value().position) / outRate;
            const double l = tOut - tIn;
            if (l > -0.05 && l < 1.5) return l;
            LOGW("timestamp latency out of range: %.4f", l);
        }
    }
    // Fallback: the streams' own latency estimates, then their buffer sizes.
    const double a = streamLatencyMs(gInput), b = streamLatencyMs(gOutput);
    if (a >= 0 && b >= 0) return (a + b) / 1000.0;
    if (gInput && gOutput) {
        return (gInput->getBufferSizeInFrames() + gOutput->getBufferSizeInFrames()) /
               static_cast<double>(gOutput->getSampleRate());
    }
    return 0;
}

std::vector<int16_t> resampleLinear(const std::vector<int16_t> &src, int from, int to) {
    if (from == to || src.empty()) return src;
    const size_t n = static_cast<size_t>(std::llround(src.size() * static_cast<double>(to) / from));
    std::vector<int16_t> out(n);
    for (size_t i = 0; i < n; i++) {
        const double p = i * static_cast<double>(from) / to;
        const size_t i0 = std::min(static_cast<size_t>(p), src.size() - 1);
        const size_t i1 = std::min(i0 + 1, src.size() - 1);
        const double f = p - i0;
        out[i] = static_cast<int16_t>(std::lrint((1 - f) * src[i0] + f * src[i1]));
    }
    return out;
}

// Ends the running segment (if any) and adds it to the take on the take's timeline. Returns the
// segment's latency, or NaN when nothing was recording.
double stopSegmentLocked(double *segmentSeconds) {
    Engine &e = engine();
    if (!e.recording.load()) return NAN;
    e.cmdStop.store(true);
    for (int i = 0; i < 60 && e.recording.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    // A dead stream never runs the callback again: stop by hand.
    e.recording.store(false);
    e.playing.store(false);
    e.cmdStop.store(false);

    std::vector<int16_t> seg;
    {
        drainFifo();
        std::lock_guard<std::mutex> lock(gSegLock);
        seg.swap(gSegment);
    }
    if (!e.segStarted.exchange(false)) return NAN;
    const SegmentStart s = e.segStart;
    const double latency = segmentLatencyLocked(s);
    if (segmentSeconds) *segmentSeconds = seg.size() / static_cast<double>(s.sampleRate);

    if (gTake.empty() || std::isnan(gHeardStart)) {
        gTake.swap(seg);
        gTakeRate = s.sampleRate;
        gHeardStart = s.backingSeconds - latency;
        gFirstLatency = latency;
    } else {
        if (s.sampleRate != gTakeRate) seg = resampleLinear(seg, s.sampleRate, gTakeRate);
        // Where this segment's first sample belongs on the take's timeline, against where the take
        // ends now: a gap is filled with silence, an overlap is dropped from the segment's start.
        const double heard = s.backingSeconds - latency;
        int64_t delta = std::llround((heard - gHeardStart) * gTakeRate) -
                        static_cast<int64_t>(gTake.size());
        if (std::llabs(delta) > 2 * gTakeRate) {
            LOGW("segment offset %lld frames looks wrong; appending as is", (long long) delta);
            delta = 0;
        }
        if (delta > 0) gTake.insert(gTake.end(), static_cast<size_t>(delta), 0);
        const size_t skip = delta < 0 ? std::min(seg.size(), static_cast<size_t>(-delta)) : 0;
        gTake.insert(gTake.end(), seg.begin() + skip, seg.end());
    }
    LOGI("segment: %.3fs, latency %.4fs, from %.3fs, take now %.3fs", segmentSeconds ? *segmentSeconds : 0,
         latency, s.backingSeconds, gTake.size() / static_cast<double>(gTakeRate ? gTakeRate : 1));
    return latency;
}

void discardTakeLocked() {
    gTake.clear();
    gTake.shrink_to_fit();
    gHeardStart = NAN;
    gFirstLatency = NAN;
}

void putLe16(FILE *f, uint16_t v) { fwrite(&v, 2, 1, f); }
void putLe32(FILE *f, uint32_t v) { fwrite(&v, 4, 1, f); }

bool writeWav(const std::string &path, const std::vector<int16_t> &pcm, int rate) {
    FILE *f = fopen(path.c_str(), "wb");
    if (!f) return false;
    const uint32_t data = static_cast<uint32_t>(pcm.size() * 2);
    fwrite("RIFF", 1, 4, f);
    putLe32(f, 36 + data);
    fwrite("WAVEfmt ", 1, 8, f);
    putLe32(f, 16);
    putLe16(f, 1);  // PCM
    putLe16(f, 1);  // mono
    putLe32(f, rate);
    putLe32(f, rate * 2);
    putLe16(f, 2);
    putLe16(f, 16);
    fwrite("data", 1, 4, f);
    putLe32(f, data);
    const bool ok = fwrite(pcm.data(), 2, pcm.size(), f) == pcm.size();
    fclose(f);
    return ok;
}

}  // namespace

#define JNI_FN(name) Java_com_studio26_app_NativeMonitorPlugin_##name

extern "C" {

// ---- Hear yourself ----------------------------------------------------------------------------

JNIEXPORT jboolean JNICALL JNI_FN(nativeMonitor)(JNIEnv *, jclass, jboolean on, jfloat gain) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    e.monitorGain.store(gain);
    gWantMonitor = on;
    e.monitorOn.store(on);
    return refreshLocked() ? JNI_TRUE : JNI_FALSE;
}

// [input ms, output ms, sample rate, input exclusive (1/0), output exclusive (1/0)]; -1 = unknown.
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativeInfo)(JNIEnv *env, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    double v[5] = {streamLatencyMs(gInput), streamLatencyMs(gOutput),
                   gOutput ? (double) gOutput->getSampleRate() : -1,
                   gInput ? (gInput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1,
                   gOutput ? (gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1};
    jdoubleArray arr = env->NewDoubleArray(5);
    env->SetDoubleArrayRegion(arr, 0, 5, v);
    return arr;
}

// ---- Backing ------------------------------------------------------------------------------------

JNIEXPORT void JNICALL JNI_FN(nativeBackingBegin)(JNIEnv *, jclass, jint rate) {
    std::lock_guard<std::mutex> lock(gLock);
    gLoading = std::make_unique<Backing>();
    gLoading->rate = rate;
    gLoading->pcm.reserve(static_cast<size_t>(rate) * 2 * 240);
    gLoadingSkip = 0;
    gLoadingFirst = true;
}

// One decoder output buffer. `encoding`: 2 = 16-bit PCM, 4 = float (AudioFormat constants).
JNIEXPORT void JNICALL JNI_FN(nativeBackingAppend)(JNIEnv *env, jclass, jobject buffer, jint offset,
                                                   jint size, jint channels, jint encoding,
                                                   jlong ptsUs) {
    auto *base = static_cast<uint8_t *>(env->GetDirectBufferAddress(buffer));
    if (!base || channels <= 0) return;
    std::lock_guard<std::mutex> lock(gLock);
    if (!gLoading) return;
    Backing &b = *gLoading;
    const bool isFloat = encoding == 4;
    const int bytesPerSample = isFloat ? 4 : 2;
    const int64_t frames = size / (bytesPerSample * channels);
    if (gLoadingFirst) {
        // The first decoded sample belongs at its own timestamp, the way the <video> plays it: a
        // track that starts late is padded, encoder priming before 0 is dropped.
        gLoadingFirst = false;
        const int64_t at = ptsUs * b.rate / 1000000;
        if (at > 0) b.pcm.insert(b.pcm.end(), static_cast<size_t>(at) * 2, 0);
        else gLoadingSkip = -at;
    }
    const uint8_t *p = base + offset;
    for (int64_t i = 0; i < frames; i++) {
        if (gLoadingSkip > 0) {
            gLoadingSkip--;
            continue;
        }
        float l, r;
        if (isFloat) {
            const float *s = reinterpret_cast<const float *>(p) + i * channels;
            l = s[0];
            r = channels > 1 ? s[1] : s[0];
            b.pcm.push_back(toPcm16(l));
            b.pcm.push_back(toPcm16(r));
        } else {
            const int16_t *s = reinterpret_cast<const int16_t *>(p) + i * channels;
            b.pcm.push_back(s[0]);
            b.pcm.push_back(channels > 1 ? s[1] : s[0]);
        }
    }
}

// Swaps the decoded track in (never while a take is recording) and opens the stream so a take can
// start the moment it's asked to. Returns its length in seconds, or -1.
JNIEXPORT jdouble JNICALL JNI_FN(nativeBackingCommit)(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    if (!gLoading || gLoading->pcm.empty() || e.recording.load()) {
        gLoading.reset();
        return -1;
    }
    e.playing.store(false);
    e.backing.store(nullptr);
    std::this_thread::sleep_for(std::chrono::milliseconds(30));  // any callback using the old one ends
    gBacking = std::move(gLoading);
    e.backing.store(gBacking.get());
    e.setSourcePosition(0);
    const double seconds = gBacking->frames() / static_cast<double>(gBacking->rate);
    refreshLocked();
    return seconds;
}

JNIEXPORT void JNICALL JNI_FN(nativeBackingUnload)(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    gLoading.reset();
    if (e.recording.load()) stopSegmentLocked(nullptr);
    e.playing.store(false);
    e.backing.store(nullptr);
    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    gBacking.reset();
    discardTakeLocked();
    refreshLocked();
}

JNIEXPORT void JNICALL JNI_FN(nativeSetBackingGain)(JNIEnv *, jclass, jfloat gain) {
    engine().backingGain.store(gain);
}

// [song position in seconds, playing (1/0)]
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativePosition)(JNIEnv *env, jclass) {
    Engine &e = engine();
    double v[2] = {e.positionSeconds.load(), e.playing.load() ? 1.0 : 0.0};
    jdoubleArray arr = env->NewDoubleArray(2);
    env->SetDoubleArrayRegion(arr, 0, 2, v);
    return arr;
}

// ---- Take ---------------------------------------------------------------------------------------

// Starts the backing (from `fromSeconds`, or where it is when NaN) and a new segment of the take,
// in the same callback.
JNIEXPORT jboolean JNICALL JNI_FN(nativeRecordStart)(JNIEnv *, jclass, jdouble fromSeconds,
                                                     jfloat gain) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    if (e.recording.load()) stopSegmentLocked(nullptr);
    e.backingGain.store(gain);
    if (!isOpenLocked() && !openLocked()) return JNI_FALSE;
    startWriter();
    e.fifo.clear();
    {
        std::lock_guard<std::mutex> seg(gSegLock);
        gSegment.clear();
        gSegment.reserve(static_cast<size_t>(gOutput->getSampleRate()) * 60);
    }
    e.segStarted.store(false);
    e.cmdFrom.store(fromSeconds);
    e.cmdStart.store(true);
    // Running from the callback's first pass: wait for it so a stop right after can't miss it.
    for (int i = 0; i < 100 && e.cmdStart.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    return e.cmdStart.load() ? JNI_FALSE : JNI_TRUE;
}

// [segment seconds, segment latency seconds]; NaN when nothing was recording.
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativeRecordStop)(JNIEnv *env, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    double seconds = 0;
    const double latency = stopSegmentLocked(&seconds);
    double v[2] = {seconds, latency};
    jdoubleArray arr = env->NewDoubleArray(2);
    env->SetDoubleArrayRegion(arr, 0, 2, v);
    return arr;
}

// A cut on the record page: the take keeps only its first `seconds`.
JNIEXPORT void JNICALL JNI_FN(nativeTakeTrim)(JNIEnv *, jclass, jdouble seconds) {
    std::lock_guard<std::mutex> lock(gLock);
    if (!gTakeRate) return;
    const size_t keep = static_cast<size_t>(std::max(0.0, seconds) * gTakeRate);
    if (keep < gTake.size()) gTake.resize(keep);
}

JNIEXPORT void JNICALL JNI_FN(nativeTakeDiscard)(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    if (engine().recording.load()) stopSegmentLocked(nullptr);
    discardTakeLocked();
}

// Ends any running segment and writes the take as a 16-bit mono WAV. Returns
// [seconds, heard start (song second of sample 0), first segment's latency, sample rate, dropped
// frames], or null when there's no take.
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativeTakeWrite)(JNIEnv *env, jclass, jstring jpath) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    if (e.recording.load()) stopSegmentLocked(nullptr);
    if (gTake.empty() || !gTakeRate) return nullptr;
    const char *cpath = env->GetStringUTFChars(jpath, nullptr);
    const std::string path(cpath);
    env->ReleaseStringUTFChars(jpath, cpath);
    if (!writeWav(path, gTake, gTakeRate)) return nullptr;
    double v[5] = {gTake.size() / static_cast<double>(gTakeRate), gHeardStart, gFirstLatency,
                   static_cast<double>(gTakeRate), static_cast<double>(e.droppedFrames.load())};
    jdoubleArray arr = env->NewDoubleArray(5);
    env->SetDoubleArrayRegion(arr, 0, 5, v);
    return arr;
}

}  // extern "C"
