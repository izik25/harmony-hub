package com.studio26.app;

import android.Manifest;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.util.HashMap;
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
    private static final int ENGINE_VERSION = 2;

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

    private final ExecutorService loader = Executors.newSingleThreadExecutor();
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

    private void startMonitor(PluginCall call) {
        float gain = call.getFloat("gain", 0.28f);
        if (nativeMonitor(true, gain)) call.resolve(info());
        else call.reject("Could not open the audio streams");
    }

    @PluginMethod
    public void stop(PluginCall call) {
        nativeMonitor(false, 0.28f);
        call.resolve();
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        call.resolve(info());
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
        return ret;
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
        loadGeneration.incrementAndGet();
        nativeMonitor(false, 0.28f);
        nativeBackingUnload();
        loader.shutdownNow();
    }
}
