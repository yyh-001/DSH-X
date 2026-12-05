package com.dshx.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.Application;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 后台通知同步服务：
 * 定时从已配对主机拉取 `/_dshx/api/notices`（与电脑端 `dsh-x-desktop-notify` 联动），
 * 区分「等你确认」高优通道与「任务完成与提醒」默认通道弹出系统原生通知，点击直达对应实例。
 */
public class NoticeSyncService extends Service {
    public static final String CHANNEL_APPROVAL = "dshx_approval";
    public static final String CHANNEL_DONE = "dshx_done";
    public static final String CHANNEL_BG_SYNC = "dshx_bg_sync";

    private static final String PREFS_NAME = "dshx_notice_sync";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_HOST_ID = "hostId";
    private static final String KEY_HOST_NAME = "hostName";
    private static final String KEY_ORIGINS = "origins";
    private static final String KEY_CURSOR_BOOT = "cursorBoot";
    private static final String KEY_CURSOR_SEQ = "cursorSeq";

    private static final int FOREGROUND_ID = 1001;
    static final long POLL_INTERVAL_SECONDS = 8L;
    static final long MAX_BACKOFF_SECONDS = 120L;
    private static final long INITIAL_POLL_DELAY_SECONDS = 1L;
    private static final int MAX_BACKOFF_SHIFT = 4;
    private static final AtomicInteger NEXT_NOTIFY_ID = new AtomicInteger(2000);

    private ScheduledExecutorService scheduler;
    private ScheduledFuture<?> pendingPoll;
    private int consecutiveFailures = 0;
    private long pollGeneration = 0L;
    private boolean pollingActive = false;
    private SecureTokenStore tokenStore;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    /**
     * 前台 Activity 计数：App 自己在前台时不需要那条「后台通知连接」常驻通知，
     * 切到后台（计数归零）再重新进入前台服务，保证锁屏后仍能收通知。
     */
    private static final AtomicInteger STARTED_ACTIVITIES = new AtomicInteger();
    private static volatile NoticeSyncService instance;

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        tokenStore = new SecureTokenStore(this);
        ensureChannels(this);
        registerNetworkCallbackSafe();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!isEnabled(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (isAppVisible()) {
            hideForegroundNotice();
        } else {
            showForegroundNoticeSafe();
        }
        startPolling(true);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        unregisterNetworkCallbackSafe();
        stopPolling();
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    /** App 是否有可见界面（MainActivity / DshWebViewActivity / QrScanActivity 任一在前台）。 */
    public static boolean isAppVisible() {
        return STARTED_ACTIVITIES.get() > 0;
    }

    private static boolean lifecycleCallbacksRegistered = false;

    /**
     * 通过 Application 的 Activity 生命周期回调维护可见性计数。
     * 不直接 override MainActivity 的 onStart/onStop：Capacitor 的 BridgeActivity 把它们做成了终态/公开方法，
     * 覆写会编译失败；回调方式对从通知直接拉起的 DshWebViewActivity 同样有效。
     */
    public static void ensureLifecycleTracking(Context context) {
        if (lifecycleCallbacksRegistered) {
            return;
        }
        Context app = context != null ? context.getApplicationContext() : null;
        if (!(app instanceof Application)) {
            return;
        }
        lifecycleCallbacksRegistered = true;
        ((Application) app).registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            @Override
            public void onActivityCreated(Activity activity, Bundle savedInstanceState) {
            }

            @Override
            public void onActivityStarted(Activity activity) {
                NoticeSyncService.onActivityStarted();
            }

            @Override
            public void onActivityResumed(Activity activity) {
            }

            @Override
            public void onActivityPaused(Activity activity) {
            }

            @Override
            public void onActivityStopped(Activity activity) {
                NoticeSyncService.onActivityStopped();
            }

            @Override
            public void onActivitySaveInstanceState(Activity activity, Bundle outState) {
            }

            @Override
            public void onActivityDestroyed(Activity activity) {
            }
        });
    }

    public static void onActivityStarted() {
        if (STARTED_ACTIVITIES.incrementAndGet() == 1) {
            NoticeSyncService svc = instance;
            if (svc != null) {
                svc.hideForegroundNotice();
                // 回到前台时清零断网退避并立即补拉一次，避免用户切回 App 后还要等 120s 才恢复同步。
                svc.resetBackoffAndPollNow();
            }
        }
    }

    /** 供系统网络回调或前端 WebView online 事件触发：网络恢复后立即重置退避并重连。 */
    public static void notifyNetworkRestored() {
        NoticeSyncService svc = instance;
        if (svc != null) {
            svc.resetBackoffAndPollNow();
        }
    }

    /**
     * 计算有界指数退避等待秒数（8 → 16 → 32 → 64 → 120s）：
     * 弱网/断网时避免每 8 秒高频唤醒蜂窝射频耗电，同时用上限保证网络恢复后能自动接回。
     */
    static long computeNextPollDelaySeconds(int failures) {
        if (failures <= 0) {
            return POLL_INTERVAL_SECONDS;
        }
        int shift = Math.min(failures, MAX_BACKOFF_SHIFT);
        long delay = POLL_INTERVAL_SECONDS << shift;
        return Math.min(MAX_BACKOFF_SECONDS, Math.max(POLL_INTERVAL_SECONDS, delay));
    }

    public static void onActivityStopped() {
        if (STARTED_ACTIVITIES.decrementAndGet() > 0) {
            return;
        }
        STARTED_ACTIVITIES.set(0);
        NoticeSyncService svc = instance;
        if (svc != null) {
            svc.showForegroundNoticeSafe();
        }
    }

    private void showForegroundNoticeSafe() {
        if (!isEnabled(this)) {
            return;
        }
        try {
            startAsForeground();
        } catch (Exception ignored) {
            // Android 12+ 后台启动前台服务受限：退化成普通后台服务继续轮询，下次进前台再恢复。
        }
    }

    private void hideForegroundNotice() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {
        }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startAsForeground() {
        SharedPreferences prefs = prefs(this);
        String hostId = prefs.getString(KEY_HOST_ID, "");
        String hostName = prefs.getString(KEY_HOST_NAME, "");
        List<String> origins = readOrigins(prefs);
        String primaryOrigin = origins.isEmpty() ? "" : origins.get(0);
        String contentText = hostName.isEmpty()
            ? "正在接收电脑端任务与确认提醒"
            : ("正在接收 " + hostName + " 的任务提醒");

        Intent openIntent = new Intent(this, MainActivity.class);
        if (!hostId.isEmpty()) {
            openIntent.putExtra(DshWebViewActivity.EXTRA_HOST_ID, hostId);
        }
        if (!hostName.isEmpty()) {
            openIntent.putExtra(DshWebViewActivity.EXTRA_HOST_NAME, hostName);
        }
        if (!primaryOrigin.isEmpty()) {
            openIntent.putExtra(DshWebViewActivity.EXTRA_ORIGIN, primaryOrigin);
        }
        openIntent.putExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION, true);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        // 尽量做到「隐形」：安静、不进锁屏、不占 badge、可一键划掉；
        // App 打开时由 hideForegroundNotice() 直接撤掉，只有退到后台才会重新出现。
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_BG_SYNC)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle("DSH-X 后台通知")
            .setContentText(contentText)
            .setOngoing(false)
            .setAutoCancel(false)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setSilent(true)
            .setContentIntent(pendingIntent)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(FOREGROUND_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(FOREGROUND_ID, notification);
        }
    }

    private void registerNetworkCallbackSafe() {
        if (networkCallback != null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return;
        }
        // ACCESS_NETWORK_STATE 未声明时不能硬调 registerDefaultNetworkCallback，否则会抛 SecurityException。
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_NETWORK_STATE)
            != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return;
            }
            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    resetBackoffAndPollNow();
                }

                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                    if (capabilities != null
                        && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        && hasBackoff()) {
                        resetBackoffAndPollNow();
                    }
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

    private synchronized boolean hasBackoff() {
        return consecutiveFailures > 0;
    }

    private synchronized void startPolling(boolean resetBackoff) {
        if (scheduler == null || scheduler.isShutdown()) {
            scheduler = Executors.newSingleThreadScheduledExecutor();
        }
        pollingActive = true;
        if (resetBackoff) {
            consecutiveFailures = 0;
        }
        pollGeneration++;
        scheduleNextPollLocked(INITIAL_POLL_DELAY_SECONDS, pollGeneration);
    }

    private synchronized void resetBackoffAndPollNow() {
        consecutiveFailures = 0;
        if (!pollingActive || !isEnabled(this)) {
            return;
        }
        if (scheduler == null || scheduler.isShutdown()) {
            scheduler = Executors.newSingleThreadScheduledExecutor();
        }
        pollGeneration++;
        scheduleNextPollLocked(INITIAL_POLL_DELAY_SECONDS, pollGeneration);
    }

    private void scheduleNextPollLocked(long delaySeconds, final long gen) {
        if (pendingPoll != null) {
            pendingPoll.cancel(false);
            pendingPoll = null;
        }
        if (!pollingActive || scheduler == null || scheduler.isShutdown()) {
            return;
        }
        long safeDelay = Math.max(1L, delaySeconds);
        pendingPoll = scheduler.schedule(() -> pollOnceSafe(gen), safeDelay, TimeUnit.SECONDS);
    }

    private synchronized void stopPolling() {
        pollingActive = false;
        pollGeneration++;
        consecutiveFailures = 0;
        if (pendingPoll != null) {
            pendingPoll.cancel(true);
            pendingPoll = null;
        }
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
    }

    private void pollOnceSafe(final long gen) {
        if (!isEnabled(this)) {
            stopPolling();
            stopSelf();
            return;
        }
        boolean ok = false;
        try {
            ok = pollOnce();
        } catch (Exception ignored) {
            ok = false;
        }
        synchronized (this) {
            // pollGeneration 变化说明期间发生过前台/连网重置，丢弃旧轮次的失败计数以免把刚清零的退避又抬回去。
            if (!pollingActive || gen != pollGeneration || scheduler == null || scheduler.isShutdown()) {
                return;
            }
            if (ok) {
                consecutiveFailures = 0;
            } else {
                consecutiveFailures = Math.min(consecutiveFailures + 1, MAX_BACKOFF_SHIFT + 1);
            }
            long nextDelay = computeNextPollDelaySeconds(consecutiveFailures);
            scheduleNextPollLocked(nextDelay, gen);
        }
    }

    private boolean pollOnce() {
        SharedPreferences prefs = prefs(this);
        if (!prefs.getBoolean(KEY_ENABLED, false)) {
            return true;
        }
        String hostId = prefs.getString(KEY_HOST_ID, "");
        if (hostId.isEmpty()) {
            return false;
        }
        String token = tokenStore.getToken(hostId);
        if (token.isEmpty()) {
            return false;
        }
        List<String> origins = readOrigins(prefs);
        if (origins.isEmpty()) {
            return false;
        }
        String hostName = prefs.getString(KEY_HOST_NAME, "");

        String boot = prefs.getString(KEY_CURSOR_BOOT, "");
        long since = prefs.getLong(KEY_CURSOR_SEQ, 0L);
        String query = boot.isEmpty()
            ? "/_dshx/api/notices?init=1"
            : ("/_dshx/api/notices?boot=" + boot + "&since=" + since);

        for (String origin : origins) {
            JSONObject resp = fetchJson(origin + query, token);
            if (resp == null || !resp.optBoolean("ok", false)) {
                continue;
            }
            String nextBoot = resp.optString("boot", "");
            long nextSeq = resp.optLong("seq", since);
            JSONArray notices = resp.optJSONArray("notices");
            if (notices != null && !boot.isEmpty()) {
                for (int i = 0; i < notices.length(); i++) {
                    JSONObject item = notices.optJSONObject(i);
                    if (item != null) {
                        showNotice(this, hostId, hostName, origin, token, item);
                    }
                }
            }
            if (!nextBoot.isEmpty()) {
                prefs.edit()
                    .putString(KEY_CURSOR_BOOT, nextBoot)
                    .putLong(KEY_CURSOR_SEQ, nextSeq)
                    .apply();
            }
            return true;
        }
        return false;
    }

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }
        NotificationChannel approval = new NotificationChannel(
            CHANNEL_APPROVAL,
            "等你确认",
            NotificationManager.IMPORTANCE_HIGH
        );
        approval.setDescription("工具请求确认与需要人工决定的提醒");
        approval.enableVibration(true);

        NotificationChannel done = new NotificationChannel(
            CHANNEL_DONE,
            "任务完成与提醒",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        done.setDescription("会话轮次完成、失败或阻断提醒");

        NotificationChannel bgSync = new NotificationChannel(
            CHANNEL_BG_SYNC,
            "后台通知连接",
            NotificationManager.IMPORTANCE_MIN
        );
        bgSync.setDescription("保持手机接收电脑端通知的静默后台状态");
        bgSync.setShowBadge(false);
        bgSync.setSound(null, null);
        bgSync.enableVibration(false);
        bgSync.setLockscreenVisibility(Notification.VISIBILITY_SECRET);

        nm.createNotificationChannel(approval);
        nm.createNotificationChannel(done);
        nm.createNotificationChannel(bgSync);
    }

    public static void saveConfig(Context context, boolean enabled, String hostId, String hostName, List<String> origins) {
        SharedPreferences prefs = prefs(context);
        String prevHostId = prefs.getString(KEY_HOST_ID, "");
        JSONArray arr = new JSONArray();
        if (origins != null) {
            for (String item : origins) {
                if (item != null && !item.trim().isEmpty()) {
                    arr.put(item.trim());
                }
            }
        }
        SharedPreferences.Editor editor = prefs.edit()
            .putBoolean(KEY_ENABLED, enabled)
            .putString(KEY_HOST_ID, hostId != null ? hostId : "")
            .putString(KEY_HOST_NAME, hostName != null ? hostName : "")
            .putString(KEY_ORIGINS, arr.toString());
        if (!enabled || (hostId != null && !hostId.equals(prevHostId))) {
            editor.remove(KEY_CURSOR_BOOT).remove(KEY_CURSOR_SEQ);
        }
        editor.apply();
    }

    public static boolean isEnabled(Context context) {
        return prefs(context).getBoolean(KEY_ENABLED, false);
    }

    /**
     * 构造通知点击意图：
     * 带具体 instanceKey 时直达 DshWebViewActivity（并附加 SINGLE_TOP 走 onNewIntent 原地切实例），
     * 否则回落 MainActivity 控制台并保留 hostId/hostName/origin 以便自动切到发通知的主机。
     */
    static Intent buildTapIntent(
        Context context,
        String hostId,
        String hostName,
        String origin,
        String token,
        String instanceKey,
        String instanceName
    ) {
        boolean hasInstanceTarget = instanceKey != null && !instanceKey.isEmpty()
            && origin != null && !origin.isEmpty()
            && ((token != null && !token.isEmpty()) || (hostId != null && !hostId.isEmpty()));
        Intent tapIntent = hasInstanceTarget
            ? new Intent(context, DshWebViewActivity.class)
            : new Intent(context, MainActivity.class);
        if (hostId != null && !hostId.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_HOST_ID, hostId);
        }
        if (hostName != null && !hostName.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_HOST_NAME, hostName);
        }
        if (origin != null && !origin.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_ORIGIN, origin);
        }
        if (instanceKey != null && !instanceKey.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_INSTANCE_KEY, instanceKey);
        }
        if (hasInstanceTarget && token != null && !token.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_TOKEN, token);
        }
        if (instanceName != null && !instanceName.isEmpty()) {
            tapIntent.putExtra(DshWebViewActivity.EXTRA_TITLE, instanceName);
        }
        tapIntent.putExtra(DshWebViewActivity.EXTRA_FROM_NOTIFICATION, true);
        tapIntent.addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP
        );
        return tapIntent;
    }

    private static void showNotice(
        Context context,
        String hostId,
        String hostName,
        String origin,
        String token,
        JSONObject item
    ) {
        ensureChannels(context);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }

        String kind = item.optString("kind", "done");
        String channelId = "approval".equals(kind) ? CHANNEL_APPROVAL : CHANNEL_DONE;
        String title = item.optString("title", "DSH-X");
        String body = item.optString("body", "");
        String instanceKey = item.optString("instanceKey", "");
        String instanceName = item.optString("instanceName", "");
        boolean silent = item.optBoolean("silent", false);

        String displayTitle = instanceName.isEmpty() ? title : (title + " · " + instanceName);
        int notifyId = NEXT_NOTIFY_ID.incrementAndGet();

        Intent tapIntent = buildTapIntent(context, hostId, hostName, origin, token, instanceKey, instanceName);

        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            notifyId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle(displayTitle)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setSilent(silent)
            .setPriority("approval".equals(kind) ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(pendingIntent);

        nm.notify(notifyId, builder.build());
    }

    private static JSONObject fetchJson(String urlStr, String token) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4_000);
            conn.setReadTimeout(4_000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200) {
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
            return null;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static List<String> readOrigins(SharedPreferences prefs) {
        List<String> list = new ArrayList<>();
        String raw = prefs.getString(KEY_ORIGINS, "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                String val = arr.optString(i, "").trim();
                if (!val.isEmpty()) {
                    list.add(val);
                }
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }
}
