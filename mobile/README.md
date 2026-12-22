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

## 4. Phase 2 — Firebase Cloud Messaging (FCM) Setup

Native Android push notifications are wired and stay safely disabled until you add your Firebase credentials.

### Step A: Create a free Firebase project & Android app
1. Go to [console.firebase.google.com](https://console.firebase.google.com) and create a project (free Spark plan covers FCM).
2. Add an **Android app** with package name **`org.kamooni.app`**.
3. Download **`google-services.json`**. *(Never commit this file to git.)*
4. Go to **Project Settings → Service accounts → Generate new private key** to download the service account `.json`. *(Never commit this file to git.)*

### Step B: Add `google-services.json` to GitHub Actions Secrets
Run this one-liner in **Windows PowerShell** (replace the path with where you saved `google-services.json`) to copy the base64 value to your clipboard:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\Downloads\google-services.json")) | Set-Clipboard
```

Then in GitHub → **Settings → Secrets and variables → Actions → New repository secret**:
- **Name:** `FIREBASE_GOOGLE_SERVICES_JSON_BASE64`
- **Value:** paste from clipboard

### Step C: Enable FCM on Staging / Production Server `.env`
Add these values to the server `.env` (keep `FCM_PUSH_ENABLED=false` until ready to test):

```env
FCM_PUSH_ENABLED=true
FCM_PUSH_DISPATCH_ENABLED=true
FIREBASE_PROJECT_ID=your-firebase-project-id
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-firebase-project-id.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

*(Or provide the full JSON or base64 string in `FIREBASE_SERVICE_ACCOUNT_JSON` instead of the 3 individual fields.)*

### Step D: Phase 2 Notification Channels Created on Android
- `kamooni_messages` — **Messages & mentions** (High importance, badge enabled)
- `kamooni_events` — **Events & invitations** (High importance, badge enabled)
- `kamooni_tasks` — **Tasks & shifts** (Default importance, badge enabled)
- `kamooni_community` — **Circles & discussions** (Default importance, badge enabled)
- `kamooni_account` — **Account & verification** (High importance, badge enabled)

### Phase 2 Test Checklist
- [ ] Sign in on the Android app → friendly **"Stay updated on Kamooni"** prompt appears after login.
- [ ] Tap **Enable notifications** → Android permission dialog appears; granting saves the device token.
- [ ] Account Settings → **Push Notifications** shows active Android device and **Send test** button.
- [ ] Sending a test or real notification delivers to the phone with Kamooni's monochrome icon, `#346f4c` accent, right Android channel, and badge count.
- [ ] Tapping a notification opens the right page inside Kamooni and clears delivered notifications.
- [ ] Signing out revokes the Android device token so the next user on the same phone never receives old notifications.

---

## 5. Phase 3 — WhatsApp-Style "Share to Kamooni"

Kamooni appears directly in Android's native **Share** menu for links, text, and single images (up to 10 MB) from WhatsApp, Chrome, Gallery, YouTube, and other apps (plus installed Android PWAs via `manifest.webmanifest` `share_target`).

### Phase 3 Test Checklist
- [ ] Share a web link from Chrome → select **Kamooni** → `/share` opens pre-filled with title & link.
- [ ] Share a photo from Gallery or WhatsApp → select **Kamooni** → image preview appears.
- [ ] Choose **Send to Chat**, pick a conversation, tap **Send** → arrives in chat with attachment.
- [ ] Choose **Publish Post**, pick a circle (or your feed), tap **Publish Post** → appears on `/foryou`.

---

## 6. Phase 4 — Verified App Links & Signed Release (`.aab` & `.apk`)

### A. Generate an Android Upload Keystore (once)
Run in a terminal with Java `keytool` (save a safe offline backup of `kamooni-upload.jks` and the passwords!):

```bash
keytool -genkey -v -keystore kamooni-upload.jks -alias kamooni-upload -keyalg RSA -keysize 2048 -validity 10000
```

Encode it to base64 in **Windows PowerShell**:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("kamooni-upload.jks")) | Set-Clipboard
```

Add these 4 **GitHub Repository Secrets** (**Settings → Secrets and variables → Actions**):
- `ANDROID_KEYSTORE_BASE64` — pasted base64 keystore string
- `ANDROID_KEYSTORE_PASSWORD` — keystore password
- `ANDROID_KEY_ALIAS` — `kamooni-upload`
- `ANDROID_KEY_PASSWORD` — key password

### B. Build the Signed Release `.aab` and `.apk`
1. Open **GitHub → Actions → Android Release (AAB & APK)**.
2. Click **Run workflow** and enter `version_name` (e.g. `1.0.0`) and `version_code` (must increase each release: `1`, `2`, `3`...).
3. Download **`kamooni-android-release-apk`** (`app-release.apk`) to share with direct beta testers so future releases upgrade seamlessly without uninstalling.
4. Download **`kamooni-android-release-aab`** (`app-release.aab`) to upload to **Google Play Console**.

> **Seamless beta APK → Google Play upgrades:** Keep `kamooni-upload.jks` backed up safely outside git. When creating the app in **Google Play Console → Play App Signing**, choose **"Export and upload a key from Java keystore"** (PEPK import) to upload this same key as the app signing key so beta APK testers can upgrade directly via Google Play without uninstalling.

### C. Enable Verified App Links (`/.well-known/assetlinks.json`)
Once your app is registered in **Google Play Console → Setup → App signing**, copy the **SHA-256 certificate fingerprint** and add it to server `.env`:

```env
ANDROID_APP_LINK_PACKAGE_NAME=org.kamooni.app
ANDROID_APP_LINK_SHA256_FINGERPRINTS=AA:BB:CC:...
```

Verify with:

```bash
curl -sS https://kamooni.org/.well-known/assetlinks.json
```

### D. Firebase Service Account JSON Base64 One-Liner (Windows PowerShell)
To avoid escaping newlines in `FIREBASE_PRIVATE_KEY`, encode the downloaded Firebase service account `.json` and store it in server `.env` as `FIREBASE_SERVICE_ACCOUNT_JSON`:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\Downloads\kamooni-app-firebase-adminsdk-*.json")) | Set-Clipboard
```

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
