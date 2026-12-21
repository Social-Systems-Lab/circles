import type { CapacitorConfig } from "@capacitor/cli";
import { KeyboardResize, KeyboardStyle } from "@capacitor/keyboard";

const DEFAULT_SERVER_URL = "https://kamooni.org";

function parseServerUrl(rawUrl: string | undefined): URL {
    const candidate = (rawUrl || DEFAULT_SERVER_URL).trim() || DEFAULT_SERVER_URL;
    let parsed: URL;

    try {
        parsed = new URL(candidate);
    } catch {
        throw new Error(`Invalid CAPACITOR_SERVER_URL: "${candidate}"`);
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`CAPACITOR_SERVER_URL must use http or https, got "${parsed.protocol}"`);
    }

    return parsed;
}

const serverUrl = parseServerUrl(process.env.CAPACITOR_SERVER_URL);
const allowCleartext = process.env.CAPACITOR_ALLOW_CLEARTEXT === "true";
const debugWebView = process.env.CAPACITOR_DEBUG === "true";

const allowNavigation = Array.from(
    new Set([serverUrl.hostname, "kamooni.org", "*.kamooni.org"]),
);

const config: CapacitorConfig = {
    appId: "org.kamooni.app",
    appName: "Kamooni",
    webDir: "www",
    server: {
        url: serverUrl.toString().replace(/\/$/, ""),
        errorPath: "offline.html",
        androidScheme: "https",
        cleartext: allowCleartext,
        allowNavigation,
    },
    android: {
        backgroundColor: "#fbfbfb",
        allowMixedContent: false,
        captureInput: true,
        webContentsDebuggingEnabled: debugWebView,
        appendUserAgent: "KamooniAndroidApp/1.0",
    },
    plugins: {
        SplashScreen: {
            launchShowDuration: 0,
            launchAutoHide: true,
            launchFadeOutDuration: 0,
            backgroundColor: "#346f4c",
            androidSplashResourceName: "splash",
            showSpinner: false,
        },
        StatusBar: {
            overlaysWebView: false,
            backgroundColor: "#346f4c",
            style: "DARK",
        },
        Keyboard: {
            resize: KeyboardResize.Body,
            style: KeyboardStyle.Default,
            resizeOnFullScreen: true,
        },
        PushNotifications: {
            presentationOptions: ["badge", "sound", "alert"],
        },
    },
};

export default config;
