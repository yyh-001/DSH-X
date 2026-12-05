package com.dshx.mobile;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(DshxNativePlugin.class);
        super.onCreate(savedInstanceState);
        // 用 Application 的生命周期回调统计前后台，避免覆写 BridgeActivity 的 onStart/onStop。
        NoticeSyncService.ensureLifecycleTracking(this);
        // 显式路由冷启动通知意图（幂等消费 EXTRA_FROM_NOTIFICATION，不依赖父类是否触发 onNewIntent）。
        routeNotificationInstanceIfNeeded(getIntent());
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

    private static String safeTrim(String value) {
        return value == null ? "" : value.trim();
    }
}
