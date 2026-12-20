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

## 5. What Comes Next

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
