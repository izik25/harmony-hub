import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The Android app is a shell around the live site: it loads production directly, so every web
 * change ships to the app with a normal deploy, no app update. What the app adds is native code
 * the browser can't reach, starting with the "hear yourself" monitor (android/app/src/main/cpp),
 * which runs the mic to the headphones through Oboe/AAudio instead of Chrome's Web Audio.
 * native-shell/ is only the offline fallback page.
 */
const config: CapacitorConfig = {
  appId: "com.studio26.app",
  appName: "Studio26",
  webDir: "native-shell",
  backgroundColor: "#030303",
  server: {
    url: "https://harmony-hub-olive.vercel.app",
    androidScheme: "https",
  },
  android: {
    // Media is served from Vercel Blob and the site over https only.
    allowMixedContent: false,
  },
  plugins: {
    // Light status-bar icons over the site's black.
    SystemBars: { style: "DARK" },
  },
};

export default config;
