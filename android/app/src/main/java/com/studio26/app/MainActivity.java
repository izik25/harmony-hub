package com.studio26.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeMonitorPlugin.class);
        registerPlugin(AppAuthPlugin.class);
        super.onCreate(savedInstanceState);
        handleSignIn(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleSignIn(intent);
    }

    /** studio26://auth?code=...: the end of a Google sign-in in the Chrome tab. The code is swapped
     * for a session inside the app's own WebView, so the app is signed in (not Chrome). */
    private void handleSignIn(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null || !"studio26".equals(data.getScheme()) || !"auth".equals(data.getHost())) return;
        String code = data.getQueryParameter("code");
        if (code == null || code.isEmpty()) return;
        String returnTo = data.getQueryParameter("returnTo");
        String server = getBridge().getConfig().getServerUrl();
        if (server == null) return;
        String url = Uri.parse(server).buildUpon()
            .path("/api/auth/app-exchange")
            .clearQuery()
            .appendQueryParameter("code", code)
            .appendQueryParameter("returnTo", returnTo == null ? "/" : returnTo)
            .build()
            .toString();
        getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(url));
        intent.setData(null);
    }
}
