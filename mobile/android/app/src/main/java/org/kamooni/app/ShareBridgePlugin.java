package org.kamooni.app;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * First-party Capacitor plugin receiving Android ACTION_SEND share intents
 * (links, text, and single images up to 10 MiB) with zero third-party plugins.
 */
@CapacitorPlugin(name = "ShareBridge")
public class ShareBridgePlugin extends Plugin {

    private static final int MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    private static final int READ_BUFFER_SIZE = 16 * 1024;
    private static final Set<String> ALLOWED_IMAGE_MIME_TYPES = new HashSet<>(
        Arrays.asList("image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif")
    );

    private volatile JSObject pendingShare;

    public void handleShareIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            return;
        }

        String mimeType = intent.getType();
        if (mimeType == null) {
            return;
        }

        String normalizedMime = mimeType.trim().toLowerCase();
        JSObject payload = new JSObject();
        boolean hasData = false;

        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        if (subject != null && !subject.trim().isEmpty()) {
            payload.put("title", subject.trim());
            hasData = true;
        }

        CharSequence sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (sharedText != null && sharedText.toString().trim().length() > 0) {
            payload.put("text", sharedText.toString().trim());
            hasData = true;
        }

        if (normalizedMime.startsWith("image/")) {
            Uri streamUri = getStreamUri(intent);
            if (streamUri != null) {
                JSObject imageObj = readBoundedImage(streamUri, normalizedMime);
                if (imageObj != null) {
                    payload.put("image", imageObj);
                    hasData = true;
                }
            }
        }

        if (!hasData) {
            return;
        }

        pendingShare = payload;
        notifyListeners("shareReceived", payload, true);
    }

    @PluginMethod
    public void getPendingShare(PluginCall call) {
        JSObject result = new JSObject();
        result.put("share", pendingShare);
        call.resolve(result);
    }

    @PluginMethod
    public void clearPendingShare(PluginCall call) {
        pendingShare = null;
        call.resolve();
    }

    @SuppressWarnings("deprecation")
    private Uri getStreamUri(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
        }
        return intent.getParcelableExtra(Intent.EXTRA_STREAM);
    }

    private JSObject readBoundedImage(Uri uri, String fallbackMime) {
        ContentResolver resolver = getContext().getContentResolver();
        String detectedMime = resolver.getType(uri);
        String resolvedMime = (detectedMime != null ? detectedMime : fallbackMime).trim().toLowerCase();
        if ("image/jpg".equals(resolvedMime)) {
            resolvedMime = "image/jpeg";
        }
        if (!ALLOWED_IMAGE_MIME_TYPES.contains(resolvedMime)) {
            return null;
        }

        byte[] bytes;
        try (InputStream input = resolver.openInputStream(uri)) {
            if (input == null) {
                return null;
            }
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[READ_BUFFER_SIZE];
            int total = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                total += read;
                if (total > MAX_IMAGE_BYTES) {
                    return null;
                }
                output.write(buffer, 0, read);
            }
            if (total == 0) {
                return null;
            }
            bytes = output.toByteArray();
        } catch (Exception ex) {
            return null;
        }

        String fileName = resolveFileName(resolver, uri, resolvedMime);
        JSObject image = new JSObject();
        image.put("name", fileName);
        image.put("mimeType", resolvedMime);
        image.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
        return image;
    }

    private String resolveFileName(ContentResolver resolver, Uri uri, String mimeType) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIndex >= 0) {
                    String name = cursor.getString(nameIndex);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall back to default filename below.
        }

        String ext = "jpg";
        if ("image/png".equals(mimeType)) {
            ext = "png";
        } else if ("image/webp".equals(mimeType)) {
            ext = "webp";
        } else if ("image/gif".equals(mimeType)) {
            ext = "gif";
        }
        return "shared-image." + ext;
    }
}
