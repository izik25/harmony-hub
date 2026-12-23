package com.studio26.app;

import android.content.Intent;
import android.net.Uri;
import androidx.browser.customtabs.CustomTabsIntent;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Google sign-in for the app. Google refuses to sign in inside an app's WebView, so the site's
 * "Continue with Google" opens here in a Chrome tab instead; the server ends that flow by sending
 * Chrome back to studio26://auth with a one-time code, which MainActivity swaps for a session
 * inside the app (src/server.ts appSignInHandoff / handleAppSignInExchange).
 */
@CapacitorPlugin(name = "AppAuth")
public class AppAuthPlugin extends Plugin {

    @PluginMethod
    public void openSignIn(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) {
            call.reject("Bad url");
            return;
        }
        Uri uri = Uri.parse(url);
        try {
            new CustomTabsIntent.Builder().build().launchUrl(getActivity(), uri);
        } catch (Exception e) {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
        }
        call.resolve();
    }
}
