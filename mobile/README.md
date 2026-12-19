# Kamooni Android App (`mobile/`)

This folder holds the **Capacitor 8** Android shell that wraps the live Kamooni web application (`https://kamooni.org`).

- **App ID:** `org.kamooni.app`
- **App Name:** `Kamooni`
- **Min Android Version:** Android 7.0 (API 24)
- **Target / Compile SDK:** API 36 (Gradle 8.14.3, Java 21)

You do **not** need Java or Android Studio installed on your Windows PC. Debug `.apk` files are built in the cloud via GitHub Actions.

---

## 1. How to Build and Download a Test `.apk` (GitHub Actions)

1. Open your repository on GitHub in a browser.
2. Click the **Actions** tab at the top.
3. On the left sidebar, click **Android APK Build**.
4. Click **Run workflow** (on the right):
   - **Branch:** select `feat/android-capacitor-shell` (or `main` once merged).
   - **server_url:** leave as `https://kamooni.org` (or paste a staging URL to test staging).
   - **debug_webview:** leave `false` for normal phone testing (set `true` only if debugging with Chrome DevTools).
5. Click the green **Run workflow** button and wait ~3–5 minutes for it to turn green.
6. Click into the finished workflow run, scroll to **Artifacts**, and download **`kamooni-android-debug-apk`**.
7. Unzip the downloaded file to get **`app-debug.apk`**.

---

## 2. How to Install `app-debug.apk` on Your Android Phone

1. Transfer `app-debug.apk` to your Android phone (Google Drive, email, WhatsApp to yourself, or USB cable).
2. Tap `app-debug.apk` on your phone.
3. If Android asks, tap **Settings** and allow **Install unknown apps** for the app you opened it from (e.g. Files or Chrome).
4. Tap **Install**, then **Open**.

---

## 3. Phase 1 Manual Test Checklist

Test each item on your Android phone:

- [ ] **Splash screen & launch:** Green Kamooni splash screen appears cleanly, then loads `kamooni.org` with no browser bar.
- [ ] **Status bar & keyboard:** Top status bar matches `#346f4c` green (no text hidden behind the clock/notch). Opening a chat input pushes the message box above the keyboard.
- [ ] **Login & navigation:** Sign in, browse circles, explore, and chat; confirm the "Install app" web banner does **not** appear inside the Android app.
- [ ] **Camera & photo upload:** Upload a profile picture, post image, or chat photo and verify both camera and gallery picker work.
- [ ] **Location:** Open the Explore map and verify Android prompts for location permission cleanly.
- [ ] **Back button:**
  - Opening a modal/dialog and pressing Android Back closes the modal (does not leave the page).
  - On a nested page, Back returns to the previous page.
  - On the home screen, Back minimizes the app instead of crashing.
- [ ] **Offline screen:** Turn on Airplane Mode, restart/reload the app, and verify the branded **"You're offline"** screen appears with a working **Try again** button (turn Airplane Mode off to reconnect automatically).

---

## 4. What Comes Next

- **Phase 2:** Native Firebase Cloud Messaging (FCM) push notifications with separate Android notification channels (`messages`, `events`, `tasks`, `community`, `account`), notification badges/grouping, and post-signup/login *"Enable Notifications"* prompt.
- **Phase 3:** Android Share Menu support (share links, text, and images from WhatsApp/Chrome/Gallery into Kamooni via `/share`).
- **Phase 4:** Verified App Links (`/.well-known/assetlinks.json`), release upload keystore, and signed `.aab` bundle for Google Play.

---

## Local Commands (Optional — Only Needed When Editing `mobile/`)

On Windows PowerShell (use `npm.cmd` / `npx.cmd` if `.ps1` scripts are blocked):

```powershell
Set-Location mobile
npm.cmd run check:config
npx.cmd cap sync android
```

To regenerate Android icons and splash screens from `mobile/assets/`:

```powershell
Set-Location mobile
npm.cmd run assets:generate
```
