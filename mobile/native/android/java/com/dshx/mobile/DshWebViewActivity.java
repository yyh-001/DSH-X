package com.dshx.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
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
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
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
    private static final int ICON_ALERT = 7;

    private static final int STATUS_LOADING = 0;
    private static final int STATUS_READY = 1;
    private static final int STATUS_ERROR = 2;

    private static final int ERROR_NETWORK_CHANGED = -21;
    private static final long TRANSIENT_RETRY_DELAY_MS = 700L;
    private static final int PREWARM_CONNECT_TIMEOUT_MS = 3_000;
    private static final int PREWARM_READ_TIMEOUT_MS = 5_000;
    private static final long WARM_SESSION_TTL_MS = 10L * 60L * 1000L;
    private static final long WARM_SESSION_REFRESH_MS = 5L * 60L * 1000L;
    private static final int MAX_WARM_SESSIONS = 32;
    private static final ConcurrentHashMap<String, Long> WARM_SESSIONS = new ConcurrentHashMap<>();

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
    private LinearLayout consoleBarRow;
    private View consoleBarDivider;
    private LinearLayout consoleBackBtn;
    private VectorIconView consoleBackIcon;
    private TextView consoleBackLabel;
    private View headerStatusDot;
    private TextView headerTitleView;
    private FrameLayout consoleReloadBtn;
    private VectorIconView consoleReloadIcon;
    private int headerStatusState = STATUS_LOADING;

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout loadingOverlay;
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
    private int transientRetryCount = 0;
    private Runnable pendingTransientRetry;

    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    private ValueCallback<Uri[]> pendingFileCallback;
    private ActivityResultLauncher<Intent> fileChooserLauncher;

    private String hostId = "";
    private String hostName = "";
    private String targetOrigin = "";
    private String instanceKey = "";
    private String bearerToken = "";
    private String instanceTitle = "";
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
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(colorBg());

        LinearLayout consoleBar = buildConsoleBar();
        root.addView(consoleBar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        FrameLayout contentWrap = new FrameLayout(this);

        webView = new WebView(this);
        webView.setBackgroundColor(colorBg());
        contentWrap.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        loadingOverlay = buildLoadingOverlay();
        contentWrap.addView(loadingOverlay, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgressTintList(ColorStateList.valueOf(colorAccent()));
        progressBar.setProgressBackgroundTintList(ColorStateList.valueOf(Color.TRANSPARENT));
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
        configureWebView();
        registerNetworkCallbackSafe();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    returnToConsole();
                }
            }
        });

        if (targetOrigin.isEmpty() || instanceKey.isEmpty() || bearerToken.isEmpty()) {
            showError("Missing host origin, instance key, or device token.");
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
        setIntent(intent);
        String prevOrigin = targetOrigin;
        String prevKey = instanceKey;
        String prevToken = bearerToken;
        applyIntentExtras(intent);
        applySystemBarColors();
        updateHeaderTitle();

        if (fromNotification && instanceKey.isEmpty()) {
            returnToConsole();
            return;
        }
        if (targetOrigin.isEmpty() || instanceKey.isEmpty() || bearerToken.isEmpty()) {
            showError("Missing host origin, instance key, or device token.");
            return;
        }
        // 已停留在同一实例且页面正常时避免整页刷新打断输入；切到新实例或处于报错状态才重新引导加载。
        boolean targetChanged = !targetOrigin.equals(prevOrigin)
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
        instanceKey = safeTrim(intent.getStringExtra(EXTRA_INSTANCE_KEY));
        bearerToken = safeTrim(intent.getStringExtra(EXTRA_TOKEN));
        instanceTitle = safeTrim(intent.getStringExtra(EXTRA_TITLE));
        fromNotification = intent.getBooleanExtra(EXTRA_FROM_NOTIFICATION, false);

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
        consoleBackBtn.setOnClickListener(v -> returnToConsole());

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

        // 中部：实时状态点 + 实例标题（单行省略）
        LinearLayout centerWrap = new LinearLayout(this);
        centerWrap.setOrientation(LinearLayout.HORIZONTAL);
        centerWrap.setGravity(Gravity.CENTER);
        centerWrap.setPadding(dp(8), 0, dp(8), 0);

        headerStatusDot = new View(this);
        headerStatusDot.setBackground(makeCircle(colorAccent()));
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(7), dp(7));
        dotLp.rightMargin = dp(6);
        centerWrap.addView(headerStatusDot, dotLp);

        headerTitleView = new TextView(this);
        headerTitleView.setText(resolveHeaderTitle());
        headerTitleView.setTextColor(colorText());
        headerTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        headerTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        headerTitleView.setSingleLine(true);
        headerTitleView.setMaxLines(1);
        headerTitleView.setEllipsize(TextUtils.TruncateAt.END);
        centerWrap.addView(headerTitleView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        consoleBarRow.addView(centerWrap, new LinearLayout.LayoutParams(
            0,
            ViewGroup.LayoutParams.MATCH_PARENT,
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

    /**
     * 返回控制台：从通知冷启动直达实例时栈底没有 MainActivity（isTaskRoot 为真），
     * 直接 finish 会退出到桌面，因此主动拉起 MainActivity 并透传当前主机上下文。
     */
    private void returnToConsole() {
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
        if (headerTitleView != null) {
            headerTitleView.setTextColor(colorText());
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

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        WebSettings settings = webView.getSettings();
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
                        }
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

    private static void performSessionBootstrap(
        String normOrigin,
        String reqToken,
        int connectTimeoutMs,
        int readTimeoutMs
    ) throws Exception {
        HttpURLConnection conn = null;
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

            int code = conn.getResponseCode();
            CookieManager cookieManager = CookieManager.getInstance();
            cookieManager.setAcceptCookie(true);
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
            } else if (code < 200 || code >= 300) {
                if (code == HttpURLConnection.HTTP_UNAUTHORIZED || code == HttpURLConnection.HTTP_FORBIDDEN) {
                    invalidateWarmSession(normOrigin);
                }
                throw new IllegalStateException("Session bootstrap failed (HTTP " + code + ")");
            } else {
                for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
                    if (entry.getKey() != null && entry.getKey().equalsIgnoreCase("Set-Cookie") && entry.getValue() != null) {
                        for (String cookieVal : entry.getValue()) {
                            cookieManager.setCookie(normOrigin, cookieVal);
                        }
                    }
                }
                cookieManager.flush();
            }
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static String buildOpenUrl(String normOrigin, String reqKey) {
        try {
            String encodedKey = URLEncoder.encode(reqKey, StandardCharsets.UTF_8.name()).replace("+", "%20");
            return normOrigin + "/_dshx/open/" + encodedKey;
        } catch (Exception ex) {
            return normOrigin + "/_dshx/open/" + reqKey;
        }
    }

    private void bootstrapAndOpen() {
        transientRetryCount = 0;
        cancelPendingTransientRetry();
        startBootstrapAndOpen();
    }

    private void startBootstrapAndOpen() {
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
        final String reqKey = instanceKey;
        final String reqToken = bearerToken;
        final String openUrl = buildOpenUrl(reqOrigin, reqKey);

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

        loadingSpinner = new ProgressBar(this, null, android.R.attr.progressBarStyle);
        loadingSpinner.setIndeterminate(true);
        loadingSpinner.setIndeterminateTintList(ColorStateList.valueOf(colorAccent()));
        LinearLayout.LayoutParams spinnerParams = new LinearLayout.LayoutParams(dp(36), dp(36));
        spinnerParams.bottomMargin = dp(18);
        layout.addView(loadingSpinner, spinnerParams);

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
        titleParams.bottomMargin = dp(6);
        layout.addView(loadingTitleView, titleParams);

        loadingSubtitleView = new TextView(this);
        loadingSubtitleView.setText("首次加载取决于网络延迟");
        loadingSubtitleView.setTextColor(colorMuted());
        loadingSubtitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        loadingSubtitleView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        subParams.bottomMargin = dp(24);
        layout.addView(loadingSubtitleView, subParams);

        loadingBackBtn = makeActionPill("返回控制台", colorPillBg(), colorMuted(), dp(1), colorDivider());
        loadingBackBtn.setOnClickListener(v -> returnToConsole());
        LinearLayout.LayoutParams backParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        layout.addView(loadingBackBtn, backParams);

        return layout;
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
            loadingOverlay.setVisibility(View.VISIBLE);
        }
    }

    private void hideLoadingOverlay() {
        hideLoadingOverlay(false);
    }

    private void hideLoadingOverlay(boolean immediate) {
        if (loadingOverlay == null || loadingOverlay.getVisibility() != View.VISIBLE) {
            loadingOverlayDismissed = true;
            return;
        }
        if (loadingOverlayDismissed && !immediate) {
            return;
        }
        loadingOverlayDismissed = true;
        loadingOverlay.animate().cancel();
        if (immediate) {
            loadingOverlay.setAlpha(1f);
            loadingOverlay.setVisibility(View.GONE);
            return;
        }
        loadingOverlay.animate()
            .alpha(0f)
            .setDuration(140L)
            .withEndAction(() -> {
                if (loadingOverlayDismissed && loadingOverlay != null) {
                    loadingOverlay.setVisibility(View.GONE);
                    loadingOverlay.setAlpha(1f);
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
        awaitingBootstrapNav = false;
        setHeaderStatus(STATUS_ERROR);
        hideLoadingOverlay(true);
        progressBar.setVisibility(View.GONE);
        errorMessageView.setText(message);
        errorOverlay.setVisibility(View.VISIBLE);
    }

    private void openExternal(Uri uri) {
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
    protected void onDestroy() {
        unregisterNetworkCallbackSafe();
        cancelPendingTransientRetry();
        executor.shutdownNow();
        if (loadingOverlay != null) {
            loadingOverlay.animate().cancel();
        }
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
