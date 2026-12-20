package org.kamooni.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import androidx.core.content.ContextCompat;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {

    private static final long SPLASH_DISPLAY_DURATION_MS = 1500L;
    private static final long SPLASH_FADE_DURATION_MS = 300L;
    private static final float SPLASH_LOGO_SIZE_DP = 220f;

    private final Handler splashHandler = new Handler(Looper.getMainLooper());
    private FrameLayout splashOverlay;
    private Runnable dismissSplashRunnable;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(ShareBridgePlugin.class);
        super.onCreate(savedInstanceState);
        createNotificationChannels();
        dispatchShareIntent(getIntent());
        showNativeSplashOverlay();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        dispatchShareIntent(intent);
    }

    private void dispatchShareIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            return;
        }
        if (bridge == null) {
            return;
        }
        PluginHandle handle = bridge.getPlugin("ShareBridge");
        if (handle != null && handle.getInstance() instanceof ShareBridgePlugin) {
            ((ShareBridgePlugin) handle.getInstance()).handleShareIntent(intent);
        }
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }

        registerChannel(
            manager,
            "kamooni_messages",
            "Messages & mentions",
            "Direct messages and chat mentions",
            NotificationManager.IMPORTANCE_HIGH
        );
        registerChannel(
            manager,
            "kamooni_events",
            "Events & invitations",
            "Event invitations, updates, and cancellations",
            NotificationManager.IMPORTANCE_HIGH
        );
        registerChannel(
            manager,
            "kamooni_tasks",
            "Tasks & shifts",
            "Task assignments, verification updates, and shift confirmations",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        registerChannel(
            manager,
            "kamooni_community",
            "Circles & discussions",
            "Circle invites, comments, replies, proposals, issues, and goals",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        registerChannel(
            manager,
            "kamooni_account",
            "Account & verification",
            "Account verification status and admin updates",
            NotificationManager.IMPORTANCE_HIGH
        );
    }

    private void registerChannel(
        NotificationManager manager,
        String id,
        String name,
        String description,
        int importance
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(id, name, importance);
        channel.setDescription(description);
        channel.setShowBadge(true);
        manager.createNotificationChannel(channel);
    }

    private void showNativeSplashOverlay() {
        ViewGroup contentRoot = findViewById(android.R.id.content);
        if (contentRoot == null) {
            return;
        }

        splashOverlay = new FrameLayout(this);
        splashOverlay.setBackgroundColor(ContextCompat.getColor(this, R.color.splashBackground));
        splashOverlay.setClickable(true);
        splashOverlay.setFocusable(true);

        int logoSizePx = Math.round(
            TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                SPLASH_LOGO_SIZE_DP,
                getResources().getDisplayMetrics()
            )
        );

        ImageView logoView = new ImageView(this);
        logoView.setImageResource(R.drawable.splash_icon);
        logoView.setScaleType(ImageView.ScaleType.FIT_CENTER);

        FrameLayout.LayoutParams logoParams = new FrameLayout.LayoutParams(logoSizePx, logoSizePx, Gravity.CENTER);
        splashOverlay.addView(logoView, logoParams);

        FrameLayout.LayoutParams overlayParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        );
        contentRoot.addView(splashOverlay, overlayParams);

        dismissSplashRunnable = () -> {
            if (splashOverlay == null || isFinishing() || isDestroyed()) {
                return;
            }

            final FrameLayout overlayToRemove = splashOverlay;
            overlayToRemove
                .animate()
                .alpha(0f)
                .setDuration(SPLASH_FADE_DURATION_MS)
                .withEndAction(() -> {
                    ViewGroup parent = (ViewGroup) overlayToRemove.getParent();
                    if (parent != null) {
                        parent.removeView(overlayToRemove);
                    }
                    if (splashOverlay == overlayToRemove) {
                        splashOverlay = null;
                    }
                })
                .start();
        };

        splashHandler.postDelayed(dismissSplashRunnable, SPLASH_DISPLAY_DURATION_MS);
    }

    @Override
    public void onDestroy() {
        if (dismissSplashRunnable != null) {
            splashHandler.removeCallbacks(dismissSplashRunnable);
            dismissSplashRunnable = null;
        }
        if (splashOverlay != null) {
            splashOverlay.animate().cancel();
            ViewGroup parent = (ViewGroup) splashOverlay.getParent();
            if (parent != null) {
                parent.removeView(splashOverlay);
            }
            splashOverlay = null;
        }
        super.onDestroy();
    }
}
