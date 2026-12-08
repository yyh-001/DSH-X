package com.dshx.mobile;

import android.Manifest;
import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.app.DownloadManager;
import android.content.ComponentCallbacks2;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.Window;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 原版 DSH Web 界面承载页：
 * 1. 携带 Bearer Token 请求 `POST /_dshx/api/session/bootstrap` 为当前链路种下 HttpOnly Cookie
 *    （遇 `< 0.2.1` 旧版内核返回 HTTP 404 时自动回落写入同源 `dsh-x-device` Cookie），
 *    并通过进程内预热缓存跳过重复握手 RTT，再加载 `/_dshx/open/<instanceKey>` 进入原版 DSH；
 * 2. 顶部内置 42dp 原生控制台条（一键返回控制台、实时连接状态点与实例标题、快捷刷新），
 *    无需系统悬浮窗权限且不遮挡页面输入区；
 * 3. 支持瞬断自动重试与网络恢复自动重连。
 */
public class DshWebViewActivity extends AppCompatActivity {
    public static final String EXTRA_ORIGIN = "origin";
    public static final String EXTRA_INSTANCE_KEY = "instanceKey";
    public static final String EXTRA_TOKEN = "token";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_DARK_THEME = "darkTheme";
    public static final String EXTRA_HOST_ID = "hostId";
    public static final String EXTRA_HOST_NAME = "hostName";
    public static final String EXTRA_FROM_NOTIFICATION = "fromNotification";
    public static final String EXTRA_THEME_PRESET = "themePreset";
    public static final String EXTRA_BG_COLOR = "bgColor";
    public static final String EXTRA_BAR_COLOR = "barBgColor";
    public static final String EXTRA_ACCENT_COLOR = "accentColor";
    public static final String EXTRA_TARGET_PATH = "targetPath";
    public static final String CONSOLE_APP_PATH = "/_dshx/app/";
    public static final String CONSOLE_INSTANCE_SENTINEL = "__console__";

    static final String STATE_PREFS_NAME = "dshx_mobile_state";
    static final String DEFAULT_THEME_PRESET = "ocean";

    private static final String NATIVE_UA_MARKER = "DSHXNativeApp/1";

    /** 与桌面端 `src/public/theme.css` 1:1 对齐的 6 套色彩主题 × 明暗双模式色板。 */
    static final class ThemePalette {
        final int bg;
        final int barBg;
        final int card;
        final int pillBg;
        final int text;
        final int muted;
        final int divider;
        final int accent;
        final int accentFg;

        ThemePalette(
            String bgHex,
            String barBgHex,
            String cardHex,
            String pillBgHex,
            String textHex,
            String mutedHex,
            String dividerHex,
            String accentHex,
            String accentFgHex
        ) {
            this.bg = Color.parseColor(bgHex);
            this.barBg = Color.parseColor(barBgHex);
            this.card = Color.parseColor(cardHex);
            this.pillBg = Color.parseColor(pillBgHex);
            this.text = Color.parseColor(textHex);
            this.muted = Color.parseColor(mutedHex);
            this.divider = Color.parseColor(dividerHex);
            this.accent = Color.parseColor(accentHex);
            this.accentFg = Color.parseColor(accentFgHex);
        }
    }

    /** 严格校验 `#RRGGBB` 十六进制颜色，任何非法/空字符串均安全回落而不抛异常。 */
    public static int parseHexColorOrDefault(@Nullable String hex, int fallback) {
        if (hex == null) {
            return fallback;
        }
        String clean = hex.trim();
        if (clean.length() != 7 || clean.charAt(0) != '#') {
            return fallback;
        }
        for (int i = 1; i < 7; i++) {
            char c = clean.charAt(i);
            boolean isHex = (c >= '0' && c <= '9')
                || (c >= 'a' && c <= 'f')
                || (c >= 'A' && c <= 'F');
            if (!isHex) {
                return fallback;
            }
        }
        try {
            return Color.parseColor(clean);
        } catch (IllegalArgumentException ignored) {
            return fallback;
        }
    }

    static String normalizeThemePreset(@Nullable String raw) {
        String clean = safeTrim(raw).toLowerCase(Locale.ROOT);
        switch (clean) {
            case "ocean":
            case "graphite":
            case "sakura":
            case "forest":
            case "amber":
            case "violet":
                return clean;
            default:
                return DEFAULT_THEME_PRESET;
        }
    }

    static boolean isKnownThemePreset(@Nullable String raw) {
        String clean = safeTrim(raw).toLowerCase(Locale.ROOT);
        switch (clean) {
            case "ocean":
            case "graphite":
            case "sakura":
            case "forest":
            case "amber":
            case "violet":
                return true;
            default:
                return false;
        }
    }

    static int resolveThemeBgColor(@Nullable String preset, boolean dark, int fallbackBg) {
        if (!isKnownThemePreset(preset)) {
            return fallbackBg;
        }
        return resolveThemePalette(preset, dark).bg;
    }

    static ThemePalette resolveThemePalette(@Nullable String preset, boolean dark) {
        String key = normalizeThemePreset(preset);
        if (dark) {
            switch (key) {
                case "graphite":
                    return new ThemePalette(
                        "#121316", "#17181C", "#1C1D22", "#24262C",
                        "#F3F4F6", "#9A9DA8", "#32343D", "#E9EAEE", "#121316"
                    );
                case "sakura":
                    return new ThemePalette(
                        "#1A1218", "#221720", "#261B24", "#31232E",
                        "#F9EFF4", "#BDA0B1", "#473243", "#F07FA1", "#240A14"
                    );
                case "forest":
                    return new ThemePalette(
                        "#0F1915", "#14221C", "#172720", "#1F332A",
                        "#EAF6F0", "#93B3A4", "#2C453A", "#4AD295", "#071E14"
                    );
                case "amber":
                    return new ThemePalette(
                        "#181410", "#211B15", "#251E18", "#30271F",
                        "#F7EFE5", "#B9A690", "#473A2D", "#F0AB4C", "#211304"
                    );
                case "violet":
                    return new ThemePalette(
                        "#121020", "#18152B", "#1D1A33", "#262242",
                        "#F1EFFC", "#A49CC4", "#36305C", "#A78BFA", "#120A2E"
                    );
                case "ocean":
                default:
                    return new ThemePalette(
                        "#0F1624", "#141D2E", "#172236", "#1E2C45",
                        "#EDF3FC", "#93A7C7", "#2A3B58", "#5B9DFF", "#081224"
                    );
            }
        }
        switch (key) {
            case "graphite":
                return new ThemePalette(
                    "#F3F4F6", "#FFFFFF", "#FFFFFF", "#EAECF0",
                    "#111318", "#616773", "#DCDFE5", "#18191E", "#FFFFFF"
                );
            case "sakura":
                return new ThemePalette(
                    "#FBF3F5", "#FFFDFE", "#FFFDFE", "#F5E9EC",
                    "#2E1922", "#7F5E6C", "#ECD7DE", "#C9466D", "#FFFFFF"
                );
            case "forest":
                return new ThemePalette(
                    "#EFF6F2", "#FCFEFD", "#FCFEFD", "#E4EFE9",
                    "#13281F", "#537163", "#CFE2D7", "#1D7F57", "#FFFFFF"
                );
            case "amber":
                return new ThemePalette(
                    "#F8F3EA", "#FFFDF9", "#FFFDF9", "#F0E8DA",
                    "#2A1F12", "#78644D", "#E4D7C2", "#A65A0E", "#FFFFFF"
                );
            case "violet":
                return new ThemePalette(
                    "#F3F0FC", "#FDFCFF", "#FDFCFF", "#EAE5F8",
                    "#1F1738", "#685E8A", "#DDD5F2", "#6D4AFF", "#FFFFFF"
                );
            case "ocean":
            default:
                return new ThemePalette(
                    "#EEF3FD", "#FFFFFF", "#FFFFFF", "#E5EDF9",
                    "#15223B", "#5D7090", "#D6E1F5", "#2F66DF", "#FFFFFF"
                );
        }
    }

    private static boolean isDarkColor(int color) {
        double r = Color.red(color) / 255.0;
        double g = Color.green(color) / 255.0;
        double b = Color.blue(color) / 255.0;
        double luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return luminance < 0.5;
    }

    private static final int ICON_CHEVRON_LEFT = 1;
    private static final int ICON_RELOAD = 2;
    private static final int ICON_CHEVRON_DOWN = 3;
    private static final int ICON_ALERT = 7;

    private static final int STATUS_LOADING = 0;
    private static final int STATUS_READY = 1;
    private static final int STATUS_ERROR = 2;

    private static final int ERROR_NETWORK_CHANGED = -21;
    private static final long TRANSIENT_RETRY_DELAY_MS = 700L;
    private static final int PREWARM_CONNECT_TIMEOUT_MS = 3_000;
    private static final int PREWARM_READ_TIMEOUT_MS = 5_000;
    private static final int SWITCHER_CONNECT_TIMEOUT_MS = 3_000;
    private static final int SWITCHER_READ_TIMEOUT_MS = 5_000;
    private static final int MAX_DRAIN_BYTES = 64 * 1024;
    private static final long WARM_SESSION_TTL_MS = 10L * 60L * 1000L;
    private static final long WARM_SESSION_REFRESH_MS = 5L * 60L * 1000L;
    private static final int MAX_WARM_SESSIONS = 32;
    private static final long RETAINED_INSTANCE_TTL_MS = 3L * 60L * 1000L;
    private static final ConcurrentHashMap<String, Long> WARM_SESSIONS = new ConcurrentHashMap<>();
    private static final AtomicInteger RETAINED_CLEAR_GEN = new AtomicInteger(0);
    private static WebView WARM_WEBVIEW;
    private static int WARM_WEBVIEW_GEN = 0;

    private static final class RetainedInstance {
        final WebView webView;
        final String origin;
        final String instanceKey;
        final String tokenHash;
        final long savedAtMs;
        final int clearGen;

        RetainedInstance(
            WebView webView,
            String origin,
            String instanceKey,
            String tokenHash,
            long savedAtMs,
            int clearGen
        ) {
            this.webView = webView;
            this.origin = origin;
            this.instanceKey = instanceKey;
            this.tokenHash = tokenHash;
            this.savedAtMs = savedAtMs;
            this.clearGen = clearGen;
        }
    }

    private static RetainedInstance RETAINED_INSTANCE;

    private static final class SwitcherInstanceItem {
        final String key;
        final String title;
        final String subtitle;
        final boolean ready;

        SwitcherInstanceItem(String key, String title, String subtitle, boolean ready) {
            this.key = key;
            this.title = title;
            this.subtitle = subtitle;
            this.ready = ready;
        }
    }

    /** 24×24 几何矢量绘制图标，避免各机型的 Unicode 字体基线歪斜与锯齿。 */
    private static final class VectorIconView extends View {
        private final int kind;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path path = new Path();
        private final RectF arcRect = new RectF();
        private float strokeDp = 1.9f;

        VectorIconView(Context context, int kind, int color, float strokeDp) {
            super(context);
            this.kind = kind;
            this.strokeDp = strokeDp;
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
            paint.setColor(color);
            fillPaint.setStyle(Paint.Style.FILL);
            fillPaint.setColor(color);
        }

        void setIconColor(int color) {
            paint.setColor(color);
            fillPaint.setColor(color);
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float w = getWidth();
            float h = getHeight();
            if (w <= 0 || h <= 0) {
                return;
            }
            float s = Math.min(w, h) / 24f;
            float ox = (w - 24f * s) * 0.5f;
            float oy = (h - 24f * s) * 0.5f;
            paint.setStrokeWidth(strokeDp * getResources().getDisplayMetrics().density * 0.85f);

            canvas.save();
            canvas.translate(ox, oy);
            path.reset();

            switch (kind) {
                case ICON_CHEVRON_LEFT:
                    path.moveTo(15f * s, 5.5f * s);
                    path.lineTo(8.5f * s, 12f * s);
                    path.lineTo(15f * s, 18.5f * s);
                    canvas.drawPath(path, paint);
                    break;
                case ICON_RELOAD: {
                    float r = 7.15f * s;
                    arcRect.set(12f * s - r, 12f * s - r, 12f * s + r, 12f * s + r);
                    canvas.drawArc(arcRect, 25f, 297f, false, paint);
                    path.moveTo(17.8f * s, 4.0f * s);
                    path.lineTo(17.8f * s, 7.8f * s);
                    path.lineTo(14.0f * s, 7.8f * s);
                    canvas.drawPath(path, paint);
                    break;
                }
                case ICON_CHEVRON_DOWN:
                    path.moveTo(6.5f * s, 9.5f * s);
                    path.lineTo(12f * s, 15f * s);
                    path.lineTo(17.5f * s, 9.5f * s);
                    canvas.drawPath(path, paint);
                    break;
                case ICON_ALERT:
                    canvas.drawCircle(12f * s, 12f * s, 9f * s, paint);
                    path.moveTo(12f * s, 8f * s);
                    path.lineTo(12f * s, 12.8f * s);
                    canvas.drawPath(path, paint);
                    canvas.drawCircle(12f * s, 16.2f * s, 1.15f * s, fillPaint);
                    break;
                default:
                    break;
            }
            canvas.restore();
        }
    }

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicInteger loadGeneration = new AtomicInteger(0);

    private LinearLayout root;
    private LinearLayout consoleBarContainer;
    private LinearLayout consoleBarRow;
    private View consoleBarDivider;
    private LinearLayout consoleBackBtn;
    private VectorIconView consoleBackIcon;
    private TextView consoleBackLabel;
    private LinearLayout headerTitleWrap;
    private View headerStatusDot;
    private TextView headerTitleView;
    private VectorIconView headerChevronIcon;
    private FrameLayout consoleReloadBtn;
    private VectorIconView consoleReloadIcon;
    private int headerStatusState = STATUS_LOADING;
    private boolean switcherLoading = false;
    private AlertDialog instanceSwitcherDialog;

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout loadingOverlay;
    private FrameLayout loadingBrandWrap;
    private View loadingBrandHalo;
    private FrameLayout loadingBrandBadge;
    private TextView loadingBrandText;
    private ObjectAnimator loadingBrandAnimator;
    private ProgressBar loadingSpinner;
    private TextView loadingTitleView;
    private TextView loadingSubtitleView;
    private TextView loadingBackBtn;
    private LinearLayout errorOverlay;
    private LinearLayout errorCard;
    private FrameLayout errorBadge;
    private VectorIconView errorAlertIcon;
    private TextView errorTitleView;
    private TextView errorHintView;
    private TextView errorMessageView;
    private TextView errorBackBtn;
    private TextView errorRetryBtn;
    private boolean loadingOverlayDismissed = false;
    private boolean awaitingBootstrapNav = false;
    private boolean currentLoadUsedWarmCache = false;
    private boolean isPageLoadFailed = false;
    private boolean restoredFromRetained = false;
    private int transientRetryCount = 0;
    private Runnable pendingTransientRetry;

    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    private ValueCallback<Uri[]> pendingFileCallback;
    private ActivityResultLauncher<Intent> fileChooserLauncher;

    private String hostId = "";
    private String hostName = "";
    private String targetOrigin = "";
    private String targetPath = "";
    private String instanceKey = "";
    private String bearerToken = "";
    private String instanceTitle = "";
    private boolean consoleMode = false;
    private boolean viewingConsoleApp = false;
    private boolean darkTheme = false;
    private boolean fromNotification = false;
    private String themePreset = DEFAULT_THEME_PRESET;
    private String overrideBgColorHex = "";
    private String overrideBarColorHex = "";
    private String overrideAccentColorHex = "";
    private ThemePalette activePalette;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyActivityOpenTransition();
        NoticeSyncService.ensureLifecycleTracking(this);

        applyIntentExtras(getIntent());

        // 通知未指明具体实例时直接回落到控制台，保留目标主机上下文，避免停留在缺参报错页。
        if (fromNotification && instanceKey.isEmpty()) {
            returnToConsole();
            return;
        }

        applySystemBarColors();

        fileChooserLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> {
                if (pendingFileCallback == null) {
                    return;
                }
                Uri[] uris = WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), result.getData());
                pendingFileCallback.onReceiveValue(uris);
                pendingFileCallback = null;
            }
        );

        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(colorBg());
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
            Insets sys = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            v.setPadding(sys.left, sys.top, sys.right, Math.max(sys.bottom, ime.bottom));
            return WindowInsetsCompat.CONSUMED;
        });

        consoleBarContainer = buildConsoleBar();
        root.addView(consoleBarContainer, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));
        syncConsoleChrome();

        FrameLayout contentWrap = new FrameLayout(this);

        webView = acquireWebView();
        webView.setBackgroundColor(colorBg());
        contentWrap.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        loadingOverlay = buildLoadingOverlay();
        if (restoredFromRetained) {
            loadingOverlay.setVisibility(View.GONE);
            loadingOverlayDismissed = true;
        }
        contentWrap.addView(loadingOverlay, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgressTintList(ColorStateList.valueOf(colorAccent()));
        progressBar.setProgressBackgroundTintList(ColorStateList.valueOf(Color.TRANSPARENT));
        if (restoredFromRetained) {
            progressBar.setVisibility(View.GONE);
        }
        FrameLayout.LayoutParams progressParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(2)
        );
        progressParams.gravity = Gravity.TOP;
        contentWrap.addView(progressBar, progressParams);

        errorOverlay = buildErrorOverlay();
        errorOverlay.setVisibility(View.GONE);
        contentWrap.addView(errorOverlay, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        root.addView(contentWrap, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            0,
            1f
        ));

        setContentView(root);
        ViewCompat.requestApplyInsets(root);
        configureWebView();
        registerNetworkCallbackSafe();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                // 统一控制台页面内优先交给网页处理（先关弹窗、再从子 Tab 回主启动页），未消费时再走页面回退或切回主机页
                if (consoleMode && viewingConsoleApp && webView != null) {
                    webView.evaluateJavascript(
                        "(function(){return typeof window.__dshxHandleAppBack==='function'&&Boolean(window.__dshxHandleAppBack());})()",
                        result -> {
                            if ("true".equals(result)) {
                                return;
                            }
                            if (webView != null && webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                returnToConsole();
                            }
                        }
                    );
                    return;
                }
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else if (consoleMode && !viewingConsoleApp) {
                    openUnifiedConsolePage();
                } else {
                    returnToConsole();
                }
            }
        });

        if (targetOrigin.isEmpty() || (!consoleMode && instanceKey.isEmpty()) || bearerToken.isEmpty()) {
            showError("Missing host origin, instance key, or device token.");
            return;
        }
        if (restoredFromRetained) {
            isPageLoadFailed = false;
            awaitingBootstrapNav = false;
            hideLoadingOverlay(true);
            progressBar.setVisibility(View.GONE);
            updateHeaderTitle();
            setHeaderStatus(STATUS_READY);
            return;
        }
        bootstrapAndOpen();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent == null) {
            return;
        }
        dismissInstanceSwitcherDialog();
        setIntent(intent);
        String prevOrigin = targetOrigin;
        String prevPath = targetPath;
        String prevKey = instanceKey;
        String prevToken = bearerToken;
        applyIntentExtras(intent);
        applySystemBarColors();
        syncConsoleChrome();
        updateHeaderTitle();

        if (fromNotification && instanceKey.isEmpty()) {
            returnToConsole();
            return;
        }
        if (targetOrigin.isEmpty() || (!consoleMode && instanceKey.isEmpty()) || bearerToken.isEmpty()) {
            showError("Missing host origin, instance key, or device token.");
            return;
        }
        // 已停留在同一目标且页面正常时避免整页刷新打断输入；切到新实例/新路径或处于报错状态才重新引导加载。
        boolean targetChanged = !targetOrigin.equals(prevOrigin)
            || !targetPath.equals(prevPath)
            || !instanceKey.equals(prevKey)
            || !bearerToken.equals(prevToken);
        boolean showingError = errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE;
        if (targetChanged || showingError) {
            bootstrapAndOpen();
        }
    }

    private void applyIntentExtras(@Nullable Intent intent) {
        if (intent == null) {
            return;
        }
        hostId = safeTrim(intent.getStringExtra(EXTRA_HOST_ID));
        hostName = safeTrim(intent.getStringExtra(EXTRA_HOST_NAME));
        targetOrigin = normalizeOrigin(intent.getStringExtra(EXTRA_ORIGIN));
        targetPath = safeTrim(intent.getStringExtra(EXTRA_TARGET_PATH));
        instanceKey = safeTrim(intent.getStringExtra(EXTRA_INSTANCE_KEY));
        bearerToken = safeTrim(intent.getStringExtra(EXTRA_TOKEN));
        instanceTitle = safeTrim(intent.getStringExtra(EXTRA_TITLE));
        fromNotification = intent.getBooleanExtra(EXTRA_FROM_NOTIFICATION, false);
        consoleMode = CONSOLE_APP_PATH.equals(targetPath)
            || targetPath.startsWith("/_dshx/app/")
            || CONSOLE_INSTANCE_SENTINEL.equals(instanceKey);
        if (consoleMode) {
            if (targetPath.isEmpty() || !targetPath.startsWith("/_dshx/")) {
                targetPath = CONSOLE_APP_PATH;
            }
            if (instanceKey.isEmpty()) {
                instanceKey = CONSOLE_INSTANCE_SENTINEL;
            }
        }
        viewingConsoleApp = consoleMode;

        // 通知点击或外部跳转未随 Intent 携带令牌时，按 hostId 从硬件密钥库取最新凭证。
        if (bearerToken.isEmpty() && !hostId.isEmpty()) {
            bearerToken = safeTrim(new SecureTokenStore(this).getToken(hostId));
        }

        boolean hasDarkExtra = intent.hasExtra(EXTRA_DARK_THEME);
        String extraPreset = safeTrim(intent.getStringExtra(EXTRA_THEME_PRESET));
        overrideBgColorHex = safeTrim(intent.getStringExtra(EXTRA_BG_COLOR));
        overrideBarColorHex = safeTrim(intent.getStringExtra(EXTRA_BAR_COLOR));
        overrideAccentColorHex = safeTrim(intent.getStringExtra(EXTRA_ACCENT_COLOR));

        int mask = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        boolean savedDark = mask == Configuration.UI_MODE_NIGHT_YES;
        String savedPreset = "";
        if (!hasDarkExtra || extraPreset.isEmpty()) {
            try {
                SharedPreferences prefs = getApplicationContext()
                    .getSharedPreferences(STATE_PREFS_NAME, MODE_PRIVATE);
                String rawAppearance = safeTrim(prefs.getString("appearanceJson", ""));
                if (!rawAppearance.isEmpty()) {
                    JSONObject appearance = new JSONObject(rawAppearance);
                    String themeMode = safeTrim(appearance.optString("theme", "")).toLowerCase(Locale.ROOT);
                    if ("dark".equals(themeMode)) {
                        savedDark = true;
                    } else if ("light".equals(themeMode)) {
                        savedDark = false;
                    }
                    savedPreset = safeTrim(appearance.optString("themePreset", "")).toLowerCase(Locale.ROOT);
                }
            } catch (Exception ignored) {
                // 外观缓存损坏时静默回落，不阻塞实例页面加载。
            }
        }

        if (hasDarkExtra) {
            darkTheme = intent.getBooleanExtra(EXTRA_DARK_THEME, false);
        } else {
            darkTheme = savedDark;
        }
        themePreset = normalizeThemePreset(!extraPreset.isEmpty() ? extraPreset : savedPreset);
        activePalette = resolveThemePalette(themePreset, darkTheme);
    }

    private LinearLayout buildConsoleBar() {
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);

        consoleBarRow = new LinearLayout(this);
        consoleBarRow.setOrientation(LinearLayout.HORIZONTAL);
        consoleBarRow.setGravity(Gravity.CENTER_VERTICAL);
        consoleBarRow.setBackgroundColor(colorBarBg());
        consoleBarRow.setPadding(dp(6), 0, dp(6), 0);

        // 左侧：一键返回控制台按钮（‹ 控制台）
        consoleBackBtn = new LinearLayout(this);
        consoleBackBtn.setOrientation(LinearLayout.HORIZONTAL);
        consoleBackBtn.setGravity(Gravity.CENTER_VERTICAL);
        consoleBackBtn.setClickable(true);
        consoleBackBtn.setFocusable(true);
        consoleBackBtn.setContentDescription("返回控制台");
        consoleBackBtn.setPadding(dp(4), 0, dp(10), 0);
        consoleBackBtn.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        consoleBackBtn.setOnClickListener(v -> {
            if (consoleMode && !viewingConsoleApp) {
                openUnifiedConsolePage();
            } else {
                returnToConsole();
            }
        });

        consoleBackIcon = new VectorIconView(this, ICON_CHEVRON_LEFT, colorText(), 2.0f);
        LinearLayout.LayoutParams chevronLp = new LinearLayout.LayoutParams(dp(18), dp(18));
        chevronLp.rightMargin = dp(2);
        consoleBackBtn.addView(consoleBackIcon, chevronLp);

        consoleBackLabel = new TextView(this);
        consoleBackLabel.setText("控制台");
        consoleBackLabel.setTextColor(colorText());
        consoleBackLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        consoleBackLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        consoleBackLabel.setSingleLine(true);
        consoleBackBtn.addView(consoleBackLabel, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        consoleBarRow.addView(consoleBackBtn, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(36)
        ));

        // 中部：可点击实例切换区（实时状态点 + 实例标题 + 下拉箭头）
        headerTitleWrap = new LinearLayout(this) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                int avail = MeasureSpec.getSize(widthMeasureSpec) - getPaddingLeft() - getPaddingRight() - dp(36);
                if (headerTitleView != null && avail > dp(40)) {
                    headerTitleView.setMaxWidth(avail);
                }
                super.onMeasure(widthMeasureSpec, heightMeasureSpec);
            }
        };
        headerTitleWrap.setOrientation(LinearLayout.HORIZONTAL);
        headerTitleWrap.setGravity(Gravity.CENTER);
        headerTitleWrap.setClickable(true);
        headerTitleWrap.setFocusable(true);
        headerTitleWrap.setContentDescription("切换实例");
        headerTitleWrap.setPadding(dp(8), 0, dp(8), 0);
        headerTitleWrap.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        headerTitleWrap.setOnClickListener(v -> openInstanceSwitcher());

        headerStatusDot = new View(this);
        headerStatusDot.setBackground(makeCircle(colorAccent()));
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(7), dp(7));
        dotLp.rightMargin = dp(6);
        headerTitleWrap.addView(headerStatusDot, dotLp);

        headerTitleView = new TextView(this);
        headerTitleView.setText(resolveHeaderTitle());
        headerTitleView.setTextColor(colorText());
        headerTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        headerTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        headerTitleView.setSingleLine(true);
        headerTitleView.setMaxLines(1);
        headerTitleView.setEllipsize(TextUtils.TruncateAt.END);
        headerTitleWrap.addView(headerTitleView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        headerChevronIcon = new VectorIconView(this, ICON_CHEVRON_DOWN, colorMuted(), 1.9f);
        LinearLayout.LayoutParams downLp = new LinearLayout.LayoutParams(dp(14), dp(14));
        downLp.leftMargin = dp(3);
        headerTitleWrap.addView(headerChevronIcon, downLp);

        consoleBarRow.addView(headerTitleWrap, new LinearLayout.LayoutParams(
            0,
            dp(34),
            1f
        ));

        // 右侧：紧凑刷新按钮（↻）
        consoleReloadBtn = new FrameLayout(this);
        consoleReloadBtn.setClickable(true);
        consoleReloadBtn.setFocusable(true);
        consoleReloadBtn.setContentDescription("刷新");
        consoleReloadBtn.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        consoleReloadBtn.setOnClickListener(v -> reloadInstance());

        consoleReloadIcon = new VectorIconView(this, ICON_RELOAD, colorMuted(), 1.9f);
        FrameLayout.LayoutParams reloadIconLp = new FrameLayout.LayoutParams(dp(18), dp(18));
        reloadIconLp.gravity = Gravity.CENTER;
        consoleReloadBtn.addView(consoleReloadIcon, reloadIconLp);

        consoleBarRow.addView(consoleReloadBtn, new LinearLayout.LayoutParams(dp(36), dp(36)));

        container.addView(consoleBarRow, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(42)
        ));

        consoleBarDivider = new View(this);
        consoleBarDivider.setBackgroundColor(colorDivider());
        container.addView(consoleBarDivider, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            Math.max(1, dp(1))
        ));

        return container;
    }

    private String resolveHeaderTitle() {
        if (!instanceTitle.isEmpty()) {
            return instanceTitle;
        }
        if (!instanceKey.isEmpty()) {
            return instanceKey;
        }
        return "DSH";
    }

    private void updateHeaderTitle() {
        if (headerTitleView != null) {
            headerTitleView.setText(resolveHeaderTitle());
        }
    }

    private void setHeaderStatus(int state) {
        headerStatusState = state;
        if (headerStatusDot == null) {
            return;
        }
        int dotColor = state == STATUS_READY
            ? colorGreen()
            : (state == STATUS_ERROR ? colorDanger() : colorAccent());
        headerStatusDot.setBackground(makeCircle(dotColor));
    }

    private void reloadInstance() {
        if (targetOrigin.isEmpty() || instanceKey.isEmpty() || bearerToken.isEmpty()) {
            showError("Missing host origin, instance key, or device token.");
            return;
        }
        invalidateWarmSession(targetOrigin);
        bootstrapAndOpen();
    }

    /** 点击控制台条中央标题区：拉取当前主机运行中的实例列表，支持原地无闪烁切换。 */
    private void openInstanceSwitcher() {
        if (switcherLoading || isFinishing() || isDestroyed()) {
            return;
        }
        if (instanceSwitcherDialog != null && instanceSwitcherDialog.isShowing()) {
            return;
        }
        if (targetOrigin.isEmpty() || bearerToken.isEmpty()) {
            returnToConsole();
            return;
        }
        switcherLoading = true;
        final String reqOrigin = normalizeOrigin(targetOrigin);
        final String reqToken = bearerToken;
        executor.execute(() -> {
            JSONObject resp = fetchJsonKeepAlive(
                reqOrigin + "/_dshx/api/instances",
                reqToken,
                SWITCHER_CONNECT_TIMEOUT_MS,
                SWITCHER_READ_TIMEOUT_MS
            );
            boolean fetchOk = resp != null && resp.optBoolean("ok", false);
            List<SwitcherInstanceItem> items = parseRunningInstances(resp);
            runOnUiThread(() -> {
                switcherLoading = false;
                if (!isFinishing() && !isDestroyed() && reqOrigin.equals(normalizeOrigin(targetOrigin))) {
                    showInstanceSwitcherDialog(items, fetchOk);
                }
            });
        });
    }

    private static List<SwitcherInstanceItem> parseRunningInstances(@Nullable JSONObject resp) {
        List<SwitcherInstanceItem> list = new ArrayList<>();
        if (resp == null || !resp.optBoolean("ok", false)) {
            return list;
        }
        JSONArray arr = resp.optJSONArray("instances");
        if (arr == null) {
            return list;
        }
        for (int i = 0; i < arr.length(); i++) {
            JSONObject obj = arr.optJSONObject(i);
            if (obj == null) {
                continue;
            }
            String key = safeTrim(obj.optString("key", ""));
            String status = safeTrim(obj.optString("status", ""));
            if (key.isEmpty() || !"running".equalsIgnoreCase(status)) {
                continue;
            }
            String name = safeTrim(obj.optString("name", ""));
            String profile = safeTrim(obj.optString("profile", ""));
            String version = safeTrim(obj.optString("version", ""));
            boolean ready = obj.optBoolean("ready", true);

            String title;
            if (!name.isEmpty()) {
                title = name;
            } else if (!profile.isEmpty() && !version.isEmpty()) {
                title = profile + " · " + version;
            } else if (!profile.isEmpty()) {
                title = profile;
            } else {
                title = key;
            }

            String subtitle = "";
            if (!version.isEmpty() && !profile.isEmpty()) {
                String meta = profile + " · v" + version;
                if (!meta.equals(title)) {
                    subtitle = meta;
                }
            } else if (!key.equals(title)) {
                subtitle = key;
            }
            list.add(new SwitcherInstanceItem(key, title, subtitle, ready));
        }
        return list;
    }

    private void showInstanceSwitcherDialog(List<SwitcherInstanceItem> items, boolean fetchOk) {
        dismissInstanceSwitcherDialog();

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setBackgroundColor(colorCard());

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.VERTICAL);
        header.setPadding(dp(20), dp(18), dp(20), dp(12));

        TextView titleView = new TextView(this);
        titleView.setText("切换运行中实例");
        titleView.setTextColor(colorText());
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        titleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        header.addView(titleView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        if (!hostName.isEmpty()) {
            TextView subView = new TextView(this);
            subView.setText(hostName);
            subView.setTextColor(colorMuted());
            subView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            subView.setSingleLine(true);
            subView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            );
            subLp.topMargin = dp(2);
            header.addView(subView, subLp);
        }
        container.addView(header, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        View divider = new View(this);
        divider.setBackgroundColor(colorDivider());
        container.addView(divider, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            Math.max(1, dp(1))
        ));

        if (!fetchOk || items.isEmpty()) {
            TextView emptyView = new TextView(this);
            emptyView.setText(!fetchOk
                ? "无法获取运行中的实例列表，请检查网络后重试。"
                : "当前主机暂无运行中的实例。");
            emptyView.setTextColor(colorMuted());
            emptyView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            emptyView.setPadding(dp(20), dp(18), dp(20), dp(12));
            container.addView(emptyView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ));
        } else {
            ScrollView scrollView = new ScrollView(this);
            LinearLayout listLayout = new LinearLayout(this);
            listLayout.setOrientation(LinearLayout.VERTICAL);
            listLayout.setPadding(dp(8), dp(8), dp(8), dp(4));

            for (SwitcherInstanceItem item : items) {
                boolean isCurrent = item.key.equals(instanceKey);
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setClickable(true);
                row.setFocusable(true);
                row.setMinimumHeight(dp(48));
                row.setPadding(dp(12), dp(10), dp(12), dp(10));
                int rowBg = isCurrent ? colorPillBg() : Color.TRANSPARENT;
                row.setBackground(makeRippleDrawable(rowBg, dp(12), 0, 0));

                View dot = new View(this);
                dot.setBackground(makeCircle(item.ready ? colorGreen() : colorAccent()));
                LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(8), dp(8));
                dotLp.rightMargin = dp(10);
                row.addView(dot, dotLp);

                LinearLayout textCol = new LinearLayout(this);
                textCol.setOrientation(LinearLayout.VERTICAL);
                TextView rowTitle = new TextView(this);
                rowTitle.setText(item.title);
                rowTitle.setTextColor(colorText());
                rowTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
                rowTitle.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
                rowTitle.setSingleLine(true);
                rowTitle.setEllipsize(TextUtils.TruncateAt.END);
                textCol.addView(rowTitle, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                if (!item.subtitle.isEmpty()) {
                    TextView rowSub = new TextView(this);
                    rowSub.setText(item.subtitle);
                    rowSub.setTextColor(colorMuted());
                    rowSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
                    rowSub.setSingleLine(true);
                    rowSub.setEllipsize(TextUtils.TruncateAt.END);
                    LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT
                    );
                    subLp.topMargin = dp(1);
                    textCol.addView(rowSub, subLp);
                }

                row.addView(textCol, new LinearLayout.LayoutParams(
                    0,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    1f
                ));

                if (isCurrent) {
                    TextView badge = new TextView(this);
                    badge.setText("当前");
                    badge.setTextColor(colorAccent());
                    badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    badge.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
                    badge.setPadding(dp(8), dp(3), dp(8), dp(3));
                    badge.setBackground(makeRoundedRect(colorCard(), dp(1), colorDivider(), dp(999)));
                    LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT
                    );
                    badgeLp.leftMargin = dp(8);
                    row.addView(badge, badgeLp);
                }

                row.setOnClickListener(v -> {
                    dismissInstanceSwitcherDialog();
                    if (!isCurrent) {
                        switchToInstanceInPlace(item.key, item.title);
                    }
                });

                LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                );
                rowLp.bottomMargin = dp(4);
                listLayout.addView(row, rowLp);
            }

            scrollView.addView(listLayout, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ));
            container.addView(scrollView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ));
        }

        AlertDialog.Builder builder = new AlertDialog.Builder(this)
            .setView(container)
            .setNeutralButton("返回控制台", (d, which) -> returnToConsole())
            .setNegativeButton("关闭", null);
        if (!fetchOk) {
            builder.setPositiveButton("重试", (d, which) -> {
                dismissInstanceSwitcherDialog();
                openInstanceSwitcher();
            });
        }
        AlertDialog dialog = builder.create();
        dialog.setOnDismissListener(d -> {
            if (instanceSwitcherDialog == dialog) {
                instanceSwitcherDialog = null;
            }
        });
        instanceSwitcherDialog = dialog;
        dialog.show();

        if (dialog.getWindow() != null) {
            dialog.getWindow().setBackgroundDrawable(makeRoundedRect(colorCard(), dp(1), colorDivider(), dp(18)));
        }
        Button neutralBtn = dialog.getButton(DialogInterface.BUTTON_NEUTRAL);
        if (neutralBtn != null) {
            neutralBtn.setTextColor(colorAccent());
        }
        Button negativeBtn = dialog.getButton(DialogInterface.BUTTON_NEGATIVE);
        if (negativeBtn != null) {
            negativeBtn.setTextColor(colorMuted());
        }
        Button positiveBtn = dialog.getButton(DialogInterface.BUTTON_POSITIVE);
        if (positiveBtn != null) {
            positiveBtn.setTextColor(colorAccent());
        }
    }

    private void dismissInstanceSwitcherDialog() {
        if (instanceSwitcherDialog != null) {
            try {
                if (instanceSwitcherDialog.isShowing()) {
                    instanceSwitcherDialog.dismiss();
                }
            } catch (Exception ignored) {
            }
            instanceSwitcherDialog = null;
        }
    }

    /** 原地切换到同一主机上的另一运行中实例，不销毁 DshWebViewActivity 与现有 WebView。 */
    private void switchToInstanceInPlace(String nextKey, String nextTitle) {
        String cleanKey = safeTrim(nextKey);
        if (cleanKey.isEmpty() || cleanKey.equals(instanceKey)) {
            return;
        }
        instanceKey = cleanKey;
        instanceTitle = safeTrim(nextTitle);
        Intent currentIntent = getIntent();
        if (currentIntent != null) {
            currentIntent.putExtra(EXTRA_INSTANCE_KEY, instanceKey);
            currentIntent.putExtra(EXTRA_TITLE, instanceTitle);
        }
        updateHeaderTitle();
        bootstrapAndOpen();
    }

    /**
     * 返回控制台：正常加载完成的实例会热保留在单槽 RETAINED_INSTANCE 中（切回 ApplicationContext 且清空 Activity 回调），
     * 3 分钟内再次打开同一实例可 0ms 瞬时恢复；从通知冷启动直达实例时（isTaskRoot 为真）主动拉起 MainActivity。
     */
    private void returnToConsole() {
        retainActiveWebView();
        if (isTaskRoot()) {
            Intent consoleIntent = new Intent(this, MainActivity.class);
            consoleIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (!hostId.isEmpty()) {
                consoleIntent.putExtra(EXTRA_HOST_ID, hostId);
            }
            if (!hostName.isEmpty()) {
                consoleIntent.putExtra(EXTRA_HOST_NAME, hostName);
            }
            if (!targetOrigin.isEmpty()) {
                consoleIntent.putExtra(EXTRA_ORIGIN, targetOrigin);
            }
            startActivity(consoleIntent);
        } else {
            setResult(RESULT_OK);
        }
        finish();
    }

    private void applyActivityOpenTransition() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, android.R.anim.fade_in, android.R.anim.fade_out);
                overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, android.R.anim.fade_in, android.R.anim.fade_out);
            } else {
                applyLegacyFadeTransition();
            }
        } catch (Throwable ignored) {
        }
    }

    @SuppressWarnings("deprecation")
    private void applyLegacyFadeTransition() {
        overridePendingTransition(android.R.anim.fade_in, android.R.anim.fade_out);
    }

    @Override
    public void finish() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, android.R.anim.fade_in, android.R.anim.fade_out);
            } catch (Throwable ignored) {
            }
        }
        super.finish();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                applyLegacyFadeTransition();
            } catch (Throwable ignored) {
            }
        }
    }

    private void applySystemBarColors() {
        int bgColor = colorBg();
        int barColor = colorBarBg();
        Window window = getWindow();
        if (window != null) {
            window.getDecorView().setBackgroundColor(bgColor);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                window.setStatusBarColor(barColor);
                window.setNavigationBarColor(bgColor);
            }
            WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(window, window.getDecorView());
            controller.setAppearanceLightStatusBars(!isDarkColor(barColor));
            controller.setAppearanceLightNavigationBars(!isDarkColor(bgColor));
        }
        if (root != null) {
            root.setBackgroundColor(bgColor);
        }
        if (consoleBarRow != null) {
            consoleBarRow.setBackgroundColor(barColor);
        }
        if (consoleBarDivider != null) {
            consoleBarDivider.setBackgroundColor(colorDivider());
        }
        if (consoleBackBtn != null) {
            consoleBackBtn.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        }
        if (consoleBackIcon != null) {
            consoleBackIcon.setIconColor(colorText());
        }
        if (consoleBackLabel != null) {
            consoleBackLabel.setTextColor(colorText());
        }
        if (headerTitleWrap != null) {
            headerTitleWrap.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        }
        if (headerTitleView != null) {
            headerTitleView.setTextColor(colorText());
        }
        if (headerChevronIcon != null) {
            headerChevronIcon.setIconColor(colorMuted());
        }
        if (consoleReloadBtn != null) {
            consoleReloadBtn.setBackground(makeRippleDrawable(Color.TRANSPARENT, dp(10), 0, 0));
        }
        if (consoleReloadIcon != null) {
            consoleReloadIcon.setIconColor(colorMuted());
        }
        setHeaderStatus(headerStatusState);
        if (webView != null) {
            webView.setBackgroundColor(bgColor);
        }
        if (loadingOverlay != null) {
            loadingOverlay.setBackgroundColor(bgColor);
        }
        if (loadingBrandHalo != null) {
            loadingBrandHalo.setBackground(makeRoundedRect(colorAccentSoft(), dp(1), colorAccentRing(), dp(22)));
        }
        if (loadingBrandBadge != null) {
            loadingBrandBadge.setBackground(makeRoundedRect(colorAccent(), 0, 0, dp(16)));
        }
        if (loadingBrandText != null) {
            loadingBrandText.setTextColor(colorPrimaryBtnFg());
        }
        if (loadingSpinner != null) {
            loadingSpinner.setIndeterminateTintList(ColorStateList.valueOf(colorAccent()));
        }
        if (loadingTitleView != null) {
            loadingTitleView.setTextColor(colorText());
        }
        if (loadingSubtitleView != null) {
            loadingSubtitleView.setTextColor(colorMuted());
        }
        if (loadingBackBtn != null) {
            loadingBackBtn.setTextColor(colorMuted());
            loadingBackBtn.setBackground(makeRippleDrawable(colorPillBg(), dp(999), dp(1), colorDivider()));
        }
        if (progressBar != null) {
            progressBar.setProgressTintList(ColorStateList.valueOf(colorAccent()));
        }
        if (errorOverlay != null) {
            errorOverlay.setBackgroundColor(bgColor);
        }
        if (errorCard != null) {
            errorCard.setBackground(makeRoundedRect(colorCard(), dp(1), colorDivider(), dp(20)));
        }
        if (errorBadge != null) {
            errorBadge.setBackground(makeCircle(colorDangerSoft()));
        }
        if (errorAlertIcon != null) {
            errorAlertIcon.setIconColor(colorDanger());
        }
        if (errorTitleView != null) {
            errorTitleView.setTextColor(colorText());
        }
        if (errorHintView != null) {
            errorHintView.setTextColor(colorMuted());
        }
        if (errorMessageView != null) {
            errorMessageView.setBackground(makeRoundedRect(colorPillBg(), 0, 0, dp(10)));
            errorMessageView.setTextColor(colorMuted());
        }
        if (errorBackBtn != null) {
            errorBackBtn.setTextColor(colorText());
            errorBackBtn.setBackground(makeRippleDrawable(colorPillBg(), dp(12), dp(1), colorDivider()));
        }
        if (errorRetryBtn != null) {
            errorRetryBtn.setTextColor(colorPrimaryBtnFg());
            errorRetryBtn.setBackground(makeRippleDrawable(colorPrimaryBtnBg(), dp(12), 0, 0));
        }
    }

    /**
     * 在主线程惰性预热单个包装在 MutableContextWrapper(appContext) 下的 WebView 实例：
     * 静态槽位绝不持有 Activity 引用（零泄漏），由 DshxNativePlugin 延迟触发以免竞争冷启动。
     */
    static void prewarmWebView(@Nullable Context context) {
        if (context == null) {
            return;
        }
        final Context appContext = context.getApplicationContext();
        if (appContext == null) {
            return;
        }
        Runnable task = () -> {
            if (RETAINED_INSTANCE != null) {
                if (!isRetainedExpired(RETAINED_INSTANCE)
                    && RETAINED_INSTANCE.clearGen == RETAINED_CLEAR_GEN.get()) {
                    return;
                }
                RetainedInstance stale = RETAINED_INSTANCE;
                RETAINED_INSTANCE = null;
                destroyWebViewSafely(stale.webView);
            }
            if (WARM_WEBVIEW != null) {
                return;
            }
            try {
                int gen = RETAINED_CLEAR_GEN.get();
                MutableContextWrapper wrapper = new MutableContextWrapper(appContext);
                WebView wv = new WebView(wrapper);
                applyBaseWebSettings(wv);
                WARM_WEBVIEW = wv;
                WARM_WEBVIEW_GEN = gen;
            } catch (Throwable ignored) {
                // 系统 WebView 更新中或环境受限时静默忽略，打开页面时按常规路径创建即可。
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            new Handler(Looper.getMainLooper()).post(task);
        }
    }

    /**
     * 释放进程内静态保留的 RETAINED_INSTANCE 与 WARM_WEBVIEW，并将 MutableContextWrapper 重置回 ApplicationContext。
     * 可从任意线程调用（自动切主线程执行 destroy），用于主机切换、凭证吊销或系统内存紧张时清理缓存。
     */
    public static void clearRetainedWebView() {
        final int targetGen = RETAINED_CLEAR_GEN.incrementAndGet();
        Runnable task = () -> {
            RetainedInstance retained = RETAINED_INSTANCE;
            if (retained != null && retained.clearGen < targetGen) {
                RETAINED_INSTANCE = null;
                destroyWebViewSafely(retained.webView);
            }
            WebView warm = WARM_WEBVIEW;
            if (warm != null && WARM_WEBVIEW_GEN < targetGen) {
                WARM_WEBVIEW = null;
                if (retained == null || warm != retained.webView) {
                    destroyWebViewSafely(warm);
                }
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            new Handler(Looper.getMainLooper()).post(task);
        }
    }

    private static boolean isRetainedExpired(@Nullable RetainedInstance retained) {
        if (retained == null || retained.webView == null) {
            return true;
        }
        long age = SystemClock.elapsedRealtime() - retained.savedAtMs;
        return age < 0L || age > RETAINED_INSTANCE_TTL_MS;
    }

    private static void destroyWebViewSafely(@Nullable WebView target) {
        if (target == null) {
            return;
        }
        try {
            ViewParent parent = target.getParent();
            if (parent instanceof ViewGroup) {
                ((ViewGroup) parent).removeView(target);
            }
        } catch (Throwable ignored) {
        }
        try {
            Context ctx = target.getContext();
            if (ctx instanceof MutableContextWrapper) {
                Context appCtx = ctx.getApplicationContext();
                if (appCtx != null) {
                    ((MutableContextWrapper) ctx).setBaseContext(appCtx);
                }
            }
        } catch (Throwable ignored) {
        }
        try {
            target.stopLoading();
            target.setWebChromeClient(null);
            target.setWebViewClient(new WebViewClient());
            target.setDownloadListener(null);
            target.destroy();
        } catch (Throwable ignored) {
        }
    }

    private boolean canRetainActiveWebView() {
        return webView != null
            && !consoleMode
            && webView.getContext() instanceof MutableContextWrapper
            && !isPageLoadFailed
            && !awaitingBootstrapNav
            && (errorOverlay == null || errorOverlay.getVisibility() != View.VISIBLE)
            && (loadingOverlay == null || loadingOverlay.getVisibility() != View.VISIBLE)
            && !targetOrigin.isEmpty()
            && !instanceKey.isEmpty()
            && !bearerToken.isEmpty()
            && !sha256Hex(bearerToken).isEmpty();
    }

    private void retainActiveWebView() {
        if (!canRetainActiveWebView()) {
            return;
        }
        String normOrigin = normalizeOrigin(targetOrigin);
        String tokenHash = sha256Hex(bearerToken);
        Context appCtx = getApplicationContext();
        if (normOrigin.isEmpty() || tokenHash.isEmpty() || appCtx == null) {
            return;
        }
        WebView candidate = webView;
        cancelPendingTransientRetry();
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }

        ViewParent parent = candidate.getParent();
        if (parent instanceof ViewGroup) {
            ((ViewGroup) parent).removeView(candidate);
        }

        candidate.setWebChromeClient(null);
        candidate.setWebViewClient(new WebViewClient());
        candidate.setDownloadListener(null);
        candidate.onPause();
        ((MutableContextWrapper) candidate.getContext()).setBaseContext(appCtx);

        RetainedInstance previous = RETAINED_INSTANCE;
        RETAINED_INSTANCE = new RetainedInstance(
            candidate,
            normOrigin,
            instanceKey,
            tokenHash,
            SystemClock.elapsedRealtime(),
            RETAINED_CLEAR_GEN.get()
        );
        if (previous != null && previous.webView != candidate) {
            destroyWebViewSafely(previous.webView);
        }
        webView = null;
    }

    private WebView acquireWebView() {
        return acquireRetainedOrWarmWebView(targetOrigin, instanceKey, bearerToken);
    }

    private WebView acquireRetainedOrWarmWebView(String origin, String key, String token) {
        restoredFromRetained = false;
        String normOrigin = normalizeOrigin(origin);
        String cleanKey = safeTrim(key);
        String tokenHash = sha256Hex(token);

        RetainedInstance retained = RETAINED_INSTANCE;
        RETAINED_INSTANCE = null;
        if (retained != null) {
            boolean matches = !isRetainedExpired(retained)
                && retained.clearGen == RETAINED_CLEAR_GEN.get()
                && !normOrigin.isEmpty()
                && !cleanKey.isEmpty()
                && !tokenHash.isEmpty()
                && normOrigin.equals(retained.origin)
                && cleanKey.equals(retained.instanceKey)
                && tokenHash.equals(retained.tokenHash)
                && retained.webView != null;
            if (matches) {
                WebView wv = retained.webView;
                Context ctx = wv.getContext();
                if (ctx instanceof MutableContextWrapper) {
                    ((MutableContextWrapper) ctx).setBaseContext(this);
                }
                ViewParent parent = wv.getParent();
                if (parent instanceof ViewGroup) {
                    ((ViewGroup) parent).removeView(wv);
                }
                wv.onResume();
                restoredFromRetained = true;
                return wv;
            }
            destroyWebViewSafely(retained.webView);
        }

        WebView wv = WARM_WEBVIEW;
        WARM_WEBVIEW = null;
        if (wv != null) {
            Context ctx = wv.getContext();
            if (ctx instanceof MutableContextWrapper) {
                ((MutableContextWrapper) ctx).setBaseContext(this);
            }
            ViewParent parent = wv.getParent();
            if (parent instanceof ViewGroup) {
                ((ViewGroup) parent).removeView(wv);
            }
            return wv;
        }
        return new WebView(new MutableContextWrapper(this));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private static void applyBaseWebSettings(WebView target) {
        WebSettings settings = target.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        String baseUa = settings.getUserAgentString();
        if (baseUa != null && !baseUa.contains(NATIVE_UA_MARKER)) {
            settings.setUserAgentString(baseUa + " " + NATIVE_UA_MARKER);
        }
    }

    /** 判断 URL 是否属于当前主机同源的统一控制台 `/_dshx/app/*`。 */
    private boolean isConsoleAppUrl(@Nullable String rawUrl) {
        String clean = safeTrim(rawUrl);
        if (clean.isEmpty() || targetOrigin.isEmpty()) {
            return false;
        }
        try {
            Uri uri = Uri.parse(clean);
            if (!targetOrigin.equalsIgnoreCase(buildOrigin(uri))) {
                return false;
            }
            String path = uri.getPath() != null ? uri.getPath() : "";
            return "/_dshx/app".equals(path) || path.startsWith("/_dshx/app/");
        } catch (Throwable ignored) {
            return false;
        }
    }

    /** 统一控制台模式下：停留在 `/_dshx/app/` 时隐藏冗余原生顶栏，让网页全屏呈现自带顶栏与底部 4-Tab；进入 DSH 实例后才展示原生返回条。 */
    private void syncConsoleChrome() {
        if (consoleBarContainer != null) {
            consoleBarContainer.setVisibility(consoleMode && viewingConsoleApp ? View.GONE : View.VISIBLE);
        }
    }

    private void syncChromeForUrl(@Nullable String rawUrl) {
        if (!consoleMode) {
            return;
        }
        viewingConsoleApp = isConsoleAppUrl(rawUrl);
        syncConsoleChrome();
    }

    private void openUnifiedConsolePage() {
        if (webView == null || targetOrigin.isEmpty()) {
            returnToConsole();
            return;
        }
        viewingConsoleApp = true;
        syncConsoleChrome();
        webView.loadUrl(normalizeOrigin(targetOrigin) + CONSOLE_APP_PATH);
    }

    /** 仅暴露给当前主机 `/_dshx/app/` 页面的极薄原生壳桥接：让统一网页检测到 App 壳后开放切主机入口。 */
    private final class AppShellBridge {
        @JavascriptInterface
        public boolean isAppShell() {
            return true;
        }

        @JavascriptInterface
        public String getHostName() {
            return hostName != null ? hostName : "";
        }

        @JavascriptInterface
        public void openHosts() {
            runOnUiThread(() -> {
                String currentUrl = webView != null ? safeTrim(webView.getUrl()) : "";
                if (!isConsoleAppUrl(currentUrl)) {
                    return;
                }
                returnToConsole();
            });
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        applyBaseWebSettings(webView);
        webView.addJavascriptInterface(new AppShellBridge(), "DSHXAppShell");

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (!awaitingBootstrapNav && newProgress >= 75) {
                    hideLoadingOverlay();
                }
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }

            @Override
            public boolean onShowFileChooser(
                WebView webView,
                ValueCallback<Uri[]> filePathCallback,
                FileChooserParams fileChooserParams
            ) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                }
                pendingFileCallback = filePathCallback;
                try {
                    Intent chooser = fileChooserParams.createIntent();
                    fileChooserLauncher.launch(chooser);
                    return true;
                } catch (Exception ex) {
                    pendingFileCallback = null;
                    return false;
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri == null) {
                    return false;
                }
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "";
                if (!"http".equals(scheme) && !"https".equals(scheme)) {
                    openExternal(uri);
                    return true;
                }
                String reqOrigin = buildOrigin(uri);
                if (reqOrigin.equalsIgnoreCase(targetOrigin)) {
                    String path = uri.getPath() != null ? uri.getPath() : "";
                    if (path.equals("/_dshx/m") || path.startsWith("/_dshx/m/")) {
                        returnToConsole();
                        return true;
                    }
                    if (path.startsWith("/_dshx/open/")) {
                        String nextKey = decodeKeyFromPath(path);
                        if (!nextKey.isEmpty() && !nextKey.equals(instanceKey)) {
                            instanceKey = nextKey;
                            if (instanceTitle.isEmpty()) {
                                updateHeaderTitle();
                            }
                        }
                    }
                    return false;
                }
                if (request.isForMainFrame()) {
                    openExternal(uri);
                    return true;
                }
                return false;
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                super.onPageCommitVisible(view, url);
                syncChromeForUrl(url);
                if (!awaitingBootstrapNav) {
                    hideLoadingOverlay();
                    if (errorOverlay == null || errorOverlay.getVisibility() != View.VISIBLE) {
                        setHeaderStatus(STATUS_READY);
                    }
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                syncChromeForUrl(url);
                if (!awaitingBootstrapNav) {
                    hideLoadingOverlay();
                    if (errorOverlay == null || errorOverlay.getVisibility() != View.VISIBLE) {
                        transientRetryCount = 0;
                        setHeaderStatus(STATUS_READY);
                    }
                }
            }

            @Override
            public void onReceivedHttpError(
                WebView view,
                WebResourceRequest request,
                WebResourceResponse errorResponse
            ) {
                super.onReceivedHttpError(view, request, errorResponse);
                if (request != null && request.isForMainFrame() && errorResponse != null) {
                    int statusCode = errorResponse.getStatusCode();
                    if (statusCode == HttpURLConnection.HTTP_UNAUTHORIZED
                        || statusCode == HttpURLConnection.HTTP_FORBIDDEN) {
                        invalidateWarmSession(targetOrigin);
                        if (currentLoadUsedWarmCache) {
                            currentLoadUsedWarmCache = false;
                            startBootstrapAndOpen();
                        } else {
                            isPageLoadFailed = true;
                        }
                    } else if (statusCode >= 400) {
                        isPageLoadFailed = true;
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    int errorCode = error != null ? error.getErrorCode() : WebViewClient.ERROR_UNKNOWN;
                    if (isTransientWebError(errorCode) && transientRetryCount < 1) {
                        transientRetryCount++;
                        scheduleTransientRetry();
                        return;
                    }
                    invalidateWarmSession(targetOrigin);
                    String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString()
                        : "Failed to load DSH page";
                    showError(desc);
                }
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            String cleanUrl = safeTrim(url);
            if (cleanUrl.isEmpty()) {
                return;
            }
            Uri uri;
            try {
                uri = Uri.parse(cleanUrl);
            } catch (Exception ignored) {
                return;
            }
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "";
            if (!"http".equals(scheme) && !"https".equals(scheme)) {
                openExternal(uri);
                return;
            }
            try {
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm == null) {
                    openExternal(uri);
                    return;
                }
                DownloadManager.Request req = new DownloadManager.Request(uri);
                String cookie = CookieManager.getInstance().getCookie(cleanUrl);
                if (cookie != null && !cookie.isEmpty()) {
                    req.addRequestHeader("Cookie", cookie);
                }
                if (userAgent != null && !userAgent.isEmpty()) {
                    req.addRequestHeader("User-Agent", userAgent);
                }
                String filename = sanitizeDownloadFilename(
                    URLUtil.guessFileName(cleanUrl, contentDisposition, mimetype)
                );
                if (mimetype != null && !mimetype.trim().isEmpty()) {
                    req.setMimeType(mimetype.trim());
                }
                req.setTitle(filename);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
                dm.enqueue(req);
                Context toastCtx = getApplicationContext() != null ? getApplicationContext() : DshWebViewActivity.this;
                Toast.makeText(toastCtx, "开始下载 " + filename, Toast.LENGTH_SHORT).show();
            } catch (Exception ex) {
                openExternal(uri);
            }
        });
    }

    private static String sanitizeDownloadFilename(@Nullable String raw) {
        String name = safeTrim(raw);
        if (name.isEmpty()) {
            return "download";
        }
        name = name.replace('/', '_').replace('\\', '_');
        while (name.contains("..")) {
            name = name.replace("..", "_");
        }
        name = name.replaceAll("[\\r\\n\\t\\0]", "").trim();
        return name.isEmpty() ? "download" : name;
    }

    private static boolean isTransientWebError(int errorCode) {
        return errorCode == WebViewClient.ERROR_HOST_LOOKUP
            || errorCode == WebViewClient.ERROR_CONNECT
            || errorCode == WebViewClient.ERROR_TIMEOUT
            || errorCode == ERROR_NETWORK_CHANGED;
    }

    private void cancelPendingTransientRetry() {
        if (pendingTransientRetry != null && webView != null) {
            webView.removeCallbacks(pendingTransientRetry);
        }
        pendingTransientRetry = null;
    }

    private void scheduleTransientRetry() {
        cancelPendingTransientRetry();
        if (webView == null || isFinishing() || isDestroyed()) {
            return;
        }
        awaitingBootstrapNav = true;
        setHeaderStatus(STATUS_LOADING);
        showLoadingOverlay();
        final int retryGen = loadGeneration.get();
        pendingTransientRetry = () -> {
            pendingTransientRetry = null;
            if (!isFinishing() && !isDestroyed() && loadGeneration.get() == retryGen) {
                startBootstrapAndOpen();
            }
        };
        webView.postDelayed(pendingTransientRetry, TRANSIENT_RETRY_DELAY_MS);
    }

    private void registerNetworkCallbackSafe() {
        if (networkCallback != null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return;
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_NETWORK_STATE)
            != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) getApplicationContext()
                .getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return;
            }
            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    runOnUiThread(() -> {
                        if (!isFinishing() && !isDestroyed()
                            && errorOverlay != null
                            && errorOverlay.getVisibility() == View.VISIBLE
                            && !targetOrigin.isEmpty()
                            && !instanceKey.isEmpty()
                            && !bearerToken.isEmpty()) {
                            bootstrapAndOpen();
                        }
                    });
                }
            };
            cm.registerDefaultNetworkCallback(cb);
            connectivityManager = cm;
            networkCallback = cb;
        } catch (RuntimeException ignored) {
            connectivityManager = null;
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallbackSafe() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
        connectivityManager = null;
        networkCallback = null;
    }

    static boolean prewarmSessionSync(@Nullable Context context, String origin, String token) {
        String normOrigin = normalizeOrigin(origin);
        String cleanToken = safeTrim(token);
        String lowerOrigin = normOrigin.toLowerCase(Locale.ROOT);
        if (normOrigin.isEmpty() || cleanToken.isEmpty()
            || (!lowerOrigin.startsWith("http://") && !lowerOrigin.startsWith("https://"))) {
            return false;
        }
        try {
            performSessionBootstrap(normOrigin, cleanToken, PREWARM_CONNECT_TIMEOUT_MS, PREWARM_READ_TIMEOUT_MS);
            markSessionWarm(normOrigin, cleanToken);
            return true;
        } catch (Exception ex) {
            return false;
        }
    }

    static boolean isSessionWarm(String origin, String token) {
        String key = warmSessionKey(origin, token);
        if (key.isEmpty()) {
            return false;
        }
        Long ts = WARM_SESSIONS.get(key);
        if (ts == null) {
            return false;
        }
        long age = System.currentTimeMillis() - ts;
        if (age < 0L || age > WARM_SESSION_TTL_MS) {
            WARM_SESSIONS.remove(key, ts);
            return false;
        }
        return true;
    }

    static boolean isSessionFreshlyWarm(String origin, String token) {
        return isSessionWarm(origin, token)
            && !needsWarmRefresh(origin, token)
            && hasDeviceSessionCookie(origin);
    }

    private static boolean needsWarmRefresh(String origin, String token) {
        String key = warmSessionKey(origin, token);
        if (key.isEmpty()) {
            return true;
        }
        Long ts = WARM_SESSIONS.get(key);
        if (ts == null) {
            return true;
        }
        long age = System.currentTimeMillis() - ts;
        return age < 0L || age > WARM_SESSION_REFRESH_MS;
    }

    private static void markSessionWarm(String origin, String token) {
        String key = warmSessionKey(origin, token);
        if (key.isEmpty()) {
            return;
        }
        long now = System.currentTimeMillis();
        if (WARM_SESSIONS.size() >= MAX_WARM_SESSIONS && !WARM_SESSIONS.containsKey(key)) {
            String oldestKey = null;
            long oldestTs = Long.MAX_VALUE;
            for (Map.Entry<String, Long> entry : WARM_SESSIONS.entrySet()) {
                Long val = entry.getValue();
                if (val == null || now - val > WARM_SESSION_TTL_MS) {
                    WARM_SESSIONS.remove(entry.getKey(), val);
                } else if (val < oldestTs) {
                    oldestTs = val;
                    oldestKey = entry.getKey();
                }
            }
            if (WARM_SESSIONS.size() >= MAX_WARM_SESSIONS && oldestKey != null) {
                WARM_SESSIONS.remove(oldestKey);
            }
        }
        WARM_SESSIONS.put(key, now);
    }

    static void invalidateWarmSession(String origin) {
        String normOrigin = normalizeOrigin(origin);
        if (normOrigin.isEmpty()) {
            return;
        }
        String prefix = normOrigin + "\0";
        for (String key : WARM_SESSIONS.keySet()) {
            if (key.startsWith(prefix)) {
                WARM_SESSIONS.remove(key);
            }
        }
    }

    private static boolean hasDeviceSessionCookie(String origin) {
        try {
            String normOrigin = normalizeOrigin(origin);
            if (normOrigin.isEmpty()) {
                return false;
            }
            String cookies = CookieManager.getInstance().getCookie(normOrigin);
            return cookies != null && cookies.contains("dsh-x-device=");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String warmSessionKey(String origin, String token) {
        String normOrigin = normalizeOrigin(origin);
        String tokenHash = sha256Hex(token);
        if (normOrigin.isEmpty() || tokenHash.isEmpty()) {
            return "";
        }
        return normOrigin + "\0" + tokenHash;
    }

    private static String sha256Hex(String value) {
        String clean = safeTrim(value);
        if (clean.isEmpty()) {
            return "";
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(clean.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception ex) {
            return "";
        }
    }

    private static void drainResponseQuietly(HttpURLConnection conn, int status) {
        if (conn == null) {
            return;
        }
        InputStream stream = null;
        try {
            stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        } catch (Exception ignored) {
            stream = conn.getErrorStream();
        }
        if (stream == null) {
            return;
        }
        try (InputStream in = stream) {
            byte[] buf = new byte[1024];
            int drained = 0;
            int read;
            while ((read = in.read(buf)) != -1) {
                drained += read;
                if (drained >= MAX_DRAIN_BYTES) {
                    conn.disconnect();
                    return;
                }
            }
        } catch (Exception ignored) {
            conn.disconnect();
        }
    }

    private static JSONObject fetchJsonKeepAlive(
        String urlStr,
        String reqToken,
        int connectTimeoutMs,
        int readTimeoutMs
    ) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestProperty("Authorization", "Bearer " + reqToken);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                drainResponseQuietly(conn, code);
                return null;
            }
            try (InputStream in = conn.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[4096];
                int read;
                while ((read = in.read(buf)) != -1) {
                    out.write(buf, 0, read);
                }
                return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
            if (conn != null) {
                conn.disconnect();
            }
            return null;
        }
    }

    private static void performSessionBootstrap(
        String normOrigin,
        String reqToken,
        int connectTimeoutMs,
        int readTimeoutMs
    ) throws Exception {
        HttpURLConnection conn = null;
        int code;
        try {
            URL url = new URL(normOrigin + "/_dshx/api/session/bootstrap");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + reqToken);
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(0);

            code = conn.getResponseCode();
            CookieManager cookieManager = CookieManager.getInstance();
            cookieManager.setAcceptCookie(true);
            if (code >= 200 && code < 300) {
                for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
                    if (entry.getKey() != null && entry.getKey().equalsIgnoreCase("Set-Cookie") && entry.getValue() != null) {
                        for (String cookieVal : entry.getValue()) {
                            cookieManager.setCookie(normOrigin, cookieVal);
                        }
                    }
                }
                drainResponseQuietly(conn, code);
                cookieManager.flush();
                return;
            }
            drainResponseQuietly(conn, code);
            if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                // 兼容 < 0.2.1-rc.1 的旧版电脑端核心（尚无 /_dshx/api/session/bootstrap 接口）：
                // 直接将设备 Bearer Token 写入同源 dsh-x-device 会话 Cookie 后继续进入 /_dshx/open/<key>
                StringBuilder fallbackCookie = new StringBuilder();
                fallbackCookie.append("dsh-x-device=").append(reqToken).append("; Path=/; SameSite=Lax");
                if (normOrigin.toLowerCase(Locale.ROOT).startsWith("https://")) {
                    fallbackCookie.append("; Secure");
                }
                cookieManager.setCookie(normOrigin, fallbackCookie.toString());
                cookieManager.flush();
                return;
            }
        } catch (Exception ex) {
            if (conn != null) {
                conn.disconnect();
            }
            throw ex;
        }
        if (code == HttpURLConnection.HTTP_UNAUTHORIZED || code == HttpURLConnection.HTTP_FORBIDDEN) {
            invalidateWarmSession(normOrigin);
        }
        throw new IllegalStateException("Session bootstrap failed (HTTP " + code + ")");
    }

    private static String buildOpenUrl(String normOrigin, String reqKey) {
        try {
            String encodedKey = URLEncoder.encode(reqKey, StandardCharsets.UTF_8.name()).replace("+", "%20");
            return normOrigin + "/_dshx/open/" + encodedKey;
        } catch (Exception ex) {
            return normOrigin + "/_dshx/open/" + reqKey;
        }
    }

    private static String buildTargetUrl(String normOrigin, String reqKey, String reqPath) {
        if (reqPath != null && reqPath.startsWith("/_dshx/")) {
            return normOrigin + reqPath;
        }
        return buildOpenUrl(normOrigin, reqKey);
    }

    private void bootstrapAndOpen() {
        transientRetryCount = 0;
        cancelPendingTransientRetry();
        startBootstrapAndOpen();
    }

    private void startBootstrapAndOpen() {
        isPageLoadFailed = false;
        errorOverlay.setVisibility(View.GONE);
        awaitingBootstrapNav = true;
        setHeaderStatus(STATUS_LOADING);
        if (webView != null) {
            webView.stopLoading();
        }
        showLoadingOverlay();
        progressBar.setVisibility(View.VISIBLE);
        progressBar.setProgress(0);

        // 递增代次号并快照目标参数，避免快速点多条通知切实例时，旧请求的回调反过来覆盖新实例页面。
        final int gen = loadGeneration.incrementAndGet();
        final String reqOrigin = normalizeOrigin(targetOrigin);
        final String reqPath = targetPath;
        final String reqKey = instanceKey;
        final String reqToken = bearerToken;
        final String openUrl = buildTargetUrl(reqOrigin, reqKey, reqPath);

        // 命中进程内会话预热缓存且同源 Cookie 有效：跳过阻塞 bootstrap POST，立即加载实例页面。
        if (isSessionWarm(reqOrigin, reqToken) && hasDeviceSessionCookie(reqOrigin)) {
            currentLoadUsedWarmCache = true;
            awaitingBootstrapNav = false;
            webView.loadUrl(openUrl);
            if (needsWarmRefresh(reqOrigin, reqToken)) {
                final Context appCtx = getApplicationContext();
                executor.execute(() -> prewarmSessionSync(appCtx, reqOrigin, reqToken));
            }
            return;
        }
        currentLoadUsedWarmCache = false;

        executor.execute(() -> {
            try {
                performSessionBootstrap(reqOrigin, reqToken, 10_000, 10_000);
                markSessionWarm(reqOrigin, reqToken);

                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed() && loadGeneration.get() == gen) {
                        awaitingBootstrapNav = false;
                        webView.loadUrl(openUrl);
                    }
                });
            } catch (Exception ex) {
                invalidateWarmSession(reqOrigin);
                String msg = ex.getMessage() != null ? ex.getMessage() : "Connection failed";
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed() && loadGeneration.get() == gen) {
                        showError(msg);
                    }
                });
            }
        });
    }

    private LinearLayout buildLoadingOverlay() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(colorBg());
        layout.setClickable(true);
        layout.setFocusable(true);
        int outerPad = dp(28);
        layout.setPadding(outerPad, outerPad, outerPad, outerPad);

        loadingBrandWrap = new FrameLayout(this);
        loadingBrandHalo = new View(this);
        loadingBrandHalo.setBackground(makeRoundedRect(colorAccentSoft(), dp(1), colorAccentRing(), dp(22)));
        loadingBrandWrap.addView(loadingBrandHalo, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        loadingBrandBadge = new FrameLayout(this);
        loadingBrandBadge.setBackground(makeRoundedRect(colorAccent(), 0, 0, dp(16)));
        loadingBrandBadge.setElevation(dp(3));

        loadingBrandText = new TextView(this);
        loadingBrandText.setText("DX");
        loadingBrandText.setTextColor(colorPrimaryBtnFg());
        loadingBrandText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f);
        loadingBrandText.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        loadingBrandText.setLetterSpacing(0.04f);
        loadingBrandText.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams brandTextParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        brandTextParams.gravity = Gravity.CENTER;
        loadingBrandBadge.addView(loadingBrandText, brandTextParams);

        FrameLayout.LayoutParams badgeParams = new FrameLayout.LayoutParams(dp(56), dp(56));
        badgeParams.gravity = Gravity.CENTER;
        loadingBrandWrap.addView(loadingBrandBadge, badgeParams);

        LinearLayout.LayoutParams brandWrapParams = new LinearLayout.LayoutParams(dp(72), dp(72));
        brandWrapParams.bottomMargin = dp(20);
        layout.addView(loadingBrandWrap, brandWrapParams);

        loadingTitleView = new TextView(this);
        loadingTitleView.setText(resolveLoadingTitle());
        loadingTitleView.setTextColor(colorText());
        loadingTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        loadingTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        loadingTitleView.setGravity(Gravity.CENTER);
        loadingTitleView.setMaxLines(2);
        loadingTitleView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        titleParams.bottomMargin = dp(10);
        layout.addView(loadingTitleView, titleParams);

        LinearLayout statusRow = new LinearLayout(this);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusRow.setGravity(Gravity.CENTER);

        loadingSpinner = new ProgressBar(this, null, android.R.attr.progressBarStyle);
        loadingSpinner.setIndeterminate(true);
        loadingSpinner.setIndeterminateTintList(ColorStateList.valueOf(colorAccent()));
        LinearLayout.LayoutParams spinnerParams = new LinearLayout.LayoutParams(dp(24), dp(24));
        spinnerParams.rightMargin = dp(8);
        statusRow.addView(loadingSpinner, spinnerParams);

        loadingSubtitleView = new TextView(this);
        loadingSubtitleView.setText("首次加载取决于网络延迟");
        loadingSubtitleView.setTextColor(colorMuted());
        loadingSubtitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        loadingSubtitleView.setGravity(Gravity.CENTER_VERTICAL);
        statusRow.addView(loadingSubtitleView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        LinearLayout.LayoutParams statusRowParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        statusRowParams.bottomMargin = dp(26);
        layout.addView(statusRow, statusRowParams);

        loadingBackBtn = makeActionPill("返回控制台", colorPillBg(), colorMuted(), dp(1), colorDivider());
        loadingBackBtn.setOnClickListener(v -> returnToConsole());
        LinearLayout.LayoutParams backParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        layout.addView(loadingBackBtn, backParams);

        return layout;
    }

    private void startLoadingBrandAnimation() {
        stopLoadingBrandAnimation(true);
        if (loadingBrandWrap == null) {
            return;
        }
        PropertyValuesHolder alpha = PropertyValuesHolder.ofFloat(View.ALPHA, 0.72f, 1.0f);
        PropertyValuesHolder scaleX = PropertyValuesHolder.ofFloat(View.SCALE_X, 0.97f, 1.02f);
        PropertyValuesHolder scaleY = PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.97f, 1.02f);
        loadingBrandAnimator = ObjectAnimator.ofPropertyValuesHolder(loadingBrandWrap, alpha, scaleX, scaleY);
        loadingBrandAnimator.setDuration(1100L);
        loadingBrandAnimator.setRepeatCount(ValueAnimator.INFINITE);
        loadingBrandAnimator.setRepeatMode(ValueAnimator.REVERSE);
        loadingBrandAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        loadingBrandAnimator.start();
    }

    private void stopLoadingBrandAnimation(boolean resetVisual) {
        if (loadingBrandAnimator != null) {
            loadingBrandAnimator.cancel();
            loadingBrandAnimator = null;
        }
        if (resetVisual) {
            resetLoadingBrandVisualState();
        }
    }

    private void resetLoadingBrandVisualState() {
        if (loadingBrandWrap != null) {
            loadingBrandWrap.setAlpha(1f);
            loadingBrandWrap.setScaleX(1f);
            loadingBrandWrap.setScaleY(1f);
        }
    }

    private String resolveLoadingTitle() {
        return !instanceTitle.isEmpty() ? instanceTitle : "正在连接实例...";
    }

    private void showLoadingOverlay() {
        loadingOverlayDismissed = false;
        if (loadingTitleView != null) {
            loadingTitleView.setText(resolveLoadingTitle());
        }
        if (loadingOverlay != null) {
            loadingOverlay.animate().cancel();
            loadingOverlay.setAlpha(1f);
            loadingOverlay.setScaleX(1f);
            loadingOverlay.setScaleY(1f);
            loadingOverlay.setVisibility(View.VISIBLE);
        }
        startLoadingBrandAnimation();
    }

    private void hideLoadingOverlay() {
        hideLoadingOverlay(false);
    }

    private void hideLoadingOverlay(boolean immediate) {
        if (loadingOverlay == null || loadingOverlay.getVisibility() != View.VISIBLE) {
            loadingOverlayDismissed = true;
            stopLoadingBrandAnimation(true);
            return;
        }
        if (loadingOverlayDismissed && !immediate) {
            return;
        }
        loadingOverlayDismissed = true;
        loadingOverlay.animate().cancel();
        if (immediate) {
            stopLoadingBrandAnimation(true);
            loadingOverlay.setAlpha(1f);
            loadingOverlay.setScaleX(1f);
            loadingOverlay.setScaleY(1f);
            loadingOverlay.setVisibility(View.GONE);
            return;
        }
        stopLoadingBrandAnimation(false);
        loadingOverlay.animate()
            .alpha(0f)
            .scaleX(0.985f)
            .scaleY(0.985f)
            .setDuration(180L)
            .setInterpolator(new DecelerateInterpolator())
            .withEndAction(() -> {
                if (loadingOverlayDismissed && loadingOverlay != null) {
                    loadingOverlay.setVisibility(View.GONE);
                    loadingOverlay.setAlpha(1f);
                    loadingOverlay.setScaleX(1f);
                    loadingOverlay.setScaleY(1f);
                    resetLoadingBrandVisualState();
                }
            })
            .start();
    }

    private LinearLayout buildErrorOverlay() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(colorBg());
        int outerPad = dp(24);
        layout.setPadding(outerPad, outerPad, outerPad, outerPad);

        errorCard = new LinearLayout(this);
        errorCard.setOrientation(LinearLayout.VERTICAL);
        errorCard.setGravity(Gravity.CENTER_HORIZONTAL);
        errorCard.setBackground(makeRoundedRect(colorCard(), dp(1), colorDivider(), dp(20)));
        errorCard.setPadding(dp(24), dp(28), dp(24), dp(24));
        errorCard.setElevation(dp(2));

        errorBadge = new FrameLayout(this);
        errorBadge.setBackground(makeCircle(colorDangerSoft()));
        errorAlertIcon = new VectorIconView(this, ICON_ALERT, colorDanger(), 1.9f);
        FrameLayout.LayoutParams iconLp = new FrameLayout.LayoutParams(dp(24), dp(24));
        iconLp.gravity = Gravity.CENTER;
        errorBadge.addView(errorAlertIcon, iconLp);
        LinearLayout.LayoutParams badgeParams = new LinearLayout.LayoutParams(dp(52), dp(52));
        badgeParams.bottomMargin = dp(16);
        errorCard.addView(errorBadge, badgeParams);

        errorTitleView = new TextView(this);
        errorTitleView.setText("无法连接到实例");
        errorTitleView.setTextColor(colorText());
        errorTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        errorTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        errorTitleView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        titleParams.bottomMargin = dp(6);
        errorCard.addView(errorTitleView, titleParams);

        errorHintView = new TextView(this);
        errorHintView.setText("电脑端可能已重启、更换端口，或当前网络不可达。");
        errorHintView.setTextColor(colorMuted());
        errorHintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        errorHintView.setLineSpacing(0f, 1.35f);
        errorHintView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        hintParams.bottomMargin = dp(14);
        errorCard.addView(errorHintView, hintParams);

        errorMessageView = new TextView(this);
        errorMessageView.setBackground(makeRoundedRect(colorPillBg(), 0, 0, dp(10)));
        errorMessageView.setPadding(dp(12), dp(9), dp(12), dp(9));
        errorMessageView.setTextColor(colorMuted());
        errorMessageView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        errorMessageView.setTypeface(Typeface.MONOSPACE);
        errorMessageView.setMaxLines(3);
        errorMessageView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        errorMessageView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams msgParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        msgParams.bottomMargin = dp(20);
        errorCard.addView(errorMessageView, msgParams);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.setGravity(Gravity.CENTER);

        errorBackBtn = new TextView(this);
        errorBackBtn.setText("返回控制台");
        errorBackBtn.setTextColor(colorText());
        errorBackBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        errorBackBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        errorBackBtn.setGravity(Gravity.CENTER);
        errorBackBtn.setSingleLine(true);
        errorBackBtn.setClickable(true);
        errorBackBtn.setFocusable(true);
        errorBackBtn.setBackground(makeRippleDrawable(colorPillBg(), dp(12), dp(1), colorDivider()));
        errorBackBtn.setOnClickListener(v -> returnToConsole());
        LinearLayout.LayoutParams backParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
        backParams.rightMargin = dp(5);
        btnRow.addView(errorBackBtn, backParams);

        errorRetryBtn = new TextView(this);
        errorRetryBtn.setText("重试");
        errorRetryBtn.setTextColor(colorPrimaryBtnFg());
        errorRetryBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        errorRetryBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        errorRetryBtn.setGravity(Gravity.CENTER);
        errorRetryBtn.setSingleLine(true);
        errorRetryBtn.setClickable(true);
        errorRetryBtn.setFocusable(true);
        errorRetryBtn.setBackground(makeRippleDrawable(colorPrimaryBtnBg(), dp(12), 0, 0));
        errorRetryBtn.setOnClickListener(v -> reloadInstance());
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
        retryParams.leftMargin = dp(5);
        btnRow.addView(errorRetryBtn, retryParams);

        LinearLayout.LayoutParams btnRowParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        errorCard.addView(btnRow, btnRowParams);

        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        layout.addView(errorCard, cardParams);
        return layout;
    }

    private TextView makeActionPill(String label, int fillColor, int textColor, int strokePx, int strokeColor) {
        TextView btn = new TextView(this);
        btn.setText(label);
        btn.setTextColor(textColor);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        btn.setGravity(Gravity.CENTER);
        btn.setMinHeight(dp(40));
        btn.setPadding(dp(20), 0, dp(20), 0);
        btn.setBackground(makeRippleDrawable(fillColor, dp(999), strokePx, strokeColor));
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    private void showError(String message) {
        isPageLoadFailed = true;
        awaitingBootstrapNav = false;
        setHeaderStatus(STATUS_ERROR);
        hideLoadingOverlay(true);
        progressBar.setVisibility(View.GONE);
        errorMessageView.setText(message);
        errorOverlay.setVisibility(View.VISIBLE);
    }

    private void openExternal(@Nullable Uri uri) {
        if (uri == null) {
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
        }
    }

    private Drawable makeRippleDrawable(int fillColor, int radiusPx, int strokeWidthPx, int strokeColor) {
        GradientDrawable content = makeRoundedRect(fillColor, strokeWidthPx, strokeColor, radiusPx);
        GradientDrawable mask = makeRoundedRect(Color.WHITE, 0, 0, radiusPx);
        int rippleColor = darkTheme ? Color.argb(38, 255, 255, 255) : Color.argb(26, 15, 23, 42);
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), content, mask);
    }

    private GradientDrawable makeRoundedRect(int fillColor, int strokeWidthPx, int strokeColor, int radiusPx) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fillColor);
        drawable.setCornerRadius(radiusPx);
        if (strokeWidthPx > 0) {
            drawable.setStroke(strokeWidthPx, strokeColor);
        }
        return drawable;
    }

    private GradientDrawable makeCircle(int fillColor) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setShape(GradientDrawable.OVAL);
        drawable.setColor(fillColor);
        return drawable;
    }

    private ThemePalette palette() {
        return activePalette != null ? activePalette : resolveThemePalette(themePreset, darkTheme);
    }

    private int colorBg() {
        return parseHexColorOrDefault(overrideBgColorHex, palette().bg);
    }

    private int colorBarBg() {
        return parseHexColorOrDefault(overrideBarColorHex, palette().barBg);
    }

    private int colorCard() {
        return palette().card;
    }

    private int colorPillBg() {
        return palette().pillBg;
    }

    private int colorText() {
        return palette().text;
    }

    private int colorMuted() {
        return palette().muted;
    }

    private int colorDivider() {
        return palette().divider;
    }

    private int colorAccent() {
        return parseHexColorOrDefault(overrideAccentColorHex, palette().accent);
    }

    private int colorAccentSoft() {
        int accent = colorAccent();
        return Color.argb(darkTheme ? 30 : 22, Color.red(accent), Color.green(accent), Color.blue(accent));
    }

    private int colorAccentRing() {
        int accent = colorAccent();
        return Color.argb(darkTheme ? 56 : 40, Color.red(accent), Color.green(accent), Color.blue(accent));
    }

    private int colorPrimaryBtnBg() {
        return colorAccent();
    }

    private int colorPrimaryBtnFg() {
        ThemePalette p = palette();
        int resolvedAccent = colorAccent();
        if (resolvedAccent == p.accent) {
            return p.accentFg;
        }
        return isDarkColor(resolvedAccent) ? Color.WHITE : Color.parseColor("#081224");
    }

    private int colorGreen() {
        return darkTheme ? Color.parseColor("#4ADE80") : Color.parseColor("#16A34A");
    }

    private int colorDanger() {
        return darkTheme ? Color.parseColor("#F2797F") : Color.parseColor("#E11D48");
    }

    private int colorDangerSoft() {
        return darkTheme ? Color.argb(36, 242, 121, 127) : Color.argb(24, 225, 29, 72);
    }

    private static String decodeKeyFromPath(String path) {
        if (path == null || !path.startsWith("/_dshx/open/")) {
            return "";
        }
        String rest = path.substring("/_dshx/open/".length());
        int slashIdx = rest.indexOf('/');
        String encoded = slashIdx >= 0 ? rest.substring(0, slashIdx) : rest;
        try {
            return safeTrim(URLDecoder.decode(encoded, StandardCharsets.UTF_8.name()));
        } catch (Exception ex) {
            return safeTrim(encoded);
        }
    }

    private static String readResponseBody(InputStream in) throws Exception {
        if (in == null) {
            return "{}";
        }
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
        }
        return sb.toString();
    }

    private static String buildOrigin(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null) {
            return "";
        }
        int port = uri.getPort();
        if (port == -1 || ("http".equalsIgnoreCase(scheme) && port == 80) || ("https".equalsIgnoreCase(scheme) && port == 443)) {
            return scheme + "://" + host;
        }
        return scheme + "://" + host + ":" + port;
    }

    private static String normalizeOrigin(String value) {
        String clean = safeTrim(value);
        while (clean.endsWith("/")) {
            clean = clean.substring(0, clean.length() - 1);
        }
        return clean;
    }

    private static String safeTrim(String value) {
        return value == null ? "" : value.trim();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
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

    @Override
    protected void onDestroy() {
        dismissInstanceSwitcherDialog();
        unregisterNetworkCallbackSafe();
        cancelPendingTransientRetry();
        executor.shutdownNow();
        stopLoadingBrandAnimation(true);
        if (loadingOverlay != null) {
            loadingOverlay.animate().cancel();
        }
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        if (webView != null) {
            ViewParent parent = webView.getParent();
            if (parent instanceof ViewGroup) {
                ((ViewGroup) parent).removeView(webView);
            }
            Context wvCtx = webView.getContext();
            if (wvCtx instanceof MutableContextWrapper) {
                ((MutableContextWrapper) wvCtx).setBaseContext(getApplicationContext());
            }
            webView.stopLoading();
            webView.setWebChromeClient(null);
            webView.setWebViewClient(new WebViewClient());
            webView.setDownloadListener(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
