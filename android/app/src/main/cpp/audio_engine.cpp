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

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <numeric>
#include <string>
#include <thread>
#include <time.h>
#include <vector>

#define LOG_TAG "AudioEngine"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace {

// The monitor's ceiling: a straight line up to half of it, then a tanh bend into it. Per sample,
// no lookahead, so it adds no delay. A touch above the web monitor's (live-monitor.ts): the voice
// here is levelled first (the leveller in Engine::onAudioReady), so the ceiling only rounds peaks.
// The levelled peaks sit about where the web monitor's fixed 0.28 put a full-voiced raw mic, which
// the owner found right; louder (0.4, 0.55) was too loud in the ears.
constexpr float kCeiling = 0.4f;
// Where the levelled voice's peaks sit in the headphones, and how far the leveller may lift a
// quiet mic. Below the gate (room noise, breathing) the level holds instead of climbing.
constexpr float kVoicePeak = 0.22f;
constexpr float kMaxLift = 6.0f;
constexpr float kMinLift = 0.5f;
constexpr float kGate = 0.015f;  // about -36 dBFS: above room noise and headphone bleed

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

// The headphone mix (song + voice) is held under this. A mastered karaoke track already peaks
// near full scale, so the voice on top of it went past 1.0 and the phone clipped it hard: the
// crackle the owner heard while singing (2026-12-24). A limiter with no lookahead: its gain drops
// on the very sample that would go over and comes back over ~80ms, so it adds no delay.
constexpr float kMixCeiling = 0.89f;  // -1 dBFS
constexpr float kMixReleaseSeconds = 0.08f;

// ---- Backing track -------------------------------------------------------------------------

struct Backing {
    std::vector<int16_t> pcm;  // stereo, interleaved
    int rate = 48000;
    int sourceRate = 48000;    // the file's own rate, before resampleStereo
    int64_t frames() const { return static_cast<int64_t>(pcm.size() / 2); }
};

double besselI0(double x) {
    double sum = 1, term = 1;
    for (int k = 1; k < 40; k++) {
        term *= (x / (2 * k)) * (x / (2 * k));
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

// The song at the stream's rate, once, while it loads. Most karaoke files are 44.1kHz and the
// stream runs at 48kHz; the callback used to bridge that with a straight line between samples,
// which folds the music's highs back down as a gritty haze over cymbals and sibilants. This is a
// proper windowed-sinc (Kaiser) filter, run before the song plays, so it costs the ears nothing.
std::vector<int16_t> resampleStereo(const std::vector<int16_t> &src, int from, int to) {
    const int64_t inFrames = static_cast<int64_t>(src.size() / 2);
    if (from == to || inFrames == 0) return src;
    const int64_t g = std::gcd(from, to);
    const int64_t up = to / g, down = from / g;  // output frame j sits at source frame j*down/up
    const int phases = static_cast<int>(std::min<int64_t>(up, 4096));
    constexpr int kHalf = 24;
    constexpr int kTaps = 2 * kHalf;
    constexpr double kBeta = 7.0;  // ~70 dB stopband
    // Cut-off in cycles per source sample: below the lower of the two Nyquists, with room for the
    // filter's transition band.
    const double fc = 0.5 * std::min(1.0, static_cast<double>(to) / from) * 0.92;
    const double i0Beta = besselI0(kBeta);
    std::vector<float> table(static_cast<size_t>(phases) * kTaps);
    for (int p = 0; p < phases; p++) {
        const double frac = static_cast<double>(p) / phases;
        double sum = 0;
        for (int k = 0; k < kTaps; k++) {
            const double t = (k - kHalf + 1) - frac;  // distance from the output point, in samples
            const double x = 2 * fc * t;
            const double sinc = std::fabs(x) < 1e-9 ? 1.0 : std::sin(M_PI * x) / (M_PI * x);
            const double w = t / kHalf;
            const double win = std::fabs(w) >= 1 ? 0 : besselI0(kBeta * std::sqrt(1 - w * w)) / i0Beta;
            table[p * kTaps + k] = static_cast<float>(2 * fc * sinc * win);
            sum += table[p * kTaps + k];
        }
        for (int k = 0; k < kTaps; k++) table[p * kTaps + k] /= static_cast<float>(sum);  // DC gain 1
    }
    const int64_t outFrames = inFrames * up / down;
    std::vector<int16_t> out(static_cast<size_t>(outFrames) * 2);
    const int16_t *s = src.data();
    for (int64_t j = 0; j < outFrames; j++) {
        int64_t i0 = (j * down) / up;
        int64_t phase = (j * down) % up;
        if (phases != up) {
            phase = (phase * phases + up / 2) / up;
            if (phase == phases) { phase = 0; i0++; }
        }
        const float *h = &table[phase * kTaps];
        const int64_t first = i0 - kHalf + 1;
        float l = 0, r = 0;
        if (first >= 0 && first + kTaps <= inFrames) {
            const int16_t *x = s + first * 2;
            for (int k = 0; k < kTaps; k++) {
                l += h[k] * x[2 * k];
                r += h[k] * x[2 * k + 1];
            }
        } else {
            for (int k = 0; k < kTaps; k++) {
                const int64_t i = first + k;
                if (i < 0 || i >= inFrames) continue;
                l += h[k] * s[2 * i];
                r += h[k] * s[2 * i + 1];
            }
        }
        // A loud master can come out a hair over full scale between its original samples:
        // rounded into the top 5% instead of cut flat.
        auto fit = [](float v) {
            float a = std::fabs(v) / 32768.0f;
            if (a > 0.95f) a = 0.95f + 0.05f * std::tanh((a - 0.95f) / 0.05f);
            return static_cast<int16_t>(std::lrintf(std::copysign(a, v) * 32767.0f));
        };
        out[j * 2] = fit(l);
        out[j * 2 + 1] = fit(r);
    }
    return out;
}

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
    double callbackSeconds = 0;  // CLOCK_MONOTONIC time of the callback that started it
};

class Engine;
Engine *gEngine = nullptr;

// The mic frames waiting to go to the headphones: a small jitter buffer between the mic, which
// delivers in its own bursts, and the output callback, which asks in other-sized ones. It is read
// at a rate a hair off 1.0 (Engine::onAudioReady steers it), so the queue settles at the smallest
// level that never runs dry, without dropping or padding audio: both of those chop the voice.
class MonitorQueue {
public:
    static constexpr int kSize = 1 << 14;
    static constexpr int kFade = 96;  // 2ms: a skip crossfades over this instead of jumping
    void push(const float *v, int n) {
        for (int i = 0; i < n; i++) mBuf[(mWrite + i) & (kSize - 1)] = v[i];
        mWrite += n;
        if (available() > kSize - 4) {
            mPos = static_cast<double>(mWrite - kSize / 2);
            mFadeLeft = 0;
        }
    }
    double available() const { return static_cast<double>(mWrite) - mPos; }
    // The next sample at `step` frames per sample, interpolated. False when the queue is dry.
    bool read(double step, float &out) {
        const int64_t i0 = static_cast<int64_t>(mPos);
        if (i0 + 2 >= mWrite) return false;
        float v = at(mPos);
        if (mFadeLeft > 0) {
            if (mWrite - static_cast<int64_t>(mFadeFrom) > kSize - 8) {
                mFadeLeft = 0;  // the old stretch is about to be overwritten
            } else {
                const float old = static_cast<float>(mFadeLeft) / kFade;
                v += (at(mFadeFrom) - v) * old;
                mFadeFrom += step;
                mFadeLeft--;
            }
        }
        out = v;
        mPos += step;
        return true;
    }
    // Skips ahead so only `keep` frames are left (a backlog after start-up or a stall). The voice
    // crossfades from where it was to where it jumps to: a straight jump is a click.
    bool keepOnly(double keep) {
        const double to = static_cast<double>(mWrite) - keep;
        if (to <= mPos) return false;
        if (mFadeLeft == 0) mFadeFrom = mPos;
        mFadeLeft = kFade;
        mPos = to;
        return true;
    }
    void clear() {
        mPos = static_cast<double>(mWrite);
        mFadeLeft = 0;
    }

private:
    // Between samples by a 4-point (Catmull-Rom) curve. The queue is read a hair off 1.0, so the
    // point between samples keeps sliding; a straight line between two samples dulls the highs
    // by a different amount at every point and that wobble is heard as grit on the voice. The
    // curve needs one sample more ahead, 0.02ms.
    float at(double p) const {
        const int64_t i = static_cast<int64_t>(p);
        const float t = static_cast<float>(p - static_cast<double>(i));
        const float xm1 = mBuf[(i - 1) & (kSize - 1)], x0 = mBuf[i & (kSize - 1)];
        const float x1 = mBuf[(i + 1) & (kSize - 1)], x2 = mBuf[(i + 2) & (kSize - 1)];
        const float c1 = 0.5f * (x1 - xm1);
        const float c2 = xm1 - 2.5f * x0 + 2.0f * x1 - 0.5f * x2;
        const float c3 = 0.5f * (x2 - xm1) + 1.5f * (x0 - x1);
        return ((c3 * t + c2) * t + c1) * t + x0;
    }

    float mBuf[kSize] = {};
    int64_t mWrite = 0;
    double mPos = 0;
    double mFadeFrom = 0;
    int mFadeLeft = 0;
};

class Engine : public oboe::AudioStreamDataCallback, public oboe::AudioStreamErrorCallback {
public:
    // -- Streams, set while the callback isn't running.
    oboe::AudioStream *input = nullptr;
    oboe::AudioStream *output = nullptr;

    // -- Settings read by the callback.
    std::atomic<bool> monitorOn{false};
    std::atomic<float> monitorGain{1.0f};  // the page's multiplier on the levelled voice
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
    std::atomic<int64_t> monitorDropped{0};
    std::atomic<int64_t> monitorStarved{0};
    std::atomic<int> outputBursts{1};
    // What the mic gives (before any gain), for the diagnostics: the loudest sample since the
    // stream opened, the last half second's RMS, and the leveller's lift right now.
    std::atomic<float> micPeak{0};
    std::atomic<float> micRms{0};
    std::atomic<float> monitorLift{1};
    std::atomic<int> monitorCushion{0};
    std::atomic<int> outputVariant{0};  // which openOutputLocked variant got the fast path; -1 none
    std::atomic<int64_t> monitorSkips{0};    // backlog skips (each one a stall the voice jumped)
    std::atomic<int64_t> mixOverSamples{0};  // mix samples that would have gone past full scale
    std::atomic<float> mixGainMin{1};        // the mix limiter's deepest cut
    std::atomic<int> outputRetries{0};       // silent asks for the direct path before the open
    std::atomic<int> directWaitMs{-1};       // how long the open waited for it; -1 = still waiting
    // A pair (mic frame index, output frame index) the monitor just joined: the mic frame that
    // went out as that output frame. Both stream timestamps turn it into the real mic-to-ears
    // delay (monitorLatencyLocked).
    std::atomic<int64_t> monPairIn{-1};
    std::atomic<int64_t> monPairOut{-1};
    SegmentStart segStart;  // written by the callback before `recording` goes true
    std::atomic<bool> segStarted{false};
    std::atomic<bool> inputLost{false};

    Fifo fifo;

    static void reopenSoon();

    void resetForStart() {
        inputLost.store(false);
        mQueue.clear();
        mLastXRuns = -1;
        mStep = 1.0;
        mCushion = std::max(24, input->getFramesPerBurst() / 2);
        mWindowMin = 1e9;
        mWindowPasses = 0;
        mPasses = 0;
        mHold = 0;
        mRecover = 0;
        mMixEnv = 0;
        mMixRelease = std::exp(-1.0f / (kMixReleaseSeconds * output->getSampleRate()));
        mixGainMin.store(1);
        mEnv = 0;
        mLift = 2.0f;
        mSumSq = 0;
        mSumN = 0;
        micPeak.store(0);
        micRms.store(0);
        mInBuf.assign(static_cast<size_t>(input->getBufferCapacityInFrames()) *
                          std::max(1, input->getChannelCount()) + 4096,
                      0.0f);
        mMono.assign(mInBuf.size(), 0.0f);
    }

    oboe::DataCallbackResult onAudioReady(oboe::AudioStream *, void *audioData,
                                          int32_t numFrames) override {
        auto *out = static_cast<float *>(audioData);
        const int inCh = std::max(1, input->getChannelCount());
        const int outCh = output->getChannelCount();
        const int rate = output->getSampleRate();
        Backing *b = backing.load(std::memory_order_acquire);

        // Every mic frame that has arrived since the last pass, without waiting for any.
        const int64_t inBefore = input->getFramesRead();
        int got = 0;
        const int capFrames = static_cast<int>(mInBuf.size() / inCh);
        for (;;) {
            auto r = input->read(mInBuf.data() + got * inCh, capFrames - got, 0);
            if (!r) {
                // The mic is read without a callback of its own, so a disconnect only shows here.
                if (r.error() == oboe::Result::ErrorDisconnected && !inputLost.exchange(true)) {
                    reopenSoon();
                }
                break;
            }
            if (r.value() <= 0) break;
            got += r.value();
            if (got >= capFrames) break;
        }
        for (int i = 0; i < got; i++) mMono[i] = mInBuf[i * inCh];

        if (cmdStop.exchange(false)) {
            playing.store(false);
            recording.store(false);
        }
        if (cmdStart.exchange(false)) {
            const double from = cmdFrom.load();
            if (!std::isnan(from) && b) mSrcPos = std::round(std::max(0.0, from) * b->rate);
            segStart.inputFrame = inBefore;
            segStart.outputFrame = output->getFramesWritten();
            segStart.backingSeconds = b ? mSrcPos / b->rate : (std::isnan(from) ? 0 : from);
            segStart.sampleRate = rate;
            segStart.generation = generation.load();
            segStart.callbackSeconds = monotonicSeconds();
            segStarted.store(true, std::memory_order_release);
            playing.store(true);
            recording.store(true);
        }

        // The take gets every mic frame, in order: nothing dropped from the recording.
        if (recording.load(std::memory_order_relaxed) && got > 0) {
            if (!fifo.push(mMono.data(), got)) droppedFrames.fetch_add(got);
        }

        // The mic's own level, for the leveller and the diagnostics.
        float peak = micPeak.load(std::memory_order_relaxed);
        for (int i = 0; i < got; i++) {
            const float a = std::fabs(mMono[i]);
            peak = std::max(peak, a);
            mSumSq += static_cast<double>(mMono[i]) * mMono[i];
            mEnv = a > mEnv ? a : mEnv * 0.99995f;  // instant attack, ~0.4s release
        }
        mSumN += got;
        micPeak.store(peak, std::memory_order_relaxed);
        if (mSumN >= rate / 2) {
            micRms.store(static_cast<float>(std::sqrt(mSumSq / mSumN)), std::memory_order_relaxed);
            mSumSq = 0;
            mSumN = 0;
        }

        // The leveller: lifts the voice so its peaks sit at kVoicePeak whatever the mic's
        // sensitivity. It comes down fast (a loud note) and goes up slowly, and holds below the
        // gate, so silence and the room are never pumped up.
        const float liftFrom = mLift;
        if (mEnv > kGate) {
            const float want = std::max(kMinLift, std::min(kMaxLift, kVoicePeak / mEnv));
            if (want < mLift) mLift = want;
            else mLift = std::min(want, mLift * (1.0f + 0.7f * numFrames / rate));  // ~+6 dB/s
        }
        monitorLift.store(mLift, std::memory_order_relaxed);

        // The ears: the queue's oldest frames. A big backlog (start-up, a stalled callback) is
        // skipped at once; anything smaller is drained by reading a touch faster.
        mQueue.push(mMono.data(), got);
        const double need = numFrames * mStep + mCushion;
        if (mQueue.available() > need + rate * 0.02) {
            const double backlog = mQueue.available() - need;
            if (mQueue.keepOnly(need) && mPasses > 8) {
                monitorDropped.fetch_add(static_cast<int64_t>(backlog));
                monitorSkips.fetch_add(1);
            }
        }
        const double queued = mQueue.available();
        if (queued > 0) {
            monPairIn.store(input->getFramesRead() - static_cast<int64_t>(queued),
                            std::memory_order_relaxed);
            monPairOut.store(output->getFramesWritten(), std::memory_order_relaxed);
        }

        const bool play = playing.load(std::memory_order_relaxed) && b;
        const float bg = backingGain.load(std::memory_order_relaxed);
        const double step = b ? static_cast<double>(b->rate) / rate : 1.0;
        const int64_t total = b ? b->frames() : 0;
        const bool mon = monitorOn.load(std::memory_order_relaxed);
        const float mg = monitorGain.load(std::memory_order_relaxed);
        bool dry = false;
        int64_t over = 0;
        float gainMin = mixGainMin.load(std::memory_order_relaxed);
        for (int i = 0; i < numFrames; i++) {
            float l = 0, r = 0;
            if (play) {
                const int64_t i0 = static_cast<int64_t>(mSrcPos);
                if (i0 >= 0 && i0 + 1 < total) {
                    // At the stream's rate (resampleStereo) the step is exactly 1 and f is 0.
                    const float f = static_cast<float>(mSrcPos - i0);
                    const int16_t *p = &b->pcm[i0 * 2];
                    l = ((1 - f) * p[0] + f * p[2]) * (bg / 32768.0f);
                    r = ((1 - f) * p[1] + f * p[3]) * (bg / 32768.0f);
                }
                mSrcPos += step;
            }
            float v;
            if (mQueue.read(mStep, v)) {
                if (mRecover > 0) {
                    // Back after running dry: crossfade in from the faded hold, not a jump.
                    mHold *= 0.97f;
                    v += (mHold - v) * (static_cast<float>(mRecover) / kRecover);
                    mRecover--;
                }
                mHold = v;
            } else {
                dry = true;  // ran dry: fade the last sample out instead of a click
                mHold *= 0.97f;
                v = mHold;
                mRecover = kRecover;
            }
            if (mon) {
                const float lift = liftFrom + (mLift - liftFrom) * (static_cast<float>(i) / numFrames);
                const float m = softLimit(v * lift * mg);
                l += m;
                r += m;
            }
            // The mix limiter (kMixCeiling).
            const float pk = std::max(std::fabs(l), std::fabs(r));
            if (pk > 1.0f) over++;
            mMixEnv = pk > mMixEnv ? pk : mMixEnv * mMixRelease;
            if (mMixEnv > kMixCeiling) {
                const float g = kMixCeiling / mMixEnv;
                l *= g;
                r *= g;
                gainMin = std::min(gainMin, g);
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
        if (over) mixOverSamples.fetch_add(over, std::memory_order_relaxed);
        mixGainMin.store(gainMin, std::memory_order_relaxed);

        // Steering the queue: over each ~0.1s window, the lowest the queue got after a pass is
        // its real slack. More slack than the cushion is delay, read off by speeding up a little
        // (at most 0.4%, a pitch shift far below hearing); less, by slowing down. Running dry
        // means the mic's timing is rougher than the cushion allows: the cushion grows.
        mPasses++;
        if (dry && mPasses > 8) {
            monitorStarved.fetch_add(1);
            mCushion = std::min(mCushion + 24, std::max(192, 4 * input->getFramesPerBurst()));
        }
        mWindowMin = std::min(mWindowMin, mQueue.available());
        if (++mWindowPasses * numFrames >= rate / 10) {
            // Within a quarter millisecond of the cushion the queue is read at exactly 1.0: the
            // voice then passes sample for sample, with nothing between samples to smear.
            const double slack = mWindowMin - mCushion;
            const double off = slack < 0 ? slack : std::max(0.0, slack - kSteerBand);
            mStep = 1.0 + std::max(-0.004, std::min(0.004, off / (0.25 * rate)));
            mWindowMin = 1e9;
            mWindowPasses = 0;
        }
        monitorCushion.store(mCushion, std::memory_order_relaxed);

        // The output buffer starts at one burst, the least the phone can be fed, and only grows
        // a burst at a time when the phone actually runs dry (an underrun), up to four.
        auto x = output->getXRunCount();
        if (x) {
            if (mLastXRuns >= 0 && x.value() > mLastXRuns) {
                const int bursts = std::min(4, outputBursts.load() + 1);
                if (output->setBufferSizeInFrames(output->getFramesPerBurst() * bursts)) {
                    outputBursts.store(bursts);
                }
            }
            mLastXRuns = x.value();
        } else if (mLastXRuns < 0) {
            mLastXRuns = 0;
        }
        return oboe::DataCallbackResult::Continue;
    }

    // Headphones plugged or pulled, Bluetooth connecting: AAudio closes the streams. Reopen on the
    // new route, off the callback thread as Oboe requires.
    void onErrorAfterClose(oboe::AudioStream *, oboe::Result error) override;

    void setSourcePosition(double seconds) {
        Backing *b = backing.load();
        if (b) mSrcPos = std::round(seconds * b->rate);  // whole frames: the read stays exact
    }

    static double monotonicSeconds() {
        timespec ts{};
        clock_gettime(CLOCK_MONOTONIC, &ts);
        return ts.tv_sec + ts.tv_nsec / 1e9;
    }

private:
    double mSrcPos = 0;  // backing position in its own frames; the callback owns it while playing
    MonitorQueue mQueue;
    double mStep = 1.0;       // queue frames read per output frame
    int mCushion = 48;        // the slack the queue keeps against the mic's timing, in frames
    double mWindowMin = 1e9;  // the queue's low point in the current steering window
    int mWindowPasses = 0;
    int64_t mPasses = 0;
    static constexpr double kSteerBand = 12;  // frames
    static constexpr int kRecover = 48;       // frames to crossfade back in after running dry
    float mHold = 0;
    int mRecover = 0;
    float mMixEnv = 0;        // the mix limiter's peak envelope
    float mMixRelease = 0.9997f;
    float mEnv = 0;           // the mic's peak envelope
    float mLift = 2.0f;       // the leveller's gain
    double mSumSq = 0;
    int mSumN = 0;
    std::vector<float> mInBuf;
    std::vector<float> mMono;
    int32_t mLastXRuns = -1;
};

std::mutex gLock;  // streams, backing swaps, take
std::shared_ptr<Engine> gEngineHolder;
std::shared_ptr<oboe::AudioStream> gInput;
std::shared_ptr<oboe::AudioStream> gOutput;
bool gWantMonitor = false;
int gInputDeviceId = 0;              // the phone's own mic (NativeMonitorPlugin picks it); 0 = default
std::unique_ptr<Backing> gBacking;   // owned here, published to the callback through Engine::backing
std::unique_ptr<Backing> gLoading;   // being decoded
int64_t gLoadingSkip = 0;            // leading frames still to drop (negative first timestamp)
bool gLoadingFirst = true;
int gLoadEpoch = 0;                  // bumped by every begin and unload: a commit from before is stale
bool gWaitingForDirect = false;      // a silent wait for the direct output path is running
bool neededLocked();
bool openLocked(bool directOnly = false);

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
double gTakeStartMono = NAN;  // CLOCK_MONOTONIC second the take's first sample was captured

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
    if (gOutput) gOutput->stop();
    if (gInput) gInput->stop();
    if (gInput) gInput->close();
    if (gOutput) gOutput->close();
    gInput.reset();
    gOutput.reset();
    Engine &e = engine();
    e.input = nullptr;
    e.output = nullptr;
}

bool isOpenLocked() { return gInput && gOutput; }

// OboeExtensions::isMMapUsed hands the stream's AAudio handle to AAudio: never call it on a stream
// that isn't AAudio (a null handle there is a crash).
bool mmapUsed(oboe::AudioStream *s) {
    return s && s->getAudioApi() == oboe::AudioApi::AAudio &&
           oboe::OboeExtensions::isMMapUsed(s);
}

bool openInputLocked(int sampleRate, int deviceId, oboe::InputPreset preset) {
    oboe::AudioStreamBuilder in;
    in.setDirection(oboe::Direction::Input)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Mono)
        ->setSampleRate(sampleRate)
        ->setFormatConversionAllowed(true)
        ->setChannelConversionAllowed(true)
        ->setInputPreset(preset)
        ->setDeviceId(deviceId)
        ->setErrorCallback(gEngineHolder);
    return in.openStream(gInput) == oboe::Result::OK;
}

// One way of asking for the output stream. Android can refuse the fast path (an output with
// spatial audio or a Samsung sound effect on it, fast slots taken by another app or the WebView)
// and then quietly hands out its ordinary 20ms mixer, ~85ms mic-to-ears on the owner's phone
// against ~32ms on the fast one. Each variant is another honest way to ask. All of them AAudio:
// OpenSL ES claims the fast path whether it got it or not, gives no timestamps the take can be
// placed by, and app 1.5 crashed on it.
bool openOutputLocked(int variant) {
    auto self = gEngineHolder;
    oboe::AudioStreamBuilder out;
    out.setDirection(oboe::Direction::Output)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Stereo)
        ->setUsage(variant == 2 ? oboe::Usage::Game : oboe::Usage::Media)
        ->setContentType(oboe::ContentType::Music)
        // Spatial audio runs on its own slow mixer: never for the singer's own voice.
        ->setSpatializationBehavior(oboe::SpatializationBehavior::Never)
        ->setIsContentSpatialized(true)
        ->setDataCallback(self)
        ->setErrorCallback(self);
    oboe::Result r = out.openStream(gOutput);
    if (r != oboe::Result::OK) {
        LOGW("output open failed (variant %d): %s", variant, oboe::convertToText(r));
        gOutput.reset();
        return false;
    }
    return true;
}

// directOnly: only the direct (exclusive) output path will do; anything else is closed again
// before a sound is made, and false comes back (waitForDirectLocked asks again).
bool openLocked(bool directOnly) {
    closeLocked();
    Engine &e = engine();

    if (directOnly) {
        if (!openOutputLocked(0)) return false;
        if (gOutput->getSharingMode() != oboe::SharingMode::Exclusive) {
            gOutput->close();
            gOutput.reset();
            return false;
        }
    }

    // The first variant that gets the fast path; if none does, the first one again.
    int got = directOnly ? 0 : -1;
    for (int v = 0; v < 3 && got < 0; v++) {
        if (v == 1) std::this_thread::sleep_for(std::chrono::milliseconds(150));  // a slot freeing up
        if (!openOutputLocked(v)) continue;
        if (gOutput->getPerformanceMode() == oboe::PerformanceMode::LowLatency) {
            got = v;
        } else {
            LOGW("output variant %d: no fast path (burst %d)", v, gOutput->getFramesPerBurst());
            gOutput->close();
            gOutput.reset();
        }
    }
    if (got < 0 && !openOutputLocked(0)) return false;
    e.outputVariant.store(got);

    // The phone's own mic first: a USB-C or Bluetooth headset's mic runs through a much slower
    // path than the built-in one. VoicePerformance is Android's source for live monitoring (low
    // latency, no echo canceller, noise suppressor or AGC); older phones fall back to Unprocessed.
    const int rate = gOutput->getSampleRate();
    bool ok = openInputLocked(rate, gInputDeviceId, oboe::InputPreset::VoicePerformance) ||
              openInputLocked(rate, gInputDeviceId, oboe::InputPreset::Unprocessed) ||
              openInputLocked(rate, 0, oboe::InputPreset::VoicePerformance) ||
              openInputLocked(rate, 0, oboe::InputPreset::Unprocessed);
    if (!ok) {
        LOGW("input open failed");
        gInput.reset();
        closeLocked();
        return false;
    }

    e.input = gInput.get();
    e.output = gOutput.get();
    e.outputBursts.store(1);
    gOutput->setBufferSizeInFrames(gOutput->getFramesPerBurst());
    e.resetForStart();
    e.generation.fetch_add(1);
    e.monitorDropped.store(0);
    e.monitorStarved.store(0);
    e.monitorSkips.store(0);
    e.mixOverSamples.store(0);

    oboe::Result r = gInput->requestStart();
    if (r == oboe::Result::OK) r = gOutput->requestStart();
    if (r != oboe::Result::OK) {
        LOGW("start failed: %s", oboe::convertToText(r));
        closeLocked();
        return false;
    }
    startWriter();
    LOGI("running: %d Hz, burst %d, in %s mmap=%d, out %s mmap=%d", rate,
         gOutput->getFramesPerBurst(),
         gInput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared",
         mmapUsed(gInput.get()),
         gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? "exclusive" : "shared",
         mmapUsed(gOutput.get()));

    return true;
}

bool neededLocked() {
    return gWantMonitor || gBacking || engine().recording.load();
}

// The direct (exclusive) path to the headphones is ~20ms faster than Android's mixer on a USB
// headset (11ms against 35ms mic-to-ears, 2026-12-24), but a USB headset takes one stream at a
// time: while anything plays into it, or for ~3s after (Android's standby), the direct path is
// refused and the mixer is handed out. Apps 1.8-1.10 opened on the mixer and then closed and
// reopened to ask again: every ask was seconds of silence in the singer's ears, and the owner
// heard the monitor cutting out (2026-12-25). Now the engine asks before it makes any sound: an
// output that isn't direct is closed again unstarted (an unstarted stream doesn't keep the mixer
// awake), and it asks every half second until the headset is free (the page hushes its own audio
// first, page-audio.ts; other apps lose audio focus). Only after kDirectWaitSeconds
// with no luck does it open on the mixer, and then it stays there: once you hear yourself, the
// stream is never closed to ask again. A take that starts meanwhile opens at once.
constexpr double kDirectWaitSeconds = 30;

bool waitForDirectLocked() {
    if (gWaitingForDirect) return true;
    gWaitingForDirect = true;
    engine().outputRetries.store(0);
    engine().directWaitMs.store(-1);
    const auto began = std::chrono::steady_clock::now();
    std::thread([began] {
        for (;;) {
            {
                std::lock_guard<std::mutex> lock(gLock);
                Engine &e = engine();
                const double waited =
                    std::chrono::duration<double>(std::chrono::steady_clock::now() - began).count();
                // Opened meanwhile (a record press) or no longer needed: the wait is over.
                if (isOpenLocked() || !neededLocked()) {
                    gWaitingForDirect = false;
                    if (isOpenLocked()) e.directWaitMs.store(static_cast<int>(waited * 1000));
                    return;
                }
                const bool last = waited >= kDirectWaitSeconds;
                if (openLocked(!last) || last) {
                    gWaitingForDirect = false;
                    e.directWaitMs.store(static_cast<int>(waited * 1000));
                    LOGI("opened after %.1fs, direct %d", waited,
                         isOpenLocked() &&
                             gOutput->getSharingMode() == oboe::SharingMode::Exclusive);
                    return;
                }
                e.outputRetries.fetch_add(1);
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(500));
        }
    }).detach();
    return true;
}

// Opens for the monitor or a loaded song: right away during a take, otherwise straight onto the
// direct path (waitForDirectLocked).
bool openWhenFreeLocked() {
    if (engine().recording.load()) return openLocked();
    if (openLocked(true)) {
        engine().outputRetries.store(0);
        engine().directWaitMs.store(0);
        return true;
    }
    return waitForDirectLocked();
}

// Opens the stream if anything needs it, closes it if nothing does.
bool refreshLocked() {
    if (neededLocked()) return isOpenLocked() || openWhenFreeLocked();
    if (isOpenLocked()) closeLocked();
    stopWriter();
    return true;
}

void Engine::reopenSoon() {
    std::thread([] {
        std::lock_guard<std::mutex> lock(gLock);
        if (!neededLocked()) return;
        // A lost stream (headphones pulled or plugged in): during a take straight back on whatever
        // the phone gives, otherwise onto the direct path like any other open.
        if (engine().recording.load()) {
            openLocked();
            return;
        }
        closeLocked();
        openWhenFreeLocked();
    }).detach();
}

void Engine::onErrorAfterClose(oboe::AudioStream *, oboe::Result error) {
    LOGI("stream closed: %s", oboe::convertToText(error));
    if (error == oboe::Result::ErrorDisconnected) reopenSoon();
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
double segmentLatencyLocked(const SegmentStart &s, double *captureMono) {
    Engine &e = engine();
    if (captureMono) {
        const double inMs = streamLatencyMs(gInput);
        *captureMono = s.callbackSeconds - (inMs > 0 ? inMs / 1000.0 : 0);
    }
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
            if (l > -0.05 && l < 1.5) {
                if (captureMono) *captureMono = tIn;
                return l;
            }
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

/** The real mic-to-ears delay of the monitor right now, from the pair the callback last joined
 * and both streams' timestamps. -1 when the phone gives no timestamps. */
double monitorLatencyLocked() {
    Engine &e = engine();
    const int64_t fi = e.monPairIn.load(), fo = e.monPairOut.load();
    if (!gInput || !gOutput || fi < 0 || fo < 0) return -1;
    auto ti = gInput->getTimestamp(CLOCK_MONOTONIC);
    auto to = gOutput->getTimestamp(CLOCK_MONOTONIC);
    if (!ti || !to) return -1;
    const double tIn = ti.value().timestamp / 1e9 +
                       static_cast<double>(fi - ti.value().position) / gInput->getSampleRate();
    const double tOut = to.value().timestamp / 1e9 +
                        static_cast<double>(fo - to.value().position) / gOutput->getSampleRate();
    return tOut - tIn;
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
    double captureMono = NAN;
    const double latency = segmentLatencyLocked(s, &captureMono);
    if (segmentSeconds) *segmentSeconds = seg.size() / static_cast<double>(s.sampleRate);

    if (gTake.empty() || std::isnan(gHeardStart)) {
        gTake.swap(seg);
        gTakeRate = s.sampleRate;
        gHeardStart = s.backingSeconds - latency;
        gFirstLatency = latency;
        gTakeStartMono = captureMono;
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
    gTakeStartMono = NAN;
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

// What the phone actually gave the engine, for diagnosing delay (see NativeMonitorPlugin.info for
// the field names). -1 = unknown or no stream.
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativeInfo)(JNIEnv *env, jclass) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    const bool open = isOpenLocked();
    auto xr = open ? gOutput->getXRunCount() : oboe::ResultWithValue<int32_t>(oboe::Result::ErrorNull);
    double v[31] = {
        streamLatencyMs(gInput),
        streamLatencyMs(gOutput),
        open ? (double) gOutput->getSampleRate() : -1,
        open ? (gInput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1,
        open ? (gOutput->getSharingMode() == oboe::SharingMode::Exclusive ? 1.0 : 0.0) : -1,
        open ? (mmapUsed(gInput.get()) ? 1.0 : 0.0) : -1,
        open ? (mmapUsed(gOutput.get()) ? 1.0 : 0.0) : -1,
        open ? (gInput->getPerformanceMode() == oboe::PerformanceMode::LowLatency ? 1.0 : 0.0) : -1,
        open ? (gOutput->getPerformanceMode() == oboe::PerformanceMode::LowLatency ? 1.0 : 0.0) : -1,
        open ? (double) gOutput->getFramesPerBurst() : -1,
        open ? (double) gOutput->getBufferSizeInFrames() : -1,
        open ? (double) gInput->getDeviceId() : -1,
        open ? (double) gOutput->getDeviceId() : -1,
        open ? monitorLatencyLocked() * 1000.0 : -1,
        xr ? (double) xr.value() : -1,
        (double) e.monitorDropped.load(),
        (double) e.monitorStarved.load(),
        open ? (double) static_cast<int>(gInput->getInputPreset()) : -1,
        open ? (double) gInput->getFramesPerBurst() : -1,
        (double) e.outputBursts.load(),
        (double) e.micPeak.load(),
        (double) e.micRms.load(),
        (double) e.monitorLift.load(),
        (double) e.monitorCushion.load(),
        (double) e.outputVariant.load(),
        (double) e.monitorSkips.load(),
        (double) e.mixOverSamples.load(),
        (double) e.mixGainMin.load(),
        gBacking ? (double) gBacking->sourceRate : -1,
        (double) e.outputRetries.load(),
        (double) e.directWaitMs.load(),
    };
    jdoubleArray arr = env->NewDoubleArray(31);
    env->SetDoubleArrayRegion(arr, 0, 31, v);
    return arr;
}

// The phone's built-in mic, picked by the plugin; takes effect from the next stream open.
JNIEXPORT void JNICALL JNI_FN(nativeSetInputDevice)(JNIEnv *, jclass, jint deviceId) {
    std::lock_guard<std::mutex> lock(gLock);
    if (gInputDeviceId == deviceId) return;
    gInputDeviceId = deviceId;
    if (isOpenLocked() && !engine().recording.load()) {
        closeLocked();
        openWhenFreeLocked();
    }
}

// ---- Backing ------------------------------------------------------------------------------------

JNIEXPORT void JNICALL JNI_FN(nativeBackingBegin)(JNIEnv *, jclass, jint rate) {
    std::lock_guard<std::mutex> lock(gLock);
    gLoading = std::make_unique<Backing>();
    gLoading->rate = rate;
    gLoading->sourceRate = rate;
    gLoadEpoch++;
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
    std::unique_ptr<Backing> loaded;
    int target = 48000;  // what Android's low-latency output runs at; the open stream's rate wins
    int epoch;
    {
        std::lock_guard<std::mutex> lock(gLock);
        if (!gLoading || gLoading->pcm.empty() || engine().recording.load()) {
            gLoading.reset();
            return -1;
        }
        loaded = std::move(gLoading);
        if (isOpenLocked()) target = gOutput->getSampleRate();
        epoch = gLoadEpoch;
    }
    // On the loader thread, outside the lock: the monitor and the page carry on meanwhile.
    if (loaded->rate != target) {
        loaded->pcm = resampleStereo(loaded->pcm, loaded->rate, target);
        loaded->rate = target;
    }
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    if (epoch != gLoadEpoch || e.recording.load()) return -1;  // unloaded or reloaded meanwhile
    e.playing.store(false);
    e.backing.store(nullptr);
    std::this_thread::sleep_for(std::chrono::milliseconds(30));  // any callback using the old one ends
    gBacking = std::move(loaded);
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
    gLoadEpoch++;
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
// frames, CLOCK_MONOTONIC second sample 0 was captured], or null when there's no take.
JNIEXPORT jdoubleArray JNICALL JNI_FN(nativeTakeWrite)(JNIEnv *env, jclass, jstring jpath) {
    std::lock_guard<std::mutex> lock(gLock);
    Engine &e = engine();
    if (e.recording.load()) stopSegmentLocked(nullptr);
    if (gTake.empty() || !gTakeRate) return nullptr;
    const char *cpath = env->GetStringUTFChars(jpath, nullptr);
    const std::string path(cpath);
    env->ReleaseStringUTFChars(jpath, cpath);
    if (!writeWav(path, gTake, gTakeRate)) return nullptr;
    double v[6] = {gTake.size() / static_cast<double>(gTakeRate), gHeardStart, gFirstLatency,
                   static_cast<double>(gTakeRate), static_cast<double>(e.droppedFrames.load()),
                   gTakeStartMono};
    jdoubleArray arr = env->NewDoubleArray(6);
    env->SetDoubleArrayRegion(arr, 0, 6, v);
    return arr;
}

}  // extern "C"
