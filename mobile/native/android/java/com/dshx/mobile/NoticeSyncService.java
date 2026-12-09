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
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.SystemClock;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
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
    public static final String CHANNEL_LIVE_ACTIVITY = "dshx_live_activity";
    public static final String CHANNEL_BG_SYNC = "dshx_bg_sync";

    private static final String PREFS_NAME = "dshx_notice_sync";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_LIVE_UPDATES_ENABLED = "liveUpdatesEnabled";
    private static final String KEY_HOST_ID = "hostId";
    private static final String KEY_HOST_NAME = "hostName";
    private static final String KEY_ORIGINS = "origins";
    private static final String KEY_CURSOR_BOOT = "cursorBoot";
    private static final String KEY_CURSOR_SEQ = "cursorSeq";

    private static final int FOREGROUND_ID = 1001;
    private static final int LIVE_ACTIVITY_ID = 1002;
    static final long POLL_INTERVAL_SECONDS = 8L;
    static final long MAX_BACKOFF_SECONDS = 120L;
    private static final long INITIAL_POLL_DELAY_SECONDS = 1L;
    private static final int MAX_BACKOFF_SHIFT = 4;
    static final int LONG_POLL_WAIT_SECONDS = 25;
    static final int LONG_POLL_LIMIT = 20;
    private static final String LONG_POLL_QUERY_SUFFIX = "&limit=20&wait=25";
    static final long LONG_POLL_HONORED_THRESHOLD_MS = 5_000L;
    static final long FAST_REPOLL_DELAY_SECONDS = 1L;
    private static final int LAN_CONNECT_TIMEOUT_MS = 2_500;
    private static final int REMOTE_CONNECT_TIMEOUT_MS = 4_000;
    private static final int SHORT_POLL_READ_TIMEOUT_MS = 5_000;
    private static final int LONG_POLL_READ_TIMEOUT_MS = 32_000;
    private static final int MAX_DRAIN_BYTES = 64 * 1024;
    private static final AtomicInteger NEXT_NOTIFY_ID = new AtomicInteger(2000);

    private static final class PollResult {
        final boolean ok;
        final boolean fastRepoll;

        PollResult(boolean ok, boolean fastRepoll) {
            this.ok = ok;
            this.fastRepoll = fastRepoll;
        }
    }

    private ScheduledExecutorService scheduler;
    private ScheduledFuture<?> pendingPoll;
    private volatile HttpURLConnection activePollConn;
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
        if (!isEnabled(this) || !isLiveUpdatesEnabled(this)) {
            clearLiveActivity(this);
        }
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
        abortActivePollAsync();
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
    }

    private void abortActivePollAsync() {
        final HttpURLConnection inflight = activePollConn;
        activePollConn = null;
        if (inflight == null) {
            return;
        }
        Thread abortThread = new Thread(() -> {
            try {
                inflight.disconnect();
            } catch (Exception ignored) {
            }
        }, "dshx-notice-abort");
        abortThread.setDaemon(true);
        abortThread.start();
    }

    /**
     * 长轮询向后兼容守卫：
     * - 稳态长轮询（wait=25）收到新通知或耗时 >= 5s（服务端支持 wait），1s 后立即续连实现准实时推送；
     * - 旧版电脑端忽略 wait 并在 < 5s 内返回空列表时，回退 8s 间隔避免空转耗电；
     * - 首次 init=1 握手拿到有效 boot 或服务端重启切换 boot 后，1s 后快速切入稳态长轮询。
     */
    static boolean shouldFastRepoll(
        boolean isLongPoll,
        int noticeCount,
        long elapsedMs,
        String prevBoot,
        String nextBoot
    ) {
        if (!isLongPoll) {
            return nextBoot != null && !nextBoot.isEmpty();
        }
        if (noticeCount > 0 || elapsedMs >= LONG_POLL_HONORED_THRESHOLD_MS) {
            return true;
        }
        return nextBoot != null && !nextBoot.isEmpty() && !nextBoot.equals(prevBoot);
    }

    private void pollOnceSafe(final long gen) {
        if (!isEnabled(this)) {
            stopPolling();
            stopSelf();
            return;
        }
        PollResult result;
        try {
            result = pollOnce();
        } catch (Exception ignored) {
            result = new PollResult(false, false);
        }
        synchronized (this) {
            // pollGeneration 变化说明期间发生过前台/连网重置，丢弃旧轮次的失败计数以免把刚清零的退避又抬回去。
            if (!pollingActive || gen != pollGeneration || scheduler == null || scheduler.isShutdown()) {
                return;
            }
            long nextDelay;
            if (result.ok) {
                consecutiveFailures = 0;
                nextDelay = result.fastRepoll
                    ? FAST_REPOLL_DELAY_SECONDS
                    : computeNextPollDelaySeconds(0);
            } else {
                consecutiveFailures = Math.min(consecutiveFailures + 1, MAX_BACKOFF_SHIFT + 1);
                nextDelay = computeNextPollDelaySeconds(consecutiveFailures);
            }
            scheduleNextPollLocked(nextDelay, gen);
        }
    }

    private PollResult pollOnce() {
        SharedPreferences prefs = prefs(this);
        if (!prefs.getBoolean(KEY_ENABLED, false)) {
            return new PollResult(true, false);
        }
        String hostId = prefs.getString(KEY_HOST_ID, "");
        if (hostId.isEmpty()) {
            return new PollResult(false, false);
        }
        String token = tokenStore.getToken(hostId);
        if (token.isEmpty()) {
            return new PollResult(false, false);
        }
        List<String> origins = readOrigins(prefs);
        if (origins.isEmpty()) {
            return new PollResult(false, false);
        }
        String hostName = prefs.getString(KEY_HOST_NAME, "");

        String boot = prefs.getString(KEY_CURSOR_BOOT, "");
        long since = prefs.getLong(KEY_CURSOR_SEQ, 0L);
        boolean isLongPoll = !boot.isEmpty();
        String query = isLongPoll
            ? ("/_dshx/api/notices?boot=" + encodeQueryValue(boot) + "&since=" + since + LONG_POLL_QUERY_SUFFIX)
            : "/_dshx/api/notices?init=1";
        int readTimeoutMs = isLongPoll ? LONG_POLL_READ_TIMEOUT_MS : SHORT_POLL_READ_TIMEOUT_MS;

        for (String origin : origins) {
            long startedAt = SystemClock.elapsedRealtime();
            JSONObject resp = fetchJson(origin + query, token, readTimeoutMs);
            long elapsedMs = Math.max(0L, SystemClock.elapsedRealtime() - startedAt);
            if (resp == null || !resp.optBoolean("ok", false)) {
                continue;
            }
            String nextBoot = resp.optString("boot", "");
            long nextSeq = resp.optLong("seq", since);
            JSONArray notices = resp.optJSONArray("notices");
            int noticeCount = notices != null ? notices.length() : 0;
            if (notices != null && isLongPoll) {
                for (int i = 0; i < notices.length(); i++) {
                    JSONObject item = notices.optJSONObject(i);
                    if (item != null) {
                        showNotice(this, hostId, hostName, origin, token, item);
                    }
                }
            }
            JSONObject live = resp.optJSONObject("live");
            if (live != null) {
                updateLiveActivity(this, hostId, hostName, origin, token, live);
            }
            if (!nextBoot.isEmpty()) {
                prefs.edit()
                    .putString(KEY_CURSOR_BOOT, nextBoot)
                    .putLong(KEY_CURSOR_SEQ, nextSeq)
                    .apply();
            }
            boolean fastRepoll = shouldFastRepoll(isLongPoll, noticeCount, elapsedMs, boot, nextBoot);
            return new PollResult(true, fastRepoll);
        }
        return new PollResult(false, false);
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

        NotificationChannel liveActivity = new NotificationChannel(
            CHANNEL_LIVE_ACTIVITY,
            "实况胶囊与任务进度",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        // Android 16 实况通知（Live Updates）要求通道重要度至少为 DEFAULT；关掉铃声震动避免频繁刷新打扰
        liveActivity.setDescription("在状态栏胶囊与锁屏展示 DSH 实时任务进度与审批状态（Android 16 实况通知 / 低版本置顶进度）");
        liveActivity.setShowBadge(false);
        liveActivity.setSound(null, null);
        liveActivity.enableVibration(false);
        liveActivity.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);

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
        nm.createNotificationChannel(liveActivity);
        nm.createNotificationChannel(bgSync);
    }

    public static void saveConfig(Context context, boolean enabled, String hostId, String hostName, List<String> origins) {
        saveConfig(context, enabled, isLiveUpdatesEnabled(context), hostId, hostName, origins);
    }

    public static void saveConfig(
        Context context,
        boolean enabled,
        boolean liveUpdatesEnabled,
        String hostId,
        String hostName,
        List<String> origins
    ) {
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
            .putBoolean(KEY_LIVE_UPDATES_ENABLED, liveUpdatesEnabled)
            .putString(KEY_HOST_ID, hostId != null ? hostId : "")
            .putString(KEY_HOST_NAME, hostName != null ? hostName : "")
            .putString(KEY_ORIGINS, arr.toString());
        if (!enabled || (hostId != null && !hostId.equals(prevHostId))) {
            editor.remove(KEY_CURSOR_BOOT).remove(KEY_CURSOR_SEQ);
        }
        editor.apply();
        if (!enabled || !liveUpdatesEnabled) {
            clearLiveActivity(context);
        }
    }

    public static boolean isEnabled(Context context) {
        return prefs(context).getBoolean(KEY_ENABLED, false);
    }

    public static boolean isLiveUpdatesEnabled(Context context) {
        return prefs(context).getBoolean(KEY_LIVE_UPDATES_ENABLED, true);
    }

    /** Android 16 (API 36+) 检查系统是否已允许本应用发布 Promoted Ongoing 实况胶囊通知。 */
    public static boolean canPostPromotedNotifications(Context context) {
        if (context == null || Build.VERSION.SDK_INT < 36) {
            return false;
        }
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm == null) {
                return false;
            }
            Method method = NotificationManager.class.getMethod("canPostPromotedNotifications");
            Object result = method.invoke(nm);
            return Boolean.TRUE.equals(result);
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static void clearLiveActivity(Context context) {
        if (context == null) {
            return;
        }
        lastLiveActivitySignature = "";
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.cancel(LIVE_ACTIVITY_ID);
            }
        } catch (Exception ignored) {
        }
    }

    static void clearLiveActivityIfSignature(Context context, String expectedSig) {
        if (expectedSig != null && !expectedSig.isEmpty() && expectedSig.equals(lastLiveActivitySignature)) {
            clearLiveActivity(context);
        }
    }

    private static volatile String lastLiveActivitySignature = "";
    private static volatile boolean lastLivePromotable = false;

    static String getLastLiveActivitySignature() {
        return lastLiveActivitySignature;
    }

    static boolean hasPromotableCharacteristics(@Nullable Notification notification) {
        if (notification == null || Build.VERSION.SDK_INT < 36) {
            return false;
        }
        try {
            Method method = Notification.class.getMethod("hasPromotableCharacteristics");
            Object result = method.invoke(notification);
            return Boolean.TRUE.equals(result);
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static boolean getLastLivePromotable() {
        return lastLivePromotable;
    }

    /**
     * 立即在本地发一条符合 Android 16 Promoted Ongoing 硬性要求（ongoing=true + ProgressStyle）的测试实况胶囊，
     * 避免服务端 `/_dshx/api/notices/test` 下发 `done`（ongoing=false）或首次 init=1 时序导致无法验证上岛能力。
     */
    static boolean postTestLiveActivity(
        Context context,
        String hostId,
        String hostName,
        String origin,
        String token
    ) {
        if (context == null) {
            return false;
        }
        try {
            lastLiveActivitySignature = "";
            JSONObject live = new JSONObject();
            live.put("status", "running");
            live.put("title", "DSH-X 实况胶囊测试");
            String suffix = (hostName != null && !hostName.trim().isEmpty())
                ? (hostName.trim() + " · 实况进度演示（20 秒后自动收起）")
                : "实况进度演示（20 秒后自动收起）";
            live.put("body", suffix);
            live.put("shortText", "运行中");
            live.put("progress", 55);
            live.put("startedAt", System.currentTimeMillis());
            live.put("instanceKey", "");
            live.put("instanceName", hostName != null ? hostName.trim() : "");
            updateLiveActivity(context, hostId, hostName, origin, token, live);
            return lastLivePromotable;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String clampCriticalText(@Nullable String raw, String fallback) {
        String clean = raw != null ? raw.trim() : "";
        if (clean.isEmpty()) {
            clean = fallback;
        }
        if (clean.length() > 7) {
            return clean.substring(0, 7);
        }
        return clean;
    }

    /**
     * 更新系统实况胶囊通知（Android 16 Live Updates / Promoted Ongoing）：
     * - Android 16+（含适配标准协议的澎湃 OS 3 超级岛 / ColorOS 16 流体云 / OriginOS 6 原子岛 / One UI 8）
     *   直接以状态栏实况胶囊 + 锁屏分段进度条呈现；
     * - Android 12–15 自动降级为带实时计时与进度条的置顶状态通知，点按直达对应实例。
     */
    static void updateLiveActivity(
        Context context,
        String hostId,
        String hostName,
        String origin,
        String token,
        @Nullable JSONObject live
    ) {
        if (context == null || !isEnabled(context) || !isLiveUpdatesEnabled(context) || live == null) {
            clearLiveActivity(context);
            return;
        }
        String status = live.optString("status", "idle").trim();
        if (status.isEmpty() || "idle".equals(status)) {
            clearLiveActivity(context);
            return;
        }
        ensureChannels(context);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }

        String title = live.optString("title", "DSH-X").trim();
        if (title.isEmpty()) {
            title = "DSH-X";
        }
        String body = live.optString("body", hostName != null ? hostName : "").trim();
        String shortText = clampCriticalText(
            live.optString("shortText", ""),
            "approval".equals(status) ? "待确认" : ("done".equals(status) ? "已完成" : ("error".equals(status) ? "出错" : "运行中"))
        );
        int progress = Math.max(0, Math.min(100, live.optInt("progress", "done".equals(status) || "error".equals(status) ? 100 : 50)));
        long startedAt = live.optLong("startedAt", System.currentTimeMillis());
        if (startedAt <= 0L) {
            startedAt = System.currentTimeMillis();
        }
        String instanceKey = live.optString("instanceKey", "");
        String instanceName = live.optString("instanceName", "");

        String sig = status + "|" + title + "|" + body + "|" + shortText + "|" + progress + "|" + instanceKey;
        if (sig.equals(lastLiveActivitySignature)) {
            return;
        }
        lastLiveActivitySignature = sig;

        boolean ongoing = "running".equals(status) || "approval".equals(status);
        int accentColor = "approval".equals(status)
            ? Color.parseColor("#D97706")
            : "done".equals(status)
                ? Color.parseColor("#16A34A")
                : "error".equals(status)
                    ? Color.parseColor("#E11D48")
                    : Color.parseColor("#3B6FE0");

        Intent tapIntent = buildTapIntent(context, hostId, hostName, origin, token, instanceKey, instanceName);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            LIVE_ACTIVITY_ID,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_LIVE_ACTIVITY)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setOngoing(ongoing)
            .setAutoCancel(!ongoing)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setColor(accentColor)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority("approval".equals(status) ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
            .setWhen(startedAt)
            .setShowWhen(true)
            .setUsesChronometer("running".equals(status))
            .setRequestPromotedOngoing(true)
            .setShortCriticalText(shortText)
            .setContentIntent(pendingIntent);

        String actionLabel = "approval".equals(status) ? "立即确认" : ("done".equals(status) ? "查看结果" : "进入控制台");
        builder.addAction(0, actionLabel, pendingIntent);

        try {
            int trackMuted = Color.parseColor("#CBD5E1");
            int seg1Color = accentColor;
            int seg2Color = progress >= 30 ? accentColor : trackMuted;
            int seg3Color = progress >= 85 ? accentColor : trackMuted;
            NotificationCompat.ProgressStyle style = new NotificationCompat.ProgressStyle()
                .setStyledByProgress(true)
                .setProgressSegments(Arrays.asList(
                    new NotificationCompat.ProgressStyle.Segment(30).setColor(seg1Color),
                    new NotificationCompat.ProgressStyle.Segment(55).setColor(seg2Color),
                    new NotificationCompat.ProgressStyle.Segment(15).setColor(seg3Color)
                ))
                .setProgress(progress);
            builder.setStyle(style);
        } catch (Throwable ignored) {
            builder.setProgress(100, progress, false);
        }

        Notification notification = builder.build();
        lastLivePromotable = hasPromotableCharacteristics(notification);
        nm.notify(LIVE_ACTIVITY_ID, notification);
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

    static boolean isPrivateLanOrigin(String urlStr) {
        if (urlStr == null || urlStr.trim().isEmpty()) {
            return false;
        }
        try {
            String host = new URL(urlStr.trim()).getHost();
            if (host == null || host.isEmpty()) {
                return false;
            }
            host = host.toLowerCase(Locale.ROOT);
            if (host.startsWith("[") && host.endsWith("]")) {
                host = host.substring(1, host.length() - 1);
            }
            if ("localhost".equals(host) || "::1".equals(host) || "0:0:0:0:0:0:0:1".equals(host)) {
                return true;
            }
            if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.")) {
                return true;
            }
            if (host.startsWith("172.")) {
                int dot = host.indexOf('.', 4);
                if (dot > 4) {
                    int second = Integer.parseInt(host.substring(4, dot));
                    if (second >= 16 && second <= 31) {
                        return true;
                    }
                }
            }
            return host.endsWith(".local") || host.endsWith(".lan");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String encodeQueryValue(String value) {
        if (value == null || value.isEmpty()) {
            return "";
        }
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return value;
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

    private JSONObject fetchJson(String urlStr, String token, int readTimeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            activePollConn = conn;
            conn.setRequestMethod("GET");
            int connectTimeoutMs = isPrivateLanOrigin(urlStr)
                ? LAN_CONNECT_TIMEOUT_MS
                : REMOTE_CONNECT_TIMEOUT_MS;
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(Math.max(1_000, readTimeoutMs));
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");
            int status = conn.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                drainResponseQuietly(conn, status);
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
        } finally {
            if (conn != null && activePollConn == conn) {
                activePollConn = null;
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
