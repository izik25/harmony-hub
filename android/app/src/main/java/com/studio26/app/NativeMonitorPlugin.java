package com.studio26.app;

import android.Manifest;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * The native "hear yourself" monitor (src/main/cpp/native_monitor.cpp), called from the site's
 * src/lib/live-monitor.ts whenever the page runs inside the app.
 */
@CapacitorPlugin(
    name = "NativeMonitor",
    permissions = { @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone") }
)
public class NativeMonitorPlugin extends Plugin {

    static {
        System.loadLibrary("native-monitor");
    }

    private static native boolean nativeStart(float gain);
    private static native void nativeStop();
    private static native void nativeSetGain(float gain);
    private static native double[] nativeInfo();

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
        if (nativeStart(gain)) call.resolve(info());
        else call.reject("Could not open the audio streams");
    }

    @PluginMethod
    public void stop(PluginCall call) {
        nativeStop();
        call.resolve();
    }

    @PluginMethod
    public void setGain(PluginCall call) {
        nativeSetGain(call.getFloat("gain", 0.28f));
        call.resolve();
    }

    @PluginMethod
    public void getInfo(PluginCall call) {
        call.resolve(info());
    }

    private JSObject info() {
        double[] v = nativeInfo();
        JSObject ret = new JSObject();
        ret.put("inputLatencyMs", v[0]);
        ret.put("outputLatencyMs", v[1]);
        ret.put("sampleRate", v[2]);
        ret.put("inputExclusive", v[3] == 1.0);
        ret.put("outputExclusive", v[4] == 1.0);
        return ret;
    }

    @Override
    protected void handleOnDestroy() {
        nativeStop();
    }
}
