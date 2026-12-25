package com.studio26.app;

import android.Manifest;
import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioPlaybackConfiguration;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * The app's native audio engine (src/main/cpp/audio_engine.cpp), called from the site's
 * src/lib/native-audio.ts whenever the page runs inside the app: the "hear yourself" monitor, the
 * karaoke backing played natively, and the take recorded on the same stream so it lands on the beat.
 * Kept under its first name, NativeMonitor, so the site still finds it in an app installed before
 * the engine grew past the monitor; getInfo's `engine` tells the two apart.
 */
@CapacitorPlugin(
    name = "NativeMonitor",
    permissions = { @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone") }
)
public class NativeMonitorPlugin extends Plugin {

    /** What the site checks before using anything past the monitor. */
    private static final int ENGINE_VERSION = 12;

    static {
        System.loadLibrary("native-monitor");
    }

    private static native boolean nativeMonitor(boolean on, float gain);
    private static native double[] nativeInfo();
    private static native void nativeBackingBegin(int rate);
    private static native void nativeBackingAppend(ByteBuffer buffer, int offset, int size, int channels, int encoding, long ptsUs);
    private static native double nativeBackingCommit();
    private static native void nativeBackingUnload();
    private static native void nativeSetBackingGain(float gain);
    private static native double[] nativePosition();
    private static native boolean nativeRecordStart(double fromSeconds, float gain);
    private static native double[] nativeRecordStop();
    private static native void nativeTakeTrim(double seconds);
    private static native void nativeTakeDiscard();
    private static native double[] nativeTakeWrite(String path);
    private static native void nativeSetInputDevice(int deviceId);

    private final ExecutorService loader = Executors.newSingleThreadExecutor();
    private AudioManager audioManager;

    // Headphones plugged or pulled: the page hears about it as a "routeChange" (native-audio.ts
    // turns that into the devicechange the page already listens for).
    private final AudioDeviceCallback deviceCallback = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
            pickBuiltInMic();
            notifyListeners("routeChange", route());
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            pickBuiltInMic();
            notifyListeners("routeChange", route());
        }
    };

    @Override
    public void load() {
        audioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        pickBuiltInMic();
        audioManager.registerAudioDeviceCallback(deviceCallback, null);
    }

    /** The engine always listens on the phone's own mic: a USB-C or Bluetooth headset's mic goes
     * through a far slower path, and its delay lands right in the singer's ears. */
    private void pickBuiltInMic() {
        int id = 0;
        for (AudioDeviceInfo d : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                id = d.getId();
                break;
            }
        }
        nativeSetInputDevice(id);
    }

    private static String routeType(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                return "wired";
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY:
                return "usb";
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
            case 26: // TYPE_BLE_HEADSET
            case 27: // TYPE_BLE_SPEAKER
            case 30: // TYPE_BLE_BROADCAST
                return "bluetooth";
            case AudioDeviceInfo.TYPE_BUILTIN_MIC:
                return "builtin_mic";
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER:
                return "speaker";
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE:
                return "earpiece";
            default:
                return "type" + type;
        }
    }

    /** Where the phone's sound goes: wired beats USB beats Bluetooth, the way Android routes media. */
    private JSObject route() {
        String best = null;
        String name = "";
        int rank = 0;
        for (AudioDeviceInfo d : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            String t = routeType(d.getType());
            int r = t.equals("wired") ? 3 : t.equals("usb") ? 2 : t.equals("bluetooth") && d.getType() != AudioDeviceInfo.TYPE_BLUETOOTH_SCO ? 1 : 0;
            if (r > rank) {
                rank = r;
                best = t;
                name = String.valueOf(d.getProductName());
            }
        }
        JSObject ret = new JSObject();
        ret.put("headphones", best != null);
        ret.put("type", best == null ? "speaker" : best);
        ret.put("name", name);
        return ret;
    }

    private String deviceType(double id) {
        if (id <= 0) return "default";
        for (AudioDeviceInfo d : audioManager.getDevices(AudioManager.GET_DEVICES_ALL)) {
            if (d.getId() == (int) id) return routeType(d.getType());
        }
        return "unknown";
    }

    @PluginMethod
    public void audioRoute(PluginCall call) {
        call.resolve(route());
    }

    /** CLOCK_MONOTONIC, the clock the engine's timestamps are on, for the page to line a camera
     * take's video up with the native vocal. */
    @PluginMethod
    public void clock(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("seconds", System.nanoTime() / 1e9);
        call.resolve(ret);
    }
    private final AtomicInteger loadGeneration = new AtomicInteger();

    // ---- Hear yourself ----------------------------------------------------------------------

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionResult");
            return;
        }
        startMonitor(call);
    }

    @PermissionCallback
    private void micPermissionResult(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) startMonitor(call);
        else call.reject("Microphone permission denied");
    }

    // Taken while you hear yourself: every other app that plays (music, a video, a game) pauses,
    // so nothing else holds the headset when the engine asks Android for its direct path.
    private AudioFocusRequest focus;
    private int focusResult = -1;

    private void takeFocus() {
        if (focus != null || audioManager == null) return;
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build())
            .setOnAudioFocusChangeListener(change -> {})
            .build();
        focusResult = audioManager.requestAudioFocus(focus);
    }

    private void dropFocus() {
        if (focus == null || audioManager == null) return;
        audioManager.abandonAudioFocusRequest(focus);
        focus = null;
    }

    private void startMonitor(PluginCall call) {
        float gain = call.getFloat("gain", 1f);
        if (Boolean.TRUE.equals(call.getBoolean("stage", false))) takeFocus();
        if (nativeMonitor(true, gain)) call.resolve(info());
        else call.reject("Could not open the audio streams");
    }

    /** The engine records the take itself (the page opens no mic inside the app), so Android's
     * mic permission is asked for here. Resolves { granted }. */
    @PluginMethod
    public void ensureMic(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("microphone", call, "ensureMicResult");
    }

    @PermissionCallback
    private void ensureMicResult(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        nativeMonitor(false, 1f);
        dropFocus();
        call.resolve();
    }

    /**
     * Why the app's last run ended, from Android itself (API 30+): a crash, a native crash or an
     * ANR shows up here on the next start, with the readable text of its trace (a native crash's
     * tombstone is binary; its function names and messages are pulled out as text).
     */
    @PluginMethod
    public void lastExit(PluginCall call) {
        JSObject ret = new JSObject();
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            try {
                ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
                List<ApplicationExitInfo> list = am.getHistoricalProcessExitReasons(null, 0, 1);
                if (!list.isEmpty()) {
                    ApplicationExitInfo i = list.get(0);
                    ret.put("reason", i.getReason());
                    ret.put("description", i.getDescription());
                    ret.put("timestamp", i.getTimestamp());
                    ret.put("status", i.getStatus());
                    ret.put("importance", i.getImportance());
                    int r = i.getReason();
                    if (r == ApplicationExitInfo.REASON_CRASH_NATIVE || r == ApplicationExitInfo.REASON_ANR || r == ApplicationExitInfo.REASON_CRASH) {
                        ret.put("trace", readableTrace(i));
                    }
                }
            } catch (Exception e) {
                ret.put("error", String.valueOf(e));
            }
        }
        call.resolve(ret);
    }

    private static String readableTrace(ApplicationExitInfo info) {
        StringBuilder out = new StringBuilder();
        try (InputStream in = info.getTraceInputStream()) {
            if (in == null) return "";
            StringBuilder run = new StringBuilder();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0 && out.length() < 2600) {
                for (int k = 0; k < n; k++) {
                    int c = buf[k] & 0xff;
                    if (c >= 32 && c < 127) {
                        run.append((char) c);
                    } else {
                        if (run.length() >= 5) out.append(run).append(" | ");
                        run.setLength(0);
                    }
                }
            }
            if (run.length() >= 5) out.append(run);
        } catch (Exception e) {
            out.append(e);
        }
        return out.length() > 2600 ? out.substring(0, 2600) : out.toString();
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        call.resolve(info());
    }

    private static double db(double linear) {
        return linear > 0 ? Math.round(200 * Math.log10(linear)) / 10.0 : -120;
    }

    private JSObject info() {
        double[] v = nativeInfo();
        JSObject ret = new JSObject();
        ret.put("engine", ENGINE_VERSION);
        ret.put("inputLatencyMs", v[0]);
        ret.put("outputLatencyMs", v[1]);
        ret.put("sampleRate", v[2]);
        ret.put("inputExclusive", v[3] == 1.0);
        ret.put("outputExclusive", v[4] == 1.0);
        ret.put("inputMmap", v[5] == 1.0);
        ret.put("outputMmap", v[6] == 1.0);
        ret.put("inputLowLatency", v[7] == 1.0);
        ret.put("outputLowLatency", v[8] == 1.0);
        ret.put("burstFrames", v[9]);
        ret.put("outputBufferFrames", v[10]);
        ret.put("inputDevice", deviceType(v[11]));
        ret.put("outputDevice", deviceType(v[12]));
        ret.put("monitorLatencyMs", v[13]);
        ret.put("outputXRuns", v[14]);
        ret.put("monitorDroppedFrames", v[15]);
        ret.put("monitorStarvedCallbacks", v[16]);
        ret.put("inputPreset", v[17]);
        ret.put("inputBurstFrames", v[18]);
        ret.put("outputBursts", v[19]);
        ret.put("micPeakDb", db(v[20]));
        ret.put("micRmsDb", db(v[21]));
        ret.put("monitorLift", v[22]);
        ret.put("monitorCushionFrames", v[23]);
        ret.put("outputVariant", v[24]);
        ret.put("monitorSkips", v[25]);
        ret.put("mixOverSamples", v[26]);
        ret.put("mixGainMinDb", db(v[27]));
        ret.put("backingRate", v[28]);
        ret.put("outputRetries", v[29]);
        ret.put("directWaitMs", v[30]);
        // A call or a voice chat (MODE_IN_COMMUNICATION, a live room's WebRTC) keeps the phone's
        // audio off the direct paths whatever plays.
        ret.put("audioMode", audioManager != null ? audioManager.getMode() : -1);
        ret.put("focusResult", focusResult);
        ret.put("players", players());
        ret.put("route", route());
        ret.put("device", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL);
        ret.put("android", android.os.Build.VERSION.SDK_INT);
        ret.put("lowLatencyFeature", getContext().getPackageManager().hasSystemFeature("android.hardware.audio.low_latency"));
        ret.put("proAudioFeature", getContext().getPackageManager().hasSystemFeature("android.hardware.audio.pro"));
        return ret;
    }

    /** Everything playing on the phone right now (this app's WebView included, other apps'
     * anonymised): a USB headset takes one stream at a time, so whatever is listed here while the
     * engine's output came out shared is what held the direct path. */
    private JSArray players() {
        JSArray list = new JSArray();
        try {
            AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            for (AudioPlaybackConfiguration c : am.getActivePlaybackConfigurations()) {
                String d = c.toString();
                list.put(d.length() > 260 ? d.substring(0, 260) : d);
            }
        } catch (Exception e) {
            list.put("error: " + e);
        }
        return list;
    }

    // ---- Backing ----------------------------------------------------------------------------

    /** Decodes the track's audio (a karaoke video's sound) into the engine. A newer load cancels an older one. */
    @PluginMethod
    public void loadBacking(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("No url");
            return;
        }
        // No mic permission needed yet: the stage opens before the mic is asked for. Without it
        // the engine just can't open its stream until the take starts (recordStart opens it).
        final int generation = loadGeneration.incrementAndGet();
        loader.execute(() -> {
            try {
                double seconds = decodeInto(url, generation);
                if (seconds < 0) {
                    call.reject(generation == loadGeneration.get() ? "Decode failed" : "Cancelled");
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("durationSeconds", seconds);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Decode failed: " + e.getMessage());
            }
        });
    }

    private double decodeInto(String url, int generation) throws Exception {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec codec = null;
        try {
            extractor.setDataSource(url, new HashMap<>());
            int track = -1;
            MediaFormat format = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    track = i;
                    format = f;
                    break;
                }
            }
            if (track < 0) return -1;
            extractor.selectTrack(track);
            codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            codec.configure(format, null, null, 0);
            codec.start();

            int rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            int encoding = AudioFormat.ENCODING_PCM_16BIT;
            boolean begun = false;
            boolean inputDone = false;
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            ByteBuffer direct = null;

            while (true) {
                if (generation != loadGeneration.get()) return -1;
                if (!inputDone) {
                    int in = codec.dequeueInputBuffer(10000);
                    if (in >= 0) {
                        ByteBuffer buf = codec.getInputBuffer(in);
                        int n = buf == null ? -1 : extractor.readSampleData(buf, 0);
                        if (n < 0) {
                            codec.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            codec.queueInputBuffer(in, 0, n, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int out = codec.dequeueOutputBuffer(info, 10000);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat of = codec.getOutputFormat();
                    rate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    if (of.containsKey(MediaFormat.KEY_PCM_ENCODING)) encoding = of.getInteger(MediaFormat.KEY_PCM_ENCODING);
                } else if (out >= 0) {
                    if (info.size > 0) {
                        if (!begun) {
                            nativeBackingBegin(rate);
                            begun = true;
                        }
                        ByteBuffer buf = codec.getOutputBuffer(out);
                        if (buf != null) {
                            if (buf.isDirect()) {
                                nativeBackingAppend(buf, info.offset, info.size, channels, encoding, info.presentationTimeUs);
                            } else {
                                if (direct == null || direct.capacity() < info.size) direct = ByteBuffer.allocateDirect(info.size);
                                direct.clear();
                                buf.position(info.offset);
                                buf.limit(info.offset + info.size);
                                direct.put(buf);
                                nativeBackingAppend(direct, 0, info.size, channels, encoding, info.presentationTimeUs);
                            }
                        }
                    }
                    codec.releaseOutputBuffer(out, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break;
                }
            }
            if (!begun || generation != loadGeneration.get()) return -1;
            return nativeBackingCommit();
        } finally {
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Exception ignored) {}
                codec.release();
            }
            extractor.release();
        }
    }

    @PluginMethod
    public void unloadBacking(PluginCall call) {
        loadGeneration.incrementAndGet();
        nativeBackingUnload();
        call.resolve();
    }

    @PluginMethod
    public void setBackingGain(PluginCall call) {
        nativeSetBackingGain(call.getFloat("gain", 1f));
        call.resolve();
    }

    @PluginMethod
    public void position(PluginCall call) {
        double[] v = nativePosition();
        JSObject ret = new JSObject();
        ret.put("seconds", v[0]);
        ret.put("playing", v[1] == 1.0);
        call.resolve(ret);
    }

    // ---- Take -------------------------------------------------------------------------------

    @PluginMethod
    public void recordStart(PluginCall call) {
        Double from = call.getDouble("fromSeconds");
        float gain = call.getFloat("backingGain", 1f);
        if (nativeRecordStart(from == null ? Double.NaN : from, gain)) call.resolve();
        else call.reject("Could not start recording");
    }

    @PluginMethod
    public void recordStop(PluginCall call) {
        double[] v = nativeRecordStop();
        JSObject ret = new JSObject();
        ret.put("segmentSeconds", v[0]);
        ret.put("latencySeconds", Double.isNaN(v[1]) ? null : v[1]);
        call.resolve(ret);
    }

    @PluginMethod
    public void takeTrim(PluginCall call) {
        nativeTakeTrim(call.getDouble("seconds", 0.0));
        call.resolve();
    }

    @PluginMethod
    public void takeDiscard(PluginCall call) {
        nativeTakeDiscard();
        call.resolve();
    }

    /** Writes the take to a WAV in the app's cache (replacing the previous one) and says where. */
    @PluginMethod
    public void takeFinish(PluginCall call) {
        File dir = new File(getContext().getCacheDir(), "takes");
        if (!dir.exists()) dir.mkdirs();
        File[] old = dir.listFiles();
        if (old != null) {
            long cutoff = System.currentTimeMillis() - 60 * 60 * 1000L;
            for (File f : old) if (f.lastModified() < cutoff) f.delete();
        }
        File file = new File(dir, "take-" + System.currentTimeMillis() + ".wav");
        double[] v = nativeTakeWrite(file.getAbsolutePath());
        JSObject ret = new JSObject();
        if (v == null) {
            ret.put("empty", true);
            call.resolve(ret);
            return;
        }
        ret.put("path", file.getAbsolutePath());
        ret.put("durationSeconds", v[0]);
        ret.put("heardStartSeconds", v[1]);
        ret.put("latencySeconds", v[2]);
        ret.put("sampleRate", v[3]);
        ret.put("droppedFrames", v[4]);
        ret.put("startMonotonicSeconds", v[5]);
        call.resolve(ret);
    }

    /** Fallback for reading a take file when the page can't fetch it from the app's file route. */
    @PluginMethod
    public void readFileChunk(PluginCall call) {
        String path = call.getString("path");
        long offset = call.getLong("offset", 0L);
        int length = call.getInt("length", 1 << 20);
        File dir = new File(getContext().getCacheDir(), "takes");
        try {
            File file = new File(path);
            if (!file.getCanonicalPath().startsWith(dir.getCanonicalPath())) {
                call.reject("Not a take file");
                return;
            }
            try (RandomAccessFile f = new RandomAccessFile(file, "r")) {
                long size = f.length();
                int n = (int) Math.max(0, Math.min(length, size - offset));
                byte[] bytes = new byte[n];
                f.seek(offset);
                f.readFully(bytes);
                JSObject ret = new JSObject();
                ret.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                ret.put("size", size);
                call.resolve(ret);
            }
        } catch (Exception e) {
            call.reject("Read failed: " + e.getMessage());
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (audioManager != null) audioManager.unregisterAudioDeviceCallback(deviceCallback);
        loadGeneration.incrementAndGet();
        nativeMonitor(false, 1f);
        nativeBackingUnload();
        loader.shutdownNow();
    }
}
