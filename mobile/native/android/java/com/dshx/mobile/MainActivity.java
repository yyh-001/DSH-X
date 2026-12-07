package com.dshx.mobile;

import android.content.ComponentCallbacks2;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.animation.DecelerateInterpolator;
import android.webkit.WebView;
import android.window.SplashScreenView;
import androidx.annotation.RequiresApi;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String STATE_PREFS_NAME = "dshx_mobile_state";
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(DshxNativePlugin.class);
        super.onCreate(savedInstanceState);
        // Android 12+ 安装柔和淡出退场动画，避免系统启动画面生硬闪切。
        installSplashExitAnimation();
        // 首帧即对齐系统深浅色，避免 WebView CSS 尚未绘制时闪出白色画布。
        applyLaunchWindowColors();
        // 用 Application 的生命周期回调统计前后台，避免覆写 BridgeActivity 的 onStart/onStop。
        NoticeSyncService.ensureLifecycleTracking(this);
        // 显式路由冷启动通知意图（幂等消费 EXTRA_FROM_NOTIFICATION，不依赖父类是否触发 onNewIntent）。
        routeNotificationInstanceIfNeeded(getIntent());
    }

    private void installSplashExitAnimation() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return;
        }
        try {
            Api31Splash.install(this);
        } catch (Throwable ignored) {
            // 极少数定制系统 SplashScreen 异常时安全降级为系统默认退场，不阻塞启动。
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private static final class Api31Splash {
        static void install(MainActivity activity) {
            activity.getSplashScreen().setOnExitAnimationListener(Api31Splash::animateExit);
        }

        private static void animateExit(SplashScreenView splashView) {
            if (splashView == null) {
                return;
            }
            final AtomicBoolean removed = new AtomicBoolean(false);
            final Runnable removeOnce = () -> {
                if (removed.compareAndSet(false, true)) {
                    try {
                        splashView.remove();
                    } catch (Throwable ignored) {
                    }
                }
            };
            try {
                DecelerateInterpolator interpolator = new DecelerateInterpolator();
                View iconView = splashView.getIconView();
                if (iconView != null) {
                    iconView.animate()
                        .alpha(0f)
                        .scaleX(1.06f)
                        .scaleY(1.06f)
                        .setDuration(200L)
                        .setInterpolator(interpolator)
                        .start();
                }
                splashView.postDelayed(removeOnce, 450L);
                splashView.animate()
                    .alpha(0f)
                    .setDuration(220L)
                    .setInterpolator(interpolator)
                    .withEndAction(() -> {
                        splashView.removeCallbacks(removeOnce);
                        removeOnce.run();
                    })
                    .start();
            } catch (Throwable ignored) {
                removeOnce.run();
            }
        }
    }

    void applyLaunchWindowColors() {
        boolean isNight = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
        String themePreset = "";

        // 读取持久化的非敏感外观偏好，使冷启动第 0 毫秒的窗口底色、状态栏、导航栏与 WebView 背景即匹配用户主题。
        try {
            SharedPreferences prefs = getApplicationContext()
                .getSharedPreferences(STATE_PREFS_NAME, MODE_PRIVATE);
            String rawAppearance = safeTrim(prefs.getString("appearanceJson", ""));
            if (!rawAppearance.isEmpty()) {
                JSONObject appearance = new JSONObject(rawAppearance);
                String themeMode = safeTrim(appearance.optString("theme", "")).toLowerCase(Locale.ROOT);
                if ("dark".equals(themeMode)) {
                    isNight = true;
                } else if ("light".equals(themeMode)) {
                    isNight = false;
                }
                themePreset = safeTrim(appearance.optString("themePreset", "")).toLowerCase(Locale.ROOT);
            }
        } catch (Exception ignored) {
            // 外观配置异常时回退系统深浅色默认值，避免影响冷启动。
        }

        int defaultBg = isNight ? Color.parseColor("#0F1014") : Color.parseColor("#F4F6FB");
        int bgColor = DshWebViewActivity.resolveThemeBgColor(themePreset, isNight, defaultBg);

        Window window = getWindow();
        if (window != null) {
            window.getDecorView().setBackgroundColor(bgColor);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                window.setStatusBarColor(bgColor);
                window.setNavigationBarColor(bgColor);
            }
            WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(window, window.getDecorView());
            controller.setAppearanceLightStatusBars(!isNight);
            controller.setAppearanceLightNavigationBars(!isNight);
        }

        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.setBackgroundColor(bgColor);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        if (intent != null) {
            setIntent(intent);
        }
        super.onNewIntent(intent);
        routeNotificationInstanceIfNeeded(intent);
    }

    /**
     * 若通知意图经由 MainActivity 拉起且携带完整实例目标，直接转交 DshWebViewActivity 落地到目标实例；
     * 未指定实例时留在控制台，由 DshxNativePlugin.handleOnNewIntent 将 hostId 透传给前端切回对应主机。
     */
    private void routeNotificationInstanceIfNeeded(Intent intent) {
        if (intent == null || !intent.getBooleanExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION, false)) {
            return;
        }
        String origin = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_ORIGIN));
        String instanceKey = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY));
        String hostId = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_HOST_ID));
        String hostName = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_HOST_NAME));
        String title = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_TITLE));
        String token = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_TOKEN));

        // 消费一次性通知标记，避免屏幕旋转或 Activity 重建时重复跳转。
        intent.removeExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION);
        if (instanceKey.isEmpty() || origin.isEmpty()) {
            return;
        }
        if (token.isEmpty() && !hostId.isEmpty()) {
            token = safeTrim(new SecureTokenStore(this).getToken(hostId));
        }
        if (token.isEmpty()) {
            return;
        }
        intent.removeExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY);
        Intent webIntent = new Intent(this, DshWebViewActivity.class);
        webIntent.putExtra(DshWebViewActivity.EXTRA_HOST_ID, hostId);
        webIntent.putExtra(DshWebViewActivity.EXTRA_HOST_NAME, hostName);
        webIntent.putExtra(DshWebViewActivity.EXTRA_ORIGIN, origin);
        webIntent.putExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY, instanceKey);
        webIntent.putExtra(DshWebViewActivity.EXTRA_TOKEN, token);
        webIntent.putExtra(DshWebViewActivity.EXTRA_TITLE, title);
        webIntent.putExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION, true);
        webIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        startActivity(webIntent);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND
            || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW
            || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL) {
            DshWebViewActivity.clearRetainedWebView();
        }
    }

    @Override
    public void onLowMemory() {
        super.onLowMemory();
        DshWebViewActivity.clearRetainedWebView();
    }

    private static String safeTrim(String value) {
        return value == null ? "" : value.trim();
    }
}
