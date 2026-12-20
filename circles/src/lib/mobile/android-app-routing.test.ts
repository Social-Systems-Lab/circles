import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ANDROID_APP_DEFAULT_FEED_PATH,
    ANDROID_APP_LOGIN_PATH,
    isKamooniAndroidUserAgent,
    resolveAndroidAppEntryRedirect,
} from "./android-app-routing";

const ANDROID_UA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 KamooniAndroidApp/1.0";
const BROWSER_UA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

describe("Android app entry routing", () => {
    it("detects the KamooniAndroidApp user-agent marker", () => {
        assert.equal(isKamooniAndroidUserAgent(ANDROID_UA), true);
        assert.equal(isKamooniAndroidUserAgent("kamooniandroidapp/2.1"), true);
        assert.equal(isKamooniAndroidUserAgent(BROWSER_UA), false);
        assert.equal(isKamooniAndroidUserAgent(null), false);
        assert.equal(isKamooniAndroidUserAgent(undefined), false);
    });

    it("redirects Android app GET / to /login when logged out and /foryou when logged in", () => {
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: false,
            }),
            ANDROID_APP_LOGIN_PATH,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: true,
            }),
            ANDROID_APP_DEFAULT_FEED_PATH,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "HEAD",
                userAgent: ANDROID_UA,
                isAuthenticated: false,
            }),
            ANDROID_APP_LOGIN_PATH,
        );
    });

    it("redirects authenticated Android app GET /login to /foryou and leaves logged-out /login alone", () => {
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/login",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: true,
            }),
            ANDROID_APP_DEFAULT_FEED_PATH,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/login",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: false,
            }),
            null,
        );
    });

    it("never intercepts POST requests, other routes, or normal browsers", () => {
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/login",
                method: "POST",
                userAgent: ANDROID_UA,
                isAuthenticated: true,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "POST",
                userAgent: ANDROID_UA,
                isAuthenticated: false,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/explore",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: true,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/chat/room1",
                method: "GET",
                userAgent: ANDROID_UA,
                isAuthenticated: false,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "GET",
                userAgent: BROWSER_UA,
                isAuthenticated: false,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/",
                method: "GET",
                userAgent: BROWSER_UA,
                isAuthenticated: true,
            }),
            null,
        );
        assert.equal(
            resolveAndroidAppEntryRedirect({
                pathname: "/login",
                method: "GET",
                userAgent: BROWSER_UA,
                isAuthenticated: true,
            }),
            null,
        );
    });
});
