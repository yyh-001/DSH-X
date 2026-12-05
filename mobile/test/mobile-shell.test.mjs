import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { syncWeb, transformIndexHtml } from '../scripts/sync-web.mjs'
import { computeVersionCode, patchAppBuildGradle, patchManifest } from '../scripts/prepare-android.mjs'

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(MOBILE_DIR, '..')

test('transformIndexHtml: 将 /_dshx/m/ 重写为相对路径并在 app.js 前注入 native-bridge.js', () => {
  const input = [
    '<link rel="stylesheet" href="/_dshx/m/style.css" />',
    '<link rel="icon" type="image/png" href="/_dshx/m/icon.png" />',
    '<script type="module" src="/_dshx/m/app.js"></script>',
  ].join('\n')

  const once = transformIndexHtml(input)
  assert.equal(once.includes('/_dshx/m/'), false)
  assert.ok(once.includes('./style.css'))
  assert.ok(once.includes('./icon.png'))

  const bridgeIdx = once.indexOf('<script src="./native-bridge.js"></script>')
  const appIdx = once.indexOf('<script type="module" src="./app.js"></script>')
  assert.ok(bridgeIdx >= 0 && appIdx > bridgeIdx, 'native-bridge.js 必须在 app.js 之前加载')

  // 重复执行必须幂等，不重复注入 script 标签
  const twice = transformIndexHtml(once)
  assert.equal(twice, once)
})

test('syncWeb: 完整复制手机端控制台资源与原生桥接脚本到目标目录', () => {
  const tempOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-'))
  try {
    syncWeb({ outDir: tempOut })
    for (const file of ['index.html', 'style.css', 'app.js', 'manifest.json', 'icon.png', 'native-bridge.js']) {
      assert.equal(existsSync(join(tempOut, file)), true, `应生成 ${file}`)
    }
    const html = readFileSync(join(tempOut, 'index.html'), 'utf8')
    assert.ok(html.includes('./native-bridge.js'))
    assert.equal(html.includes('/_dshx/m/style.css'), false)
  } finally {
    rmSync(tempOut, { recursive: true, force: true })
  }
})

test('computeVersionCode: 为正式版与 rc 预发布版生成单调递增 versionCode', () => {
  const rc1 = computeVersionCode('0.1.27-rc.1')
  const rc7 = computeVersionCode('0.1.27-rc.7')
  const stable = computeVersionCode('0.1.27')
  const next = computeVersionCode('0.1.28-rc.1')

  assert.ok(rc7 > rc1)
  assert.ok(stable > rc7)
  assert.ok(next > stable)
})

test('patchManifest 与 patchAppBuildGradle: 幂等注入权限、WebView Activity、ZXing 与签名配置', () => {
  const rawManifest = [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <application android:label="@string/app_name">',
    '        <provider android:name="androidx.core.content.FileProvider" />',
    '    </application>',
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '</manifest>',
  ].join('\n')

  const patchedManifestOnce = patchManifest(rawManifest)
  assert.ok(patchedManifestOnce.includes('android.permission.CAMERA'))
  assert.ok(patchedManifestOnce.includes('android.permission.POST_NOTIFICATIONS'))
  assert.ok(patchedManifestOnce.includes('android.permission.FOREGROUND_SERVICE'))
  assert.ok(patchedManifestOnce.includes('android.permission.FOREGROUND_SERVICE_DATA_SYNC'))
  assert.ok(patchedManifestOnce.includes('android.permission.REQUEST_INSTALL_PACKAGES'))
  assert.ok(patchedManifestOnce.includes('android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'))
  assert.ok(patchedManifestOnce.includes('android.permission.SYSTEM_ALERT_WINDOW'))
  assert.ok(patchedManifestOnce.includes('android.hardware.camera.any'))
  assert.ok(patchedManifestOnce.includes('android:networkSecurityConfig="@xml/network_security_config"'))
  assert.ok(patchedManifestOnce.includes('android:usesCleartextTraffic="true"'))
  assert.ok(patchedManifestOnce.includes('.DshWebViewActivity'))
  assert.ok(patchedManifestOnce.includes('.QrScanActivity'))
  assert.ok(patchedManifestOnce.includes('android:screenOrientation="portrait"'))
  assert.ok(patchedManifestOnce.includes('.NoticeSyncService'))
  assert.ok(patchedManifestOnce.includes('foregroundServiceType="dataSync"'))
  assert.ok(patchedManifestOnce.includes('.FloatingWindowService'), '悬浮窗服务必须声明进 AndroidManifest，否则 startService 会失败')
  assert.ok(patchedManifestOnce.includes('android:stopWithTask="false"'))
  assert.equal(patchManifest(patchedManifestOnce), patchedManifestOnce, 'patchManifest 必须幂等')

  const rawGradle = [
    'android {',
    '    defaultConfig {',
    '        versionCode 1',
    '        versionName "1.0"',
    '        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"',
    '    }',
    '    buildTypes {',
    '        release {',
    '            minifyEnabled false',
    '        }',
    '    }',
    '}',
    'dependencies {',
    "    implementation project(':capacitor-android')",
    '}',
  ].join('\n')

  const patchedGradleOnce = patchAppBuildGradle(rawGradle, { versionName: '0.1.27-rc.7', versionCode: 12707 })
  assert.ok(patchedGradleOnce.includes('versionCode 12707'))
  assert.ok(patchedGradleOnce.includes('versionName "0.1.27-rc.7"'))
  assert.ok(patchedGradleOnce.includes('com.journeyapps:zxing-android-embedded:4.3.0'))
  assert.ok(patchedGradleOnce.includes('DSHX_ANDROID_KEYSTORE'))
  assert.ok(patchedGradleOnce.includes('signingConfigs.release'))
  assert.ok(patchedGradleOnce.includes('DSHX_RELEASE_ABI_FILTER'))
  assert.equal(
    patchAppBuildGradle(patchedGradleOnce, { versionName: '0.1.27-rc.7', versionCode: 12707 }),
    patchedGradleOnce,
    'patchAppBuildGradle 必须幂等',
  )
})

test('Android 原生 Java 覆盖层与桥接脚本结构完整', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const mainJava = readFileSync(join(javaDir, 'MainActivity.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const qrJava = readFileSync(join(javaDir, 'QrScanActivity.java'), 'utf8')
  const noticeJava = readFileSync(join(javaDir, 'NoticeSyncService.java'), 'utf8')
  const floatingJava = readFileSync(join(javaDir, 'FloatingWindowService.java'), 'utf8')
  const storeJava = readFileSync(join(javaDir, 'SecureTokenStore.java'), 'utf8')
  const bridgeJs = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const mobileAppJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'app.js'), 'utf8')
  const pillJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'pill.js'), 'utf8')

  assert.ok(mainJava.includes('registerPlugin(DshxNativePlugin.class)'))
  assert.ok(pluginJava.includes('@CapacitorPlugin'))
  assert.ok(pluginJava.includes('scanQr'))
  assert.ok(pluginJava.includes('QrScanActivity'))
  assert.ok(pluginJava.includes('configureNotifications'))
  assert.ok(pluginJava.includes('getBackgroundState'))
  assert.ok(pluginJava.includes('requestBackgroundPermission'))
  assert.ok(pluginJava.includes('getFloatingWindowState'))
  assert.ok(pluginJava.includes('requestOverlayPermission'))
  assert.ok(pluginJava.includes('setFloatingWindowEnabled'))
  assert.ok(floatingJava.includes('TYPE_APPLICATION_OVERLAY'))
  assert.ok(floatingJava.includes('Settings.canDrawOverlays'))
  assert.ok(floatingJava.includes('BUBBLE_DP = 46'))
  assert.ok(floatingJava.includes('R.drawable.dshx_bubble'))
  assert.ok(pluginJava.includes('openDshInstance'))
  assert.ok(pluginJava.includes('getAppInfo'))
  assert.ok(pluginJava.includes('downloadAndInstallApk'))
  assert.ok(qrJava.includes('TRY_HARDER'))
  assert.ok(qrJava.includes('MIXED_SCAN'))
  assert.ok(qrJava.includes('FocusMode.CONTINUOUS'))
  assert.ok(noticeJava.includes('/_dshx/api/notices'))
  assert.ok(noticeJava.includes('dshx_approval'))
  assert.ok(noticeJava.includes('DshWebViewActivity'))
  assert.ok(noticeJava.includes('onActivityStarted'))
  assert.ok(noticeJava.includes('stopForeground'))
  assert.ok(webViewJava.includes('/_dshx/api/session/bootstrap'))
  assert.ok(webViewJava.includes('dsh-x-device='))
  assert.ok(webViewJava.includes('/_dshx/open/'))
  assert.ok(webViewJava.includes('EXTRA_DARK_THEME'))
  assert.equal(webViewJava.includes('buildTopBar'), false, '顶部导航条已移除')
  assert.equal(webViewJava.includes('buildFloatingPill'), false, 'WebView 内不再画悬浮胶囊，改用系统悬浮球')
  assert.ok(webViewJava.includes('DSHXNativeApp'))
  assert.ok(pillJs.includes('DSHXNativeApp'))
  assert.ok(storeJava.includes('AndroidKeyStore'))
  assert.ok(bridgeJs.includes('window.DSHXNative'))
  assert.ok(bridgeJs.includes('configureNotifications'))
  assert.ok(bridgeJs.includes('downloadAndInstallApk'))
  assert.ok(bridgeJs.includes('getBackgroundState'))
  assert.ok(bridgeJs.includes('requestBackgroundPermission'))
  assert.ok(bridgeJs.includes('getFloatingWindowState'))
  assert.ok(bridgeJs.includes('requestOverlayPermission'))
  assert.ok(bridgeJs.includes('setFloatingWindowEnabled'))
  assert.ok(mobileAppJs.includes('getNativeBridge'))
  assert.ok(mobileAppJs.includes('openNativeDshInstance'))
  assert.ok(mobileAppJs.includes('syncNativeNotifications'))
  assert.ok(mobileAppJs.includes('ensureNativeNotificationDefaults'))
  assert.ok(mobileAppJs.includes('refreshNativeBackgroundState'))
  assert.ok(mobileAppJs.includes('refreshFloatingWindowState'))
  assert.ok(mobileAppJs.includes('checkAppUpdate'))
  assert.ok(mobileAppJs.includes('submitPairNow'))

  const prepareJs = readFileSync(join(MOBILE_DIR, 'scripts', 'prepare-android.mjs'), 'utf8')
  assert.ok(prepareJs.includes("'FloatingWindowService.java'"), 'prepare-android 必须复制悬浮窗服务源码')
  assert.ok(prepareJs.includes('dshx_bubble.png'), 'prepare-android 必须把悬浮球头像打包进 res')

  const gitignore = readFileSync(join(MOBILE_DIR, '.gitignore'), 'utf8')
  const lines = gitignore.split(/\r?\n/).map((l) => l.trim())
  assert.ok(lines.includes('/android/'), 'mobile/.gitignore 必须锚定 /android/，防止误忽略 native/android/')
  assert.equal(lines.includes('android/'), false, 'mobile/.gitignore 不能包含未锚定的 android/')
})

test('Android 通知点击意图透传：带实例直达 DshWebViewActivity、热切换走 onNewIntent、冷启动返回控制台保留主机', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const noticeJava = readFileSync(join(javaDir, 'NoticeSyncService.java'), 'utf8')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const mainJava = readFileSync(join(javaDir, 'MainActivity.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')

  // NoticeSyncService: buildTapIntent 透传完整 hostId/hostName/origin/instanceKey/fromNotification，并带 SINGLE_TOP
  assert.ok(noticeJava.includes('static Intent buildTapIntent('), 'NoticeSyncService 应提供 buildTapIntent 统一构造通知意图')
  assert.ok(noticeJava.includes('DshWebViewActivity.EXTRA_HOST_ID'), '通知意图必须透传 EXTRA_HOST_ID')
  assert.ok(noticeJava.includes('DshWebViewActivity.EXTRA_HOST_NAME'), '通知意图必须透传 EXTRA_HOST_NAME')
  assert.ok(noticeJava.includes('DshWebViewActivity.EXTRA_FROM_NOTIFICATION'), '通知意图必须标记 EXTRA_FROM_NOTIFICATION')
  assert.ok(noticeJava.includes('Intent.FLAG_ACTIVITY_SINGLE_TOP'), '通知意图应携带 FLAG_ACTIVITY_SINGLE_TOP 以便原地切换实例')

  // DshWebViewActivity: 覆写 onNewIntent、校验 loadGeneration 防并发覆盖、冷启动返回控制台不甩回桌面
  assert.ok(webViewJava.includes('EXTRA_HOST_ID'), 'DshWebViewActivity 必须定义 EXTRA_HOST_ID')
  assert.ok(webViewJava.includes('EXTRA_FROM_NOTIFICATION'), 'DshWebViewActivity 必须定义 EXTRA_FROM_NOTIFICATION')
  assert.ok(webViewJava.includes('protected void onNewIntent(Intent intent)'), 'DshWebViewActivity 必须覆写 onNewIntent 接管新通知目标')
  assert.ok(webViewJava.includes('loadGeneration.incrementAndGet()'), '快速切换实例时需通过代次号丢弃过期 bootstrap 回调')
  assert.ok(webViewJava.includes('private void returnToConsole()'), 'DshWebViewActivity 需封装 returnToConsole 处理栈底返回')
  assert.ok(webViewJava.includes('isTaskRoot()'), '从通知冷启动直达实例时，返回控制台需在 isTaskRoot 条件下拉起 MainActivity')
  assert.ok(webViewJava.includes('new SecureTokenStore(this).getToken(hostId)'), 'Intent 未内联 token 时需按 hostId 从密钥库补齐')

  // MainActivity 与 DshxNativePlugin: 承接冷/热启动无实例通知与控制台回落意图，消费后清理 extras 防止旋转重放
  assert.ok(mainJava.includes('protected void onNewIntent(Intent intent)'), 'MainActivity 必须覆写 onNewIntent 并更新 Intent')
  assert.ok(mainJava.includes('routeNotificationInstanceIfNeeded(getIntent())'), 'MainActivity.onCreate 必须显式路由冷启动通知意图')
  assert.ok(mainJava.includes('routeNotificationInstanceIfNeeded'), 'MainActivity 需支持将经由主入口的通知实例意图转发到 DshWebViewActivity')
  assert.ok(pluginJava.includes('captureLaunchTarget(activity.getIntent())'), 'DshxNativePlugin.load 必须在冷启动时捕获 Activity Intent')
  assert.ok(pluginJava.includes('protected void handleOnNewIntent(Intent intent)'), 'DshxNativePlugin 必须覆写 handleOnNewIntent 捕获通知上下文')
  assert.ok(pluginJava.includes('public void consumeLaunchTarget(PluginCall call)'), 'DshxNativePlugin 必须暴露 consumeLaunchTarget 供冷启动读取')
  assert.ok(pluginJava.includes('clearLaunchTargetExtras(activity.getIntent())'), 'consumeLaunchTarget 消费后必须清理启动 Intent extras，防止旋转重建重复切主机')
  assert.ok(pluginJava.includes('notifyListeners("notificationTarget", target, true)'), 'DshxNativePlugin 需以 retainUntilConsumed 发送 notificationTarget 事件')
})

test('NoticeSyncService 有界指数退避与重连复位逻辑完整且封顶', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const noticeJava = readFileSync(join(javaDir, 'NoticeSyncService.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')

  // 不再使用固定周期 scheduleWithFixedDelay 死循环耗电，改为按退避动态 reschedule
  assert.equal(noticeJava.includes('scheduleWithFixedDelay'), false, '不应继续使用固定间隔 scheduleWithFixedDelay')
  assert.ok(noticeJava.includes('computeNextPollDelaySeconds'), '应具备 computeNextPollDelaySeconds 退避计算')
  assert.ok(noticeJava.includes('MAX_BACKOFF_SECONDS'), '指数退避必须有明确封顶上限')
  assert.ok(noticeJava.includes('pollGeneration'), '退避调度需用代次号防止旧轮次失败覆盖刚重置的退避状态')
  assert.ok(noticeJava.includes('resetBackoffAndPollNow'), '前台恢复与网络恢复需重置退避并立即补拉')
  assert.ok(noticeJava.includes('notifyNetworkRestored'), '需提供静态 notifyNetworkRestored 入口供原生桥与网络回调调用')
  assert.ok(noticeJava.includes('registerDefaultNetworkCallback'), '具备权限时应监听 ConnectivityManager 网络恢复')
  assert.ok(noticeJava.includes('ACCESS_NETWORK_STATE'), '注册网络回调前必须校验 ACCESS_NETWORK_STATE 权限，防止 SecurityException')
  assert.ok(noticeJava.includes('unregisterNetworkCallbackSafe'), 'onDestroy 必须反注册网络回调防止泄漏')
  assert.ok(pluginJava.includes('public void notifyNetworkOnline(PluginCall call)'), 'DshxNativePlugin 需暴露 notifyNetworkOnline 桥接前端 online 事件')

  // 解析常量并校核指数退避曲线（8 → 16 → 32 → 64 → 120 → 120）
  const base = Number(noticeJava.match(/POLL_INTERVAL_SECONDS\s*=\s*(\d+)L/)?.[1])
  const cap = Number(noticeJava.match(/MAX_BACKOFF_SECONDS\s*=\s*(\d+)L/)?.[1])
  const maxShift = Number(noticeJava.match(/MAX_BACKOFF_SHIFT\s*=\s*(\d+)/)?.[1])
  assert.equal(base, 8)
  assert.equal(cap, 120)
  assert.equal(maxShift, 4)

  const calc = (failures) => {
    if (failures <= 0) return base
    const shift = Math.min(failures, maxShift)
    return Math.min(cap, Math.max(base, base << shift))
  }
  assert.deepEqual([0, 1, 2, 3, 4, 5, 99].map(calc), [8, 16, 32, 64, 120, 120, 120])
})

test('native-bridge.js 运行时：透传 hostId、消费通知目标自动切换主机、并在 online 时通知原生重置退避', async () => {
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const storage = new Map()
  const listeners = new Map()
  const winListeners = new Map()
  const openedPayloads = []
  let onlineNotified = 0
  let hostSelectChanges = 0

  const hostSelect = {
    value: 'host-a',
    options: [{ value: 'host-a' }, { value: 'host-b' }],
    dispatchEvent(evt) {
      if (evt?.type === 'change') hostSelectChanges += 1
    },
  }

  const sandbox = {
    window: {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          DshxNative: {
            async openDshInstance(payload) {
              openedPayloads.push(payload)
              return { closed: true }
            },
            async consumeLaunchTarget() {
              return { hasTarget: true, hostId: 'host-b', origin: 'https://b.example', fromNotification: true }
            },
            async notifyNetworkOnline() {
              onlineNotified += 1
              return { ok: true }
            },
            addListener(name, fn) {
              listeners.set(name, fn)
              return { remove() {} }
            },
          },
        },
      },
      addEventListener(name, fn) {
        winListeners.set(name, fn)
      },
      open() {},
    },
    localStorage: {
      setItem(k, v) {
        storage.set(k, String(v))
      },
      getItem(k) {
        return storage.has(k) ? storage.get(k) : null
      },
    },
    document: {
      getElementById(id) {
        return id === 'hostSelect' ? hostSelect : null
      },
    },
    Event: class MockEvent {
      constructor(type) {
        this.type = type
      }
    },
    performance: { now: () => 100 },
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox

  vm.runInNewContext(bridgeSrc, sandbox)
  // 等待 consumeLaunchTarget 微任务完成
  await new Promise((r) => setImmediate(r))

  assert.equal(storage.get('dshx_mobile_active_host_id'), 'host-b', '冷启动消费通知目标后应写入活跃主机 ID')
  assert.equal(hostSelect.value, 'host-b', '下拉框包含目标主机时应同步选中')
  assert.equal(hostSelectChanges, 1, '切换主机后应触发 change 事件让控制台加载目标主机')

  // 验证热启动 notificationTarget 事件也能切回另一台主机
  listeners.get('notificationTarget')({ hasTarget: true, hostId: 'host-a', fromNotification: true })
  assert.equal(storage.get('dshx_mobile_active_host_id'), 'host-a')
  assert.equal(hostSelect.value, 'host-a')
  assert.equal(hostSelectChanges, 2)

  // 验证 openDshInstance 透传 hostId / hostName
  await sandbox.window.DSHXNative.openDshInstance({
    origin: 'http://192.168.1.10:3456',
    instanceKey: '0.2.1@web',
    token: 'tok-1',
    hostId: 'host-b',
    hostName: 'Workstation',
    instanceTitle: 'Web',
  })
  assert.equal(openedPayloads.length, 1)
  assert.equal(openedPayloads[0].hostId, 'host-b')
  assert.equal(openedPayloads[0].hostName, 'Workstation')

  // 验证 online 事件触发原生退避重置
  assert.equal(typeof winListeners.get('online'), 'function')
  winListeners.get('online')()
  await new Promise((r) => setImmediate(r))
  assert.equal(onlineNotified, 1, '浏览器 online 事件应触发原生 notifyNetworkOnline 复位退避')
})
