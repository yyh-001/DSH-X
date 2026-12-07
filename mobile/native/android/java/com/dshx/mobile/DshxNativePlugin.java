package com.dshx.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;

@CapacitorPlugin(
    name = "DshxNative",
    permissions = {
        @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera"),
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class DshxNativePlugin extends Plugin {
    private static final String UPDATE_APK_FILENAME = "dsh-x-update.apk";
    private static final String STATE_PREFS_NAME = "dshx_mobile_state";
    private static final String NOTICE_SYNC_PREFS_NAME = "dshx_notice_sync";
    private static final int MAX_HOSTS_JSON_BYTES = 64 * 1024;
    private static final int MAX_SNAPSHOT_JSON_BYTES = 256 * 1024;
    private static final int MAX_APPEARANCE_JSON_CHARS = 2048;
    private static final int MAX_STATE_ID_CHARS = 256;
    private static final long WEBVIEW_PREWARM_DELAY_MS = 600L;
    private final ExecutorService updateExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService prewarmExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable pendingWebViewPrewarm;
    private final Object launchTargetLock = new Object();
    private final Object networkStateLock = new Object();
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private Boolean lastOnline;
    private String lastTransport;
    private JSObject pendingLaunchTarget;
    private Intent lastCapturedIntent;
    private SecureTokenStore tokenStore;

    @Override
    public void load() {
        tokenStore = new SecureTokenStore(getContext());
        NoticeSyncService.ensureChannels(getContext());
        registerNetworkCallbackSafe();
        // 冷启动时显式捕获启动 Intent，不依赖 BridgeActivity 内部是否顺带回调 onNewIntent。
        Activity activity = getActivity();
        if (activity != null) {
            captureLaunchTarget(activity.getIntent());
        }
        // 延迟 600ms 惰性预热单槽 WebView，避免与首页冷启动争抢主线程与内存。
        scheduleWebViewPrewarm(WEBVIEW_PREWARM_DELAY_MS);
    }

    private synchronized void scheduleWebViewPrewarm(long delayMs) {
        Context ctx = getContext();
        if (ctx == null) {
            return;
        }
        final Context appCtx = ctx.getApplicationContext();
        if (appCtx == null) {
            return;
        }
        cancelWebViewPrewarm();
        pendingWebViewPrewarm = () -> {
            synchronized (DshxNativePlugin.this) {
                pendingWebViewPrewarm = null;
            }
            DshWebViewActivity.prewarmWebView(appCtx);
        };
        mainHandler.postDelayed(pendingWebViewPrewarm, Math.max(0L, delayMs));
    }

    private synchronized void cancelWebViewPrewarm() {
        if (pendingWebViewPrewarm != null) {
            mainHandler.removeCallbacks(pendingWebViewPrewarm);
            pendingWebViewPrewarm = null;
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        captureLaunchTarget(intent);
    }

    @Override
    protected void handleOnDestroy() {
        cancelWebViewPrewarm();
        unregisterNetworkCallbackSafe();
        updateExecutor.shutdownNow();
        prewarmExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private void registerNetworkCallbackSafe() {
        if (networkCallback != null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            return;
        }
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_NETWORK_STATE)
            != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getApplicationContext()
                .getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return;
            }
            Network initialNet = cm.getActiveNetwork();
            NetworkCapabilities initialCaps = initialNet != null ? cm.getNetworkCapabilities(initialNet) : null;
            boolean initialOnline = isCapabilitiesOnline(initialCaps);
            String initialTransport = resolveTransport(initialOnline, initialCaps);
            synchronized (networkStateLock) {
                lastOnline = initialOnline;
                lastTransport = initialTransport;
            }

            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    NetworkCapabilities caps = null;
                    try {
                        caps = cm.getNetworkCapabilities(network);
                    } catch (RuntimeException ignored) {
                    }
                    boolean online = caps == null || isCapabilitiesOnline(caps);
                    String transport = resolveTransport(online, caps);
                    emitNetworkChangeIfNeeded(online, transport);
                }

                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities networkCapabilities) {
                    boolean online = isCapabilitiesOnline(networkCapabilities);
                    String transport = resolveTransport(online, networkCapabilities);
                    emitNetworkChangeIfNeeded(online, transport);
                }

                @Override
                public void onLost(Network network) {
                    NetworkCapabilities activeCaps = null;
                    try {
                        Network active = cm.getActiveNetwork();
                        if (active != null) {
                            activeCaps = cm.getNetworkCapabilities(active);
                        }
                    } catch (RuntimeException ignored) {
                    }
                    boolean online = isCapabilitiesOnline(activeCaps);
                    String transport = resolveTransport(online, activeCaps);
                    emitNetworkChangeIfNeeded(online, transport);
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

    private static boolean isCapabilitiesOnline(@Nullable NetworkCapabilities caps) {
        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private static String resolveTransport(boolean online, @Nullable NetworkCapabilities caps) {
        if (!online) {
            return "none";
        }
        if (caps == null) {
            return "other";
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            return "vpn";
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
            return "wifi";
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
            return "cellular";
        }
        return "other";
    }

    private void emitNetworkChangeIfNeeded(boolean online, String transport) {
        boolean changed;
        synchronized (networkStateLock) {
            changed = lastOnline == null
                || lastOnline != online
                || !transport.equals(lastTransport);
            if (!changed) {
                return;
            }
            lastOnline = online;
            lastTransport = transport;
        }
        if (online) {
            NoticeSyncService.notifyNetworkRestored();
        }
        JSObject payload = new JSObject();
        payload.put("online", online);
        payload.put("transport", transport);
        notifyListeners("networkChanged", payload);
    }

    /**
     * 捕获由通知或 DshWebViewActivity 返回透传给 MainActivity 的主机/实例上下文，
     * 同时写入待消费槽位并走 retainUntilConsumed 事件通知前端，确保冷/热启动都不丢上下文。
     */
    private void captureLaunchTarget(Intent intent) {
        if (intent == null) {
            return;
        }
        String hostId = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_HOST_ID));
        String hostName = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_HOST_NAME));
        String origin = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_ORIGIN));
        String instanceKey = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY));
        String title = safeTrim(intent.getStringExtra(DshWebViewActivity.EXTRA_TITLE));
        boolean fromNotification = intent.getBooleanExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION, false);
        if (!fromNotification && hostId.isEmpty() && origin.isEmpty() && instanceKey.isEmpty()) {
            return;
        }
        JSObject target = new JSObject();
        target.put("hasTarget", true);
        target.put("hostId", hostId);
        target.put("hostName", hostName);
        target.put("origin", origin);
        target.put("instanceKey", instanceKey);
        target.put("title", title);
        target.put("fromNotification", fromNotification);
        synchronized (launchTargetLock) {
            // BridgeActivity.load() 在冷启动时会依次触发 load() 与 onNewIntent(getIntent())，
            // 对同一个未消费的 Intent 实例去重，避免重复入队 notificationTarget 事件。
            if (intent == lastCapturedIntent && pendingLaunchTarget != null) {
                return;
            }
            pendingLaunchTarget = target;
            lastCapturedIntent = intent;
        }
        notifyListeners("notificationTarget", target, true);
    }

    @PluginMethod
    public void consumeLaunchTarget(PluginCall call) {
        JSObject target;
        synchronized (launchTargetLock) {
            target = pendingLaunchTarget;
            pendingLaunchTarget = null;
            lastCapturedIntent = null;
        }
        Activity activity = getActivity();
        if (activity != null) {
            clearLaunchTargetExtras(activity.getIntent());
        }
        if (target != null) {
            call.resolve(target);
            return;
        }
        JSObject empty = new JSObject();
        empty.put("hasTarget", false);
        call.resolve(empty);
    }

    private static void clearLaunchTargetExtras(Intent intent) {
        if (intent == null) {
            return;
        }
        intent.removeExtra(DshWebViewActivity.EXTRA_HOST_ID);
        intent.removeExtra(DshWebViewActivity.EXTRA_HOST_NAME);
        intent.removeExtra(DshWebViewActivity.EXTRA_ORIGIN);
        intent.removeExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY);
        intent.removeExtra(DshWebViewActivity.EXTRA_TITLE);
        intent.removeExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION);
    }

    @PluginMethod
    public void notifyNetworkOnline(PluginCall call) {
        NoticeSyncService.notifyNetworkRestored();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 提前在后台为目标主机预热 WebView HttpOnly 会话 Cookie，降低打开实例时的首屏等待。 */
    @PluginMethod
    public void prewarmSession(PluginCall call) {
        String origin = safeTrim(call.getString("origin", ""));
        String token = safeTrim(call.getString("token", ""));
        String lowerOrigin = origin.toLowerCase(Locale.ROOT);
        if (origin.isEmpty() || token.isEmpty()
            || (!lowerOrigin.startsWith("http://") && !lowerOrigin.startsWith("https://"))) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("cached", false);
            call.resolve(ret);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("cached", false);
            call.resolve(ret);
            return;
        }
        Context appContext = ctx.getApplicationContext();
        scheduleWebViewPrewarm(WEBVIEW_PREWARM_DELAY_MS);
        try {
            prewarmExecutor.execute(() -> {
                if (DshWebViewActivity.isSessionFreshlyWarm(origin, token)) {
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("cached", true);
                    call.resolve(ret);
                    return;
                }
                boolean ok = DshWebViewActivity.prewarmSessionSync(appContext, origin, token);
                JSObject ret = new JSObject();
                ret.put("ok", ok);
                ret.put("cached", false);
                call.resolve(ret);
            });
        } catch (Exception ex) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("cached", false);
            call.resolve(ret);
        }
    }

    private static String safeTrim(String value) {
        return value == null ? "" : value.trim();
    }

    @PluginMethod
    public void getPlatformInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("platform", "android");
        call.resolve(ret);
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("platform", "android");
        try {
            PackageManager pm = getContext().getPackageManager();
            PackageInfo info = pm.getPackageInfo(getContext().getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            ret.put("versionName", info.versionName != null ? info.versionName : "");
            ret.put("versionCode", versionCode);
        } catch (Exception ex) {
            ret.put("versionName", "");
            ret.put("versionCode", 0);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String clean = rawUrl != null ? rawUrl.trim() : "";
        if (!clean.startsWith("https://") && !clean.startsWith("http://")) {
            call.reject("Invalid URL scheme");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(clean));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception ex) {
            call.reject("Failed to open URL: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String cleanUrl = rawUrl != null ? rawUrl.trim() : "";
        if (!cleanUrl.startsWith("https://")) {
            call.reject("APK download URL must use HTTPS");
            return;
        }
        String rawSha = call.getString("expectedSha256", "");
        String expectedSha256 = normalizeSha256(rawSha);

        updateExecutor.execute(() -> {
            File cacheDir = getContext().getCacheDir();
            File tmpFile = new File(cacheDir, UPDATE_APK_FILENAME + ".part");
            File targetFile = new File(cacheDir, UPDATE_APK_FILENAME);
            HttpURLConnection conn = null;
            try {
                if (tmpFile.exists()) {
                    tmpFile.delete();
                }

                String currentUrl = cleanUrl;
                for (int redirect = 0; redirect < 6; redirect++) {
                    URL url = new URL(currentUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15_000);
                    conn.setReadTimeout(30_000);
                    conn.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream");
                    conn.setRequestProperty("User-Agent", "DSH-X-Mobile");
                    int status = conn.getResponseCode();
                    if (status == HttpURLConnection.HTTP_MOVED_TEMP
                        || status == HttpURLConnection.HTTP_MOVED_PERM
                        || status == HttpURLConnection.HTTP_SEE_OTHER
                        || status == 307
                        || status == 308) {
                        String location = conn.getHeaderField("Location");
                        conn.disconnect();
                        conn = null;
                        if (location == null || location.trim().isEmpty()) {
                            throw new IllegalStateException("Redirect missing Location");
                        }
                        URL next = new URL(url, location.trim());
                        if (!"https".equalsIgnoreCase(next.getProtocol())) {
                            throw new IllegalStateException("Refusing non-HTTPS APK redirect");
                        }
                        currentUrl = next.toString();
                        continue;
                    }
                    break;
                }

                if (conn == null) {
                    throw new IllegalStateException("Failed to open APK connection");
                }
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    throw new IllegalStateException("Download failed (HTTP " + code + ")");
                }

                long totalBytes = conn.getContentLengthLong();
                long downloaded = 0L;
                long lastEmitAt = 0L;
                MessageDigest digest = MessageDigest.getInstance("SHA-256");

                emitProgress("downloading", 0L, totalBytes);
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(tmpFile)) {
                    byte[] buf = new byte[16 * 1024];
                    int read;
                    while ((read = in.read(buf)) != -1) {
                        out.write(buf, 0, read);
                        digest.update(buf, 0, read);
                        downloaded += read;
                        long now = System.currentTimeMillis();
                        if (now - lastEmitAt >= 200) {
                            lastEmitAt = now;
                            emitProgress("downloading", downloaded, totalBytes);
                        }
                    }
                    out.flush();
                }

                emitProgress("verifying", downloaded, totalBytes > 0 ? totalBytes : downloaded);
                String actualSha256 = toHexLower(digest.digest());
                if (!expectedSha256.isEmpty() && !expectedSha256.equals(actualSha256)) {
                    tmpFile.delete();
                    call.reject("APK 校验失败，请重新下载");
                    return;
                }

                if (targetFile.exists()) {
                    targetFile.delete();
                }
                if (!tmpFile.renameTo(targetFile)) {
                    throw new IllegalStateException("Failed to finalize downloaded APK");
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
                    Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    );
                    permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(permIntent);
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("needsPermission", true);
                    ret.put("apkReady", true);
                    ret.put("sha256", actualSha256);
                    call.resolve(ret);
                    return;
                }

                Uri apkUri = FileProvider.getUriForFile(
                    getContext(),
                    getContext().getPackageName() + ".fileprovider",
                    targetFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(installIntent);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("installing", true);
                ret.put("needsPermission", false);
                ret.put("sha256", actualSha256);
                call.resolve(ret);
            } catch (Exception ex) {
                if (tmpFile.exists()) {
                    tmpFile.delete();
                }
                call.reject(ex.getMessage() != null ? ex.getMessage() : "APK download failed", ex);
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        });
    }

    private void emitProgress(String phase, long downloaded, long total) {
        int percent = total > 0 ? (int) Math.max(0, Math.min(100, (downloaded * 100L) / total)) : -1;
        JSObject data = new JSObject();
        data.put("phase", phase);
        data.put("downloaded", downloaded);
        data.put("total", total);
        data.put("percent", percent);
        notifyListeners("apkDownloadProgress", data);
    }

    private static String normalizeSha256(String raw) {
        if (raw == null) {
            return "";
        }
        String clean = raw.trim().toLowerCase(Locale.ROOT);
        if (clean.startsWith("sha256:")) {
            clean = clean.substring("sha256:".length()).trim();
        }
        return clean.matches("[0-9a-f]{64}") ? clean : "";
    }

    private static String toHexLower(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    @PluginMethod
    public void saveHostToken(PluginCall call) {
        String hostId = call.getString("hostId", "");
        String token = call.getString("token", "");
        if (hostId == null || hostId.isEmpty() || token == null || token.isEmpty()) {
            call.reject("Missing hostId or token");
            return;
        }
        try {
            ensureTokenStore().saveToken(hostId, token);
            call.resolve();
        } catch (Exception ex) {
            call.reject("Failed to store token securely: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void getHostToken(PluginCall call) {
        String hostId = call.getString("hostId", "");
        JSObject ret = new JSObject();
        ret.put("token", ensureTokenStore().getToken(hostId));
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteHostToken(PluginCall call) {
        String hostId = call.getString("hostId", "");
        ensureTokenStore().deleteToken(hostId);
        call.resolve();
    }

    private synchronized SecureTokenStore ensureTokenStore() {
        if (tokenStore == null) {
            tokenStore = new SecureTokenStore(getContext());
        }
        return tokenStore;
    }

    private SharedPreferences appStatePrefs() {
        return getContext().getApplicationContext().getSharedPreferences(STATE_PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static void applyStateField(
        SharedPreferences.Editor editor,
        JSObject data,
        PluginCall call,
        String key,
        int maxLimit,
        boolean isJsonField
    ) {
        if (data == null || !data.has(key)) {
            return;
        }
        String raw = call.getString(key, "");
        String val = raw != null ? raw.trim() : "";
        if (val.isEmpty()) {
            editor.remove(key);
            return;
        }
        if (isJsonField) {
            if (val.getBytes(StandardCharsets.UTF_8).length > maxLimit) {
                return;
            }
            editor.putString(key, val);
            return;
        }
        if (val.length() > maxLimit) {
            val = val.substring(0, maxLimit);
        }
        editor.putString(key, val);
    }

    /**
     * 将前端主机清单与展示快照等非凭证状态同步镜像到原生私有 SharedPreferences，
     * 防止 WebView 升级或 ROM 清理 localStorage 后丢失主机配置并被迫重新扫码。
     */
    @PluginMethod
    public void saveAppState(PluginCall call) {
        JSObject data = call.getData();
        SharedPreferences.Editor editor = appStatePrefs().edit();
        applyStateField(editor, data, call, "hostsJson", MAX_HOSTS_JSON_BYTES, true);
        applyStateField(editor, data, call, "activeHostId", MAX_STATE_ID_CHARS, false);
        applyStateField(editor, data, call, "deviceKey", MAX_STATE_ID_CHARS, false);
        applyStateField(editor, data, call, "snapshotJson", MAX_SNAPSHOT_JSON_BYTES, true);
        applyStateField(editor, data, call, "appearanceJson", MAX_APPEARANCE_JSON_CHARS, true);
        boolean committed = editor.commit();
        if (committed && data != null && data.has("appearanceJson")) {
            Activity activity = getActivity();
            if (activity instanceof MainActivity && !activity.isFinishing() && !activity.isDestroyed()) {
                activity.runOnUiThread(() -> {
                    if (!activity.isFinishing() && !activity.isDestroyed()) {
                        ((MainActivity) activity).applyLaunchWindowColors();
                    }
                });
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", committed);
        call.resolve(ret);
    }

    @PluginMethod
    public void loadAppState(PluginCall call) {
        SharedPreferences statePrefs = appStatePrefs();
        String hostsJson = statePrefs.getString("hostsJson", "");
        String activeHostId = statePrefs.getString("activeHostId", "");
        String deviceKey = statePrefs.getString("deviceKey", "");
        String snapshotJson = statePrefs.getString("snapshotJson", "");
        String appearanceJson = statePrefs.getString("appearanceJson", "");

        if (hostsJson == null) hostsJson = "";
        if (activeHostId == null) activeHostId = "";
        if (deviceKey == null) deviceKey = "";
        if (snapshotJson == null) snapshotJson = "";
        if (appearanceJson == null) appearanceJson = "";

        SecureTokenStore store = ensureTokenStore();
        JSArray storedTokenHostIds = new JSArray();
        for (String hostId : store.listHostIds()) {
            if (hostId != null && !hostId.isEmpty()) {
                storedTokenHostIds.put(hostId);
            }
        }

        JSObject fallbackHost = hostsJson.trim().isEmpty() ? buildNoticeFallbackHost(store) : null;

        JSObject ret = new JSObject();
        ret.put("hostsJson", hostsJson);
        ret.put("activeHostId", activeHostId);
        ret.put("deviceKey", deviceKey);
        ret.put("snapshotJson", snapshotJson);
        ret.put("appearanceJson", appearanceJson);
        ret.put("fallbackHost", fallbackHost != null ? fallbackHost : JSObject.NULL);
        ret.put("storedTokenHostIds", storedTokenHostIds);
        call.resolve(ret);
    }

    /**
     * 当 dshx_mobile_state 尚未写入主机列表时，回退读取 NoticeSyncService 的 dshx_notice_sync 配置；
     * 仅在 hostId、有效地址与加密密钥库中对应的 Bearer Token 同时存在时返回恢复候选项。
     */
    private JSObject buildNoticeFallbackHost(SecureTokenStore store) {
        SharedPreferences noticePrefs = getContext()
            .getApplicationContext()
            .getSharedPreferences(NOTICE_SYNC_PREFS_NAME, Context.MODE_PRIVATE);
        String hostId = safeTrim(noticePrefs.getString("hostId", ""));
        if (hostId.isEmpty()) {
            return null;
        }
        String rawOrigins = noticePrefs.getString("origins", "[]");
        JSArray origins = new JSArray();
        try {
            JSONArray parsed = new JSONArray(rawOrigins != null ? rawOrigins : "[]");
            for (int i = 0; i < parsed.length(); i++) {
                String url = safeTrim(parsed.optString(i, ""));
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    origins.put(url);
                }
            }
        } catch (Exception ignored) {
            return null;
        }
        if (origins.length() == 0) {
            return null;
        }
        if (store.getToken(hostId).isEmpty()) {
            return null;
        }
        String hostName = safeTrim(noticePrefs.getString("hostName", ""));
        JSObject fallback = new JSObject();
        fallback.put("hostId", hostId);
        fallback.put("hostName", hostName);
        fallback.put("origins", origins);
        return fallback;
    }

    @PluginMethod
    public void scanQr(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermissionCallback");
            return;
        }
        launchQrScanner(call);
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            launchQrScanner(call);
        } else {
            call.reject("Camera permission is required to scan QR codes");
        }
    }

    private void launchQrScanner(PluginCall call) {
        Intent intent = new Intent(getContext(), QrScanActivity.class);
        startActivityForResult(call, intent, "handleQrResult");
    }

    @ActivityCallback
    private void handleQrResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            ret.put("text", "");
            call.resolve(ret);
            return;
        }
        String text = result.getData().getStringExtra(QrScanActivity.EXTRA_QR_RESULT);
        JSObject ret = new JSObject();
        ret.put("cancelled", false);
        ret.put("text", text != null ? text : "");
        call.resolve(ret);
    }

    @PluginMethod
    public void openDshInstance(PluginCall call) {
        String origin = call.getString("origin", "");
        String instanceKey = call.getString("instanceKey", "");
        String token = call.getString("token", "");
        String hostId = call.getString("hostId", "");
        String hostName = call.getString("hostName", "");
        String instanceTitle = call.getString("instanceTitle", "");
        Boolean darkTheme = call.getBoolean("darkTheme");
        String themePreset = safeTrim(call.getString("themePreset", ""));
        String bgColor = safeTrim(call.getString("bgColor", ""));
        String barBgColor = safeTrim(call.getString("barBgColor", ""));
        String accentColor = safeTrim(call.getString("accentColor", ""));
        if (origin == null || origin.isEmpty() || instanceKey == null || instanceKey.isEmpty() || token == null || token.isEmpty()) {
            call.reject("Missing origin, instanceKey, or token");
            return;
        }
        Intent intent = new Intent(getContext(), DshWebViewActivity.class);
        intent.putExtra(DshWebViewActivity.EXTRA_HOST_ID, hostId != null ? hostId : "");
        intent.putExtra(DshWebViewActivity.EXTRA_HOST_NAME, hostName != null ? hostName : "");
        intent.putExtra(DshWebViewActivity.EXTRA_ORIGIN, origin);
        intent.putExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY, instanceKey);
        intent.putExtra(DshWebViewActivity.EXTRA_TOKEN, token);
        intent.putExtra(DshWebViewActivity.EXTRA_TITLE, instanceTitle != null ? instanceTitle : "");
        if (darkTheme != null) {
            intent.putExtra(DshWebViewActivity.EXTRA_DARK_THEME, darkTheme);
        }
        if (!themePreset.isEmpty()) {
            intent.putExtra(DshWebViewActivity.EXTRA_THEME_PRESET, themePreset);
        }
        if (!bgColor.isEmpty()) {
            intent.putExtra(DshWebViewActivity.EXTRA_BG_COLOR, bgColor);
        }
        if (!barBgColor.isEmpty()) {
            intent.putExtra(DshWebViewActivity.EXTRA_BAR_COLOR, barBgColor);
        }
        if (!accentColor.isEmpty()) {
            intent.putExtra(DshWebViewActivity.EXTRA_ACCENT_COLOR, accentColor);
        }
        startActivityForResult(call, intent, "handleWebViewClosed");
    }

    @ActivityCallback
    private void handleWebViewClosed(PluginCall call, ActivityResult result) {
        scheduleWebViewPrewarm(WEBVIEW_PREWARM_DELAY_MS);
        if (call == null) {
            return;
        }
        JSObject ret = new JSObject();
        ret.put("closed", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getNotificationState(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("enabled", NoticeSyncService.isEnabled(getContext()));
        ret.put("granted", granted);
        call.resolve(ret);
    }

    /** 后台常驻（忽略电池优化）状态：国产 ROM 不申请这一项，前台服务随时会被清掉。 */
    @PluginMethod
    public void getBackgroundState(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizations());
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    /** 拉起系统「允许后台运行 / 忽略电池优化」弹窗；部分 ROM 没有该弹窗时退到电池优化列表。 */
    @PluginMethod
    public void requestBackgroundPermission(PluginCall call) {
        JSObject ret = new JSObject();
        if (isIgnoringBatteryOptimizations()) {
            ret.put("requested", false);
            ret.put("ignoringBatteryOptimizations", true);
            call.resolve(ret);
            return;
        }
        boolean opened = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Intent request = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                request.setData(Uri.parse("package:" + getContext().getPackageName()));
                request.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(request);
                opened = true;
            } catch (Exception ignored) {
            }
        }
        if (!opened) {
            try {
                Intent list = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                list.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(list);
                opened = true;
            } catch (Exception ignored) {
            }
        }
        ret.put("requested", opened);
        ret.put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizations());
        call.resolve(ret);
    }

    private boolean isIgnoringBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        try {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
        } catch (Exception ex) {
            return false;
        }
    }

    @PluginMethod
    public void configureNotifications(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        if (enabled
            && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && getPermissionState("notifications") != PermissionState.GRANTED
        ) {
            requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
            return;
        }
        applyNotificationConfig(call, enabled);
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || getPermissionState("notifications") == PermissionState.GRANTED;
        if (!granted) {
            JSObject ret = new JSObject();
            ret.put("enabled", false);
            ret.put("granted", false);
            call.resolve(ret);
            return;
        }
        applyNotificationConfig(call, Boolean.TRUE.equals(call.getBoolean("enabled", false)));
    }

    private void applyNotificationConfig(PluginCall call, boolean enabled) {
        String hostId = call.getString("hostId", "");
        String hostName = call.getString("hostName", "");
        List<String> origins = new ArrayList<>();
        JSArray arr = call.getArray("origins");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String val = arr.optString(i, "").trim();
                if (!val.isEmpty()) {
                    origins.add(val);
                }
            }
        }

        NoticeSyncService.saveConfig(getContext(), enabled, hostId, hostName, origins);
        Intent serviceIntent = new Intent(getContext(), NoticeSyncService.class);
        if (enabled && hostId != null && !hostId.isEmpty() && !origins.isEmpty()) {
            // App 在前台时不需要那条常驻通知，用普通 startService 拉起；
            // 只有从后台恢复时才走前台服务（否则 Android 8+ 会要求 5 秒内 startForeground）。
            try {
                if (NoticeSyncService.isAppVisible()) {
                    getContext().startService(serviceIntent);
                } else {
                    ContextCompat.startForegroundService(getContext(), serviceIntent);
                }
            } catch (Exception ex) {
                try {
                    ContextCompat.startForegroundService(getContext(), serviceIntent);
                } catch (Exception ignored) {
                }
            }
        } else {
            getContext().stopService(serviceIntent);
        }

        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("enabled", enabled && granted);
        ret.put("granted", granted);
        call.resolve(ret);
    }
}
