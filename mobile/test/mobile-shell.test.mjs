import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  MOBILE_WEB_ASSETS,
  extractRelativeEsmSpecifiers,
  minifyCss,
  minifyJs,
  syncWeb,
  transformIndexHtml,
  verifyBundledEsmImports,
} from '../scripts/sync-web.mjs'
import {
  ANDROID_RES_OVERLAYS,
  applyAndroidResOverlays,
  applyAppLauncherIcons,
  computeVersionCode,
  patchAppBuildGradle,
  patchManifest,
} from '../scripts/prepare-android.mjs'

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

test('syncWeb: 完整复制统一轻壳 ESM 模块与原生桥接脚本（已移除旧版 manage.js），并拦截静态与动态缺失导入', () => {
  assert.equal(MOBILE_WEB_ASSETS.includes('manage.js'), false, '旧版四栏 manage.js 已彻底删除，不应再进入 MOBILE_WEB_ASSETS')
  assert.deepEqual(
    extractRelativeEsmSpecifiers([
      "import { a } from './i18n.js'",
      "export { b } from './routes.js'",
      "const mod = await import('./pwa-guide.js')",
      "const lazy = await import(`./extra.js?v=1`)",
    ].join('\n')).sort(),
    ['./extra.js?v=1', './i18n.js', './pwa-guide.js', './routes.js'],
  )

  const tempOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-'))
  try {
    syncWeb({ outDir: tempOut })
    for (const file of [
      'index.html',
      'style.css',
      'app.js',
      'i18n.js',
      'routes.js',
      'pwa-guide.js',
      'manifest.json',
      'icon.png',
      'native-bridge.js',
    ]) {
      assert.equal(existsSync(join(tempOut, file)), true, `应生成 ${file}`)
    }
    assert.equal(existsSync(join(tempOut, 'manage.js')), false, '产物中不应残留旧版 manage.js')
    const html = readFileSync(join(tempOut, 'index.html'), 'utf8')
    assert.ok(html.includes('./native-bridge.js'))
    assert.equal(html.includes('/_dshx/m/'), false)
    assert.doesNotThrow(() => verifyBundledEsmImports(tempOut))
  } finally {
    rmSync(tempOut, { recursive: true, force: true })
  }

  // 构造缺失静态相对 ESM 依赖的源码目录，syncWeb 必须抛出明确错误阻止生成残缺包
  const tempSrc = mkdtempSync(join(tmpdir(), 'dshx-mobile-src-broken-'))
  const tempBrokenOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-broken-'))
  try {
    writeFileSync(join(tempSrc, 'index.html'), '<script type="module" src="/_dshx/m/app.js"></script>', 'utf8')
    writeFileSync(join(tempSrc, 'style.css'), 'body{}', 'utf8')
    writeFileSync(join(tempSrc, 'manifest.json'), '{}', 'utf8')
    writeFileSync(join(tempSrc, 'app.js'), "import { foo } from './missing-module.js'\nconsole.log(foo)\n", 'utf8')
    assert.throws(
      () => syncWeb({ srcMobileDir: tempSrc, outDir: tempBrokenOut }),
      /missing-module\.js/,
      '缺失被静态 ESM 引用的本地模块时 syncWeb 必须失败',
    )
  } finally {
    rmSync(tempSrc, { recursive: true, force: true })
    rmSync(tempBrokenOut, { recursive: true, force: true })
  }

  // 构造缺失动态 import('./...') 依赖的源码目录，verifyBundledEsmImports / syncWeb 必须同样拦截
  const tempDynSrc = mkdtempSync(join(tmpdir(), 'dshx-mobile-src-dyn-broken-'))
  const tempDynOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-dyn-broken-'))
  try {
    writeFileSync(join(tempDynSrc, 'index.html'), '<script type="module" src="/_dshx/m/app.js"></script>', 'utf8')
    writeFileSync(join(tempDynSrc, 'style.css'), 'body{}', 'utf8')
    writeFileSync(join(tempDynSrc, 'manifest.json'), '{}', 'utf8')
    writeFileSync(
      join(tempDynSrc, 'app.js'),
      "export async function openManage() { return import('./missing-lazy-manage.js') }\n",
      'utf8',
    )
    assert.throws(
      () => syncWeb({ srcMobileDir: tempDynSrc, outDir: tempDynOut }),
      /missing-lazy-manage\.js/,
      '缺失动态 import() 目标时 syncWeb 必须失败',
    )
  } finally {
    rmSync(tempDynSrc, { recursive: true, force: true })
    rmSync(tempDynOut, { recursive: true, force: true })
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
  assert.ok(patchedManifestOnce.includes('android.permission.ACCESS_NETWORK_STATE'), '必须声明 ACCESS_NETWORK_STATE 以便注册 ConnectivityManager 回调')
  assert.ok(patchedManifestOnce.includes('android.permission.CAMERA'))
  assert.ok(patchedManifestOnce.includes('android.permission.POST_NOTIFICATIONS'))
  assert.ok(patchedManifestOnce.includes('android.permission.FOREGROUND_SERVICE'))
  assert.ok(patchedManifestOnce.includes('android.permission.FOREGROUND_SERVICE_DATA_SYNC'))
  assert.ok(patchedManifestOnce.includes('android.permission.REQUEST_INSTALL_PACKAGES'))
  assert.ok(patchedManifestOnce.includes('android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'))
  assert.equal(patchedManifestOnce.includes('android.permission.SYSTEM_ALERT_WINDOW'), false, '不再声明系统悬浮窗权限')
  assert.ok(patchedManifestOnce.includes('android.hardware.camera.any'))
  assert.ok(patchedManifestOnce.includes('android:networkSecurityConfig="@xml/network_security_config"'))
  assert.ok(patchedManifestOnce.includes('android:usesCleartextTraffic="true"'))
  assert.ok(patchedManifestOnce.includes('android:allowBackup="false"'), '必须禁用 android:allowBackup 防止密钥库与加密 SharedPreferences 不一致')
  assert.equal(patchedManifestOnce.includes('android:allowBackup="true"'), false)
  assert.ok(patchedManifestOnce.includes('.DshWebViewActivity'))
  assert.ok(
    patchedManifestOnce.includes('android:theme="@style/AppTheme.NoActionBar"'),
    'DshWebViewActivity 应使用 DayNight 的 AppTheme.NoActionBar 避免深色模式白闪',
  )
  assert.equal(patchedManifestOnce.includes('Theme.AppCompat.Light.NoActionBar'), false)
  assert.ok(patchedManifestOnce.includes('.QrScanActivity'))
  assert.ok(patchedManifestOnce.includes('android:screenOrientation="portrait"'))
  assert.ok(patchedManifestOnce.includes('.NoticeSyncService'))
  assert.ok(patchedManifestOnce.includes('foregroundServiceType="dataSync"'))
  assert.equal(patchedManifestOnce.includes('.FloatingWindowService'), false, '不再注入 FloatingWindowService 声明')
  assert.equal(patchedManifestOnce.includes('android:stopWithTask="false"'), false)
  assert.equal(patchManifest(patchedManifestOnce), patchedManifestOnce, 'patchManifest 必须幂等')

  // 旧版已生成的 Manifest 若残留 Light.NoActionBar、SYSTEM_ALERT_WINDOW 与 .FloatingWindowService，patchManifest 应幂等清理升级
  const legacyManifest = patchedManifestOnce
    .replace(
      'android:theme="@style/AppTheme.NoActionBar"',
      'android:theme="@style/Theme.AppCompat.Light.NoActionBar"',
    )
    .replace(
      '<uses-permission android:name="android.permission.CAMERA" />',
      '<uses-permission android:name="android.permission.CAMERA" />\n    <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" />',
    )
    .replace(
      '        <provider',
      [
        '        <service',
        '            android:name=".FloatingWindowService"',
        '            android:exported="false"',
        '            android:stopWithTask="false" />',
        '',
        '        <provider',
      ].join('\n'),
    )
  const upgraded = patchManifest(legacyManifest)
  assert.equal(upgraded.includes('SYSTEM_ALERT_WINDOW'), false, '遗留 SYSTEM_ALERT_WINDOW 权限必须被清理')
  assert.equal(upgraded.includes('FloatingWindowService'), false, '遗留 FloatingWindowService 服务声明必须被清理')
  assert.ok(upgraded.includes('android.permission.ACCESS_NETWORK_STATE'))
  assert.equal(upgraded, patchedManifestOnce)
  assert.equal(patchManifest(upgraded), upgraded)

  // Capacitor 默认模板带 android:allowBackup="true"：必须改写为 false 且保持幂等
  const capacitorDefaultManifest = [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <application',
    '        android:allowBackup="true"',
    '        android:label="@string/app_name">',
    '        <provider android:name="androidx.core.content.FileProvider" />',
    '    </application>',
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '</manifest>',
  ].join('\n')
  const patchedCapOnce = patchManifest(capacitorDefaultManifest)
  assert.ok(patchedCapOnce.includes('android:allowBackup="false"'))
  assert.equal(patchedCapOnce.includes('android:allowBackup="true"'), false)
  assert.equal(patchManifest(patchedCapOnce), patchedCapOnce, '替换 allowBackup="true" 后必须保持幂等')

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
  const storeJava = readFileSync(join(javaDir, 'SecureTokenStore.java'), 'utf8')
  const bridgeJs = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const mobileAppJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'app.js'), 'utf8')
  const pillJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'pill.js'), 'utf8')

  assert.equal(existsSync(join(javaDir, 'FloatingWindowService.java')), false, 'FloatingWindowService.java 必须已彻底删除')
  assert.ok(mainJava.includes('registerPlugin(DshxNativePlugin.class)'))
  assert.ok(pluginJava.includes('@CapacitorPlugin'))
  assert.ok(pluginJava.includes('scanQr'))
  assert.ok(pluginJava.includes('QrScanActivity'))
  assert.ok(pluginJava.includes('configureNotifications'))
  assert.ok(pluginJava.includes('getBackgroundState'))
  assert.ok(pluginJava.includes('requestBackgroundPermission'))
  assert.equal(pluginJava.includes('FloatingWindowService'), false, 'DshxNativePlugin 不应残留 FloatingWindowService 引用')
  assert.equal(pluginJava.includes('getFloatingWindowState'), false)
  assert.equal(pluginJava.includes('requestOverlayPermission'), false)
  assert.equal(pluginJava.includes('setFloatingWindowEnabled'), false)
  assert.ok(pluginJava.includes('notifyListeners("networkChanged"'), 'DshxNativePlugin 必须推送前台 networkChanged 事件')
  assert.ok(pluginJava.includes('registerDefaultNetworkCallback'), 'DshxNativePlugin 必须监听 ConnectivityManager 网络变化')
  assert.ok(pluginJava.includes('unregisterNetworkCallbackSafe'), 'DshxNativePlugin 必须在 handleOnDestroy 释放网络回调')
  assert.ok(pluginJava.includes('public void prewarmSession(PluginCall call)'), 'DshxNativePlugin 必须暴露 prewarmSession')
  assert.ok(pluginJava.includes('prewarmExecutor.shutdownNow()'), 'handleOnDestroy 必须关闭 prewarmExecutor')
  assert.ok(pluginJava.includes('DshWebViewActivity.prewarmSessionSync'))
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
  assert.equal(webViewJava.includes('FloatingWindowService'), false, 'DshWebViewActivity 不应残留 FloatingWindowService 引用')
  assert.equal(webViewJava.includes('buildTopBar'), false)
  assert.equal(webViewJava.includes('buildFloatingPill'), false)
  assert.ok(webViewJava.includes('buildConsoleBar'), 'DshWebViewActivity 必须提供内置控制台栏 buildConsoleBar')
  assert.ok(webViewJava.includes('reloadInstance'), 'DshWebViewActivity 必须提供刷新实例方法 reloadInstance')
  assert.ok(webViewJava.includes('WARM_SESSIONS'), 'DshWebViewActivity 必须维护进程内会话预热缓存 WARM_SESSIONS')
  assert.ok(webViewJava.includes('sha256Hex'), 'WARM_SESSIONS 键必须使用 Token 哈希而非明文 Bearer Token')
  assert.ok(webViewJava.includes('prewarmSessionSync'), 'DshWebViewActivity 必须提供 prewarmSessionSync')
  assert.ok(webViewJava.includes('invalidateWarmSession'), 'DshWebViewActivity 必须提供 invalidateWarmSession')
  assert.ok(webViewJava.includes('transientRetryCount'), 'DshWebViewActivity 必须支持瞬断自动重试')
  assert.ok(webViewJava.includes('ERROR_NETWORK_CHANGED'), '瞬断自动重试必须覆盖 -21 ERR_NETWORK_CHANGED')
  assert.ok(webViewJava.includes('registerDefaultNetworkCallback'), 'DshWebViewActivity 报错页应在网络恢复时自动重试')
  assert.ok(webViewJava.includes('unregisterNetworkCallbackSafe'), 'DshWebViewActivity 必须在 onDestroy 释放网络回调')
  assert.ok(webViewJava.includes('WebSettings.LOAD_DEFAULT'))
  assert.ok(webViewJava.includes('DSHXNativeApp'))
  assert.ok(pillJs.includes('DSHXNativeApp'))
  assert.ok(storeJava.includes('AndroidKeyStore'))
  assert.equal(storeJava.includes('.apply()'), false, 'SecureTokenStore 必须使用同步 commit() 防止划掉 App 丢 token')
  assert.ok(storeJava.includes('.commit()'), 'SecureTokenStore 必须使用同步 commit() 刷盘')
  assert.ok(storeJava.includes('synchronized List<String> listHostIds()'), 'SecureTokenStore 必须暴露 listHostIds() 仅返回 hostId 键名')
  assert.ok(storeJava.includes('prefs.getAll()') && storeJava.includes('.keySet()'))
  assert.ok(storeJava.includes('for (int attempt = 0; attempt < 2; attempt++)'), 'SecureTokenStore.getToken 应对 KeyStore 瞬时异常重试一次')

  assert.ok(pluginJava.includes('public void saveAppState(PluginCall call)'), 'DshxNativePlugin 必须暴露 saveAppState')
  assert.ok(pluginJava.includes('public void loadAppState(PluginCall call)'), 'DshxNativePlugin 必须暴露 loadAppState')
  assert.ok(pluginJava.includes('"dshx_mobile_state"'), 'DshxNativePlugin 必须使用独立 SharedPreferences dshx_mobile_state')
  assert.ok(pluginJava.includes('"dshx_notice_sync"'), 'loadAppState 必须支持从 dshx_notice_sync 回退恢复主机')
  assert.ok(pluginJava.includes('storedTokenHostIds'), 'loadAppState 必须返回 storedTokenHostIds')
  assert.ok(pluginJava.includes('fallbackHost'), 'loadAppState 必须返回 fallbackHost')
  assert.ok(pluginJava.includes('editor.commit()'), 'saveAppState 必须同步 commit() 落盘')
  assert.ok(bridgeJs.includes('window.DSHXNative'))
  assert.ok(bridgeJs.includes('saveAppState'))
  assert.ok(bridgeJs.includes('loadAppState'))
  assert.ok(bridgeJs.includes('configureNotifications'))
  assert.ok(bridgeJs.includes('downloadAndInstallApk'))
  assert.ok(bridgeJs.includes('getBackgroundState'))
  assert.ok(bridgeJs.includes('requestBackgroundPermission'))
  assert.ok(bridgeJs.includes('onNetworkChange'))
  assert.ok(bridgeJs.includes('prewarmSession'))
  assert.ok(bridgeJs.includes('connectTimeoutMs'))
  assert.ok(bridgeJs.includes('readTimeoutMs'))
  assert.equal(bridgeJs.includes('getFloatingWindowState'), false)
  assert.equal(bridgeJs.includes('requestOverlayPermission'), false)
  assert.equal(bridgeJs.includes('setFloatingWindowEnabled'), false)
  assert.ok(mobileAppJs.includes('getNativeBridge'))
  assert.ok(mobileAppJs.includes('openNativeDshInstance'))
  assert.ok(mobileAppJs.includes('syncNativeNotificationsForHost'))
  assert.ok(mobileAppJs.includes('refreshNativeSettingsUI'))
  assert.equal(mobileAppJs.includes('refreshFloatingWindowState'), false, 'app.js 不应残留悬浮窗逻辑')
  assert.ok(mobileAppJs.includes('prewarmSession'))
  assert.ok(mobileAppJs.includes('onNetworkChange'))
  assert.ok(mobileAppJs.includes('checkNativeApkUpdate'))
  assert.ok(mobileAppJs.includes('submitPairForm'))
  assert.ok(mobileAppJs.includes('openLiveUpdateSettings'))

  const prepareJs = readFileSync(join(MOBILE_DIR, 'scripts', 'prepare-android.mjs'), 'utf8')
  assert.equal(prepareJs.includes("copyFileSync(APP_ICON_SRC, join(nodpiDir, 'dshx_bubble.png'))"), false, 'prepare-android 不再打包悬浮球图标')
  assert.equal(prepareJs.includes("'android.permission.SYSTEM_ALERT_WINDOW'"), false, 'prepare-android 不再注入 SYSTEM_ALERT_WINDOW')
  assert.ok(prepareJs.includes('android.permission.ACCESS_NETWORK_STATE'), 'prepare-android 必须声明 ACCESS_NETWORK_STATE')
  assert.ok(prepareJs.includes("rmSync(join(javaDestDir, 'FloatingWindowService.java'), { force: true })"), 'prepare-android 需清理旧目录残留的 FloatingWindowService.java')
  assert.ok(prepareJs.includes("rmSync(join(resDir, 'drawable-nodpi', 'dshx_bubble.png'), { force: true })"), 'prepare-android 需清理旧目录残留的 dshx_bubble.png')
  assert.ok(prepareJs.includes('applyAndroidResOverlays'), 'prepare-android 必须复制启动主题/色彩/品牌 Splash 覆盖层')

  const capConfig = JSON.parse(readFileSync(join(MOBILE_DIR, 'capacitor.config.json'), 'utf8'))
  assert.equal(capConfig.backgroundColor, '#f4f6fb', 'capacitor.config.json 必须设置背景色防止 WebView 初始白屏')

  const gitignore = readFileSync(join(MOBILE_DIR, '.gitignore'), 'utf8')
  const lines = gitignore.split(/\r?\n/).map((l) => l.trim())
  assert.ok(lines.includes('/android/'), 'mobile/.gitignore 必须锚定 /android/，防止误忽略 native/android/')
  assert.equal(lines.includes('android/'), false, 'mobile/.gitignore 不能包含未锚定的 android/')
})

test('Android 零白屏启动主题、DayNight 色彩、矢量品牌 Splash、退场与过渡动效完整', () => {
  const resRoot = join(MOBILE_DIR, 'native', 'android', 'res')
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')

  const lightColors = readFileSync(join(resRoot, 'values', 'colors.xml'), 'utf8')
  const darkColors = readFileSync(join(resRoot, 'values-night', 'colors.xml'), 'utf8')
  const lightStyles = readFileSync(join(resRoot, 'values', 'styles.xml'), 'utf8')
  const darkStyles = readFileSync(join(resRoot, 'values-night', 'styles.xml'), 'utf8')
  const splashLogo = readFileSync(join(resRoot, 'drawable', 'splash_logo.xml'), 'utf8')
  const splashBrand = readFileSync(join(resRoot, 'drawable', 'splash_brand.xml'), 'utf8')
  const mainJava = readFileSync(join(javaDir, 'MainActivity.java'), 'utf8')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')

  // DayNight 色彩资源
  assert.ok(lightColors.includes('name="dshx_launch_bg">#F4F6FB</color>'))
  assert.ok(lightColors.includes('name="colorPrimary">#2563EB</color>'))
  assert.ok(darkColors.includes('name="dshx_launch_bg">#0F1014</color>'))
  assert.ok(darkColors.includes('name="colorPrimary">#181A20</color>'))

  // 矢量启动 Logo（108x108 画布 + 居中 52x52 安全区圆角方徽 + DX 几何笔画）
  assert.ok(ANDROID_RES_OVERLAYS.includes('drawable/splash_logo.xml'), 'ANDROID_RES_OVERLAYS 必须包含 drawable/splash_logo.xml')
  assert.ok(splashLogo.includes('<vector'))
  assert.ok(splashLogo.includes('android:width="108dp"'))
  assert.ok(splashLogo.includes('android:height="108dp"'))
  assert.ok(splashLogo.includes('android:viewportWidth="108"'))
  assert.ok(splashLogo.includes('android:viewportHeight="108"'))
  assert.ok(splashLogo.includes('#2563EB'))
  assert.ok(splashLogo.includes('M40,28 L68,28 A12,12 0 0,1 80,40 L80,68 A12,12 0 0,1 68,80 L40,80 A12,12 0 0,1 28,68 L28,40 A12,12 0 0,1 40,28 Z'))
  assert.ok(splashLogo.includes('#33FFFFFF'))
  assert.ok(splashLogo.includes('android:strokeColor="#FFFFFF"'))
  assert.ok(splashLogo.includes('android:strokeLineCap="round"'))
  assert.ok(splashLogo.includes('android:strokeWidth="4.2"'))

  // 品牌启动图（layer-list + 120dp 居中矢量图标，不再直接裁切方图 mipmap）
  assert.ok(splashBrand.includes('<layer-list'))
  assert.ok(splashBrand.includes('@color/dshx_launch_bg'))
  assert.ok(splashBrand.includes('@drawable/splash_logo'))
  assert.equal(splashBrand.includes('@mipmap/ic_launcher'), false, 'splash_brand.xml 不应再引用 @mipmap/ic_launcher')
  assert.ok(splashBrand.includes('android:width="120dp"'))
  assert.ok(splashBrand.includes('android:height="120dp"'))
  assert.ok(splashBrand.includes('android:gravity="center"'))

  // DayNight Launch Theme 与 NoActionBar Theme
  for (const [label, xml, lightStatus] of [
    ['values/styles.xml', lightStyles, 'true'],
    ['values-night/styles.xml', darkStyles, 'false'],
  ]) {
    assert.ok(xml.includes('name="AppTheme" parent="Theme.AppCompat.DayNight.DarkActionBar"'), label)
    assert.ok(xml.includes('name="AppTheme.NoActionBar" parent="Theme.AppCompat.DayNight.NoActionBar"'), label)
    assert.ok(xml.includes('name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen"'), label)
    assert.ok(xml.includes('name="windowSplashScreenBackground">@color/dshx_launch_bg</item>'), label)
    assert.ok(xml.includes('name="windowSplashScreenAnimatedIcon">@drawable/splash_logo</item>'), label)
    assert.equal(xml.includes('@mipmap/ic_launcher'), false, `${label} 不应将全幅方图 @mipmap/ic_launcher 直接传给 SplashScreen`)
    assert.ok(xml.includes('name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>'), label)
    assert.ok(xml.includes('name="android:windowBackground">@drawable/splash_brand</item>'), label)
    assert.ok(xml.includes(`name="android:windowLightStatusBar">${lightStatus}</item>`), label)
  }

  // applyAndroidResOverlays 复制全部覆盖层并清除 Capacitor 默认 splash.png
  const tempRes = mkdtempSync(join(tmpdir(), 'dshx-android-res-'))
  try {
    for (const dir of ['drawable', 'drawable-land-hdpi', 'drawable-port-xxxhdpi']) {
      mkdirSync(join(tempRes, dir), { recursive: true })
      writeFileSync(join(tempRes, dir, 'splash.png'), 'stub')
    }
    applyAndroidResOverlays(tempRes)
    for (const rel of ANDROID_RES_OVERLAYS) {
      assert.equal(existsSync(join(tempRes, rel)), true, `应复制覆盖资源 ${rel}`)
    }
    for (const dir of ['drawable', 'drawable-land-hdpi', 'drawable-port-xxxhdpi']) {
      assert.equal(existsSync(join(tempRes, dir, 'splash.png')), false, `应清理默认 ${dir}/splash.png`)
    }
  } finally {
    rmSync(tempRes, { recursive: true, force: true })
  }

  // MainActivity 同步窗口与 WebView 深浅色背景，并注册 Android 12+ 柔和退场动画
  assert.ok(mainJava.includes('Configuration.UI_MODE_NIGHT_MASK'))
  assert.ok(mainJava.includes('Configuration.UI_MODE_NIGHT_YES'))
  assert.ok(mainJava.includes('#0F1014'))
  assert.ok(mainJava.includes('#F4F6FB'))
  assert.ok(mainJava.includes('getDecorView().setBackgroundColor'))
  assert.ok(mainJava.includes('WindowInsetsControllerCompat'))
  assert.ok(mainJava.includes('getBridge().getWebView()'))
  assert.ok(mainJava.includes('setBackgroundColor(bgColor)'))
  assert.ok(mainJava.includes('installSplashExitAnimation()'))
  assert.ok(mainJava.includes('Build.VERSION_CODES.S'))
  assert.ok(mainJava.includes('getSplashScreen().setOnExitAnimationListener'))
  assert.ok(mainJava.includes('SplashScreenView'))
  assert.ok(mainJava.includes('DecelerateInterpolator'))
  assert.ok(mainJava.includes('splashView.getIconView()'))
  assert.ok(mainJava.includes('splashView.remove()'))

  // DshWebViewActivity 同步 WebView 背景、极简品牌呼吸加载遮罩与淡入淡出页面过渡
  assert.ok(webViewJava.includes('webView.setBackgroundColor(colorBg())'))
  assert.ok(webViewJava.includes('loadingOverlay'))
  assert.ok(webViewJava.includes('buildLoadingOverlay'))
  assert.ok(webViewJava.includes('loadingBrandBadge'))
  assert.ok(webViewJava.includes('loadingBrandText.setText("DX")'))
  assert.ok(webViewJava.includes('dp(56), dp(56)'))
  assert.ok(webViewJava.includes('dp(24), dp(24)'))
  assert.ok(webViewJava.includes('ObjectAnimator.ofPropertyValuesHolder'))
  assert.ok(webViewJava.includes('ValueAnimator.INFINITE'))
  assert.ok(webViewJava.includes('ValueAnimator.REVERSE'))
  assert.ok(webViewJava.includes('1100L'))
  assert.ok(webViewJava.includes('startLoadingBrandAnimation()'))
  assert.ok(webViewJava.includes('stopLoadingBrandAnimation('))
  assert.ok(webViewJava.includes('hideLoadingOverlay'))
  assert.ok(webViewJava.includes('scaleX(0.985f)'))
  assert.ok(webViewJava.includes('180L'))
  assert.ok(webViewJava.includes('overrideActivityTransition'))
  assert.ok(webViewJava.includes('OVERRIDE_TRANSITION_OPEN'))
  assert.ok(webViewJava.includes('OVERRIDE_TRANSITION_CLOSE'))
  assert.ok(webViewJava.includes('overridePendingTransition'))
  assert.ok(webViewJava.includes('android.R.anim.fade_in'))
  assert.ok(webViewJava.includes('android.R.anim.fade_out'))
  assert.ok(webViewJava.includes('onPageCommitVisible'))
  assert.ok(webViewJava.includes('onPageFinished'))
  assert.ok(webViewJava.includes('newProgress >= 75'))
  assert.ok(webViewJava.includes('正在连接实例...'))
  assert.ok(webViewJava.includes('首次加载取决于网络延迟'))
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

  // 验证 openDshInstance 透传 hostId / hostName 与主题色 extras（并忽略空白主题参数）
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
  assert.equal('themePreset' in openedPayloads[0], false)
  assert.equal('bgColor' in openedPayloads[0], false)
  assert.equal('barBgColor' in openedPayloads[0], false)
  assert.equal('accentColor' in openedPayloads[0], false)

  await sandbox.window.DSHXNative.openDshInstance({
    origin: 'http://192.168.1.10:3456',
    instanceKey: '0.2.1@web',
    token: 'tok-1',
    hostId: 'host-b',
    hostName: 'Workstation',
    instanceTitle: 'Web',
    darkTheme: true,
    themePreset: ' sakura ',
    bgColor: ' #1a1218 ',
    barBgColor: ' #221720 ',
    accentColor: ' #f07fa1 ',
  })
  assert.equal(openedPayloads.length, 2)
  assert.equal(openedPayloads[1].darkTheme, true)
  assert.equal(openedPayloads[1].themePreset, 'sakura')
  assert.equal(openedPayloads[1].bgColor, '#1a1218')
  assert.equal(openedPayloads[1].barBgColor, '#221720')
  assert.equal(openedPayloads[1].accentColor, '#f07fa1')

  await sandbox.window.DSHXNative.openDshInstance({
    origin: 'http://192.168.1.10:3456',
    instanceKey: '0.2.1@web',
    token: 'tok-1',
    themePreset: '   ',
    bgColor: null,
    barBgColor: '',
    accentColor: 123,
  })
  assert.equal(openedPayloads.length, 3)
  assert.equal('themePreset' in openedPayloads[2], false)
  assert.equal('bgColor' in openedPayloads[2], false)
  assert.equal('barBgColor' in openedPayloads[2], false)
  assert.equal('accentColor' in openedPayloads[2], false)

  // 验证 online 事件触发原生退避重置
  assert.equal(typeof winListeners.get('online'), 'function')
  winListeners.get('online')()
  await new Promise((r) => setImmediate(r))
  assert.equal(onlineNotified, 1, '浏览器 online 事件应触发原生 notifyNetworkOnline 复位退避')
})

test('native-bridge.js 运行时：saveAppState / loadAppState 透传字段过滤、归一化与旧壳安全降级', async () => {
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const savedPayloads = []
  let mockLoadResponse = {
    hostsJson: '[{"hostId":"h1"}]',
    activeHostId: 'h1',
    deviceKey: 'dev-1',
    snapshotJson: '{"hosts":{}}',
    appearanceJson: '{"theme":"dark","themePreset":"forest","fontPreset":"editorial","fontScale":"comfortable"}',
    fallbackHost: {
      hostId: 'h1',
      hostName: 'Office PC',
      origins: ['http://192.168.1.8:3456', '', 'https://pc.example'],
    },
    storedTokenHostIds: ['h1', ' ', 'h2'],
  }

  function createBridgeSandbox(pluginOverrides) {
    const sandbox = {
      window: {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'android',
          Plugins: {
            DshxNative: {
              async consumeLaunchTarget() {
                return { hasTarget: false }
              },
              addListener() {
                return { remove() {} }
              },
              ...pluginOverrides,
            },
          },
        },
        addEventListener() {},
        open() {},
      },
      localStorage: { setItem() {}, getItem: () => null },
      document: { getElementById: () => null },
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
    return sandbox.window.DSHXNative
  }

  const native = createBridgeSandbox({
    async saveAppState(payload) {
      savedPayloads.push(payload)
      return { ok: true }
    },
    async loadAppState() {
      return mockLoadResponse
    },
  })

  const plain = (value) => JSON.parse(JSON.stringify(value))

  // 仅转发白名单且实际传入的字段（含 appearanceJson），忽略 token 等未知键与 undefined；null 转为清空字符串
  const appearanceSample = JSON.stringify({
    theme: 'dark',
    themePreset: 'forest',
    fontPreset: 'editorial',
    fontScale: 'comfortable',
  })
  const saveRes1 = await native.saveAppState({
    hostsJson: '[{"hostId":"h1"}]',
    activeHostId: undefined,
    snapshotJson: null,
    appearanceJson: appearanceSample,
    token: 'should-never-forward',
  })
  assert.deepEqual(plain(saveRes1), { ok: true })
  assert.equal(savedPayloads.length, 1)
  assert.deepEqual(plain(savedPayloads[0]), {
    hostsJson: '[{"hostId":"h1"}]',
    snapshotJson: '',
    appearanceJson: appearanceSample,
  })
  assert.equal('activeHostId' in savedPayloads[0], false)
  assert.equal('deviceKey' in savedPayloads[0], false)
  assert.equal('token' in savedPayloads[0], false)

  // appearanceJson 传入 null 时转为清空字符串
  const saveResClearAppearance = await native.saveAppState({ appearanceJson: null })
  assert.deepEqual(plain(saveResClearAppearance), { ok: true })
  assert.deepEqual(plain(savedPayloads[1]), { appearanceJson: '' })

  // 空 patch 不应发无意义 IPC
  const saveResEmpty = await native.saveAppState({})
  assert.deepEqual(plain(saveResEmpty), { ok: true })
  assert.equal(savedPayloads.length, 2)

  // loadAppState 正确返回 appearanceJson 并清洗 fallbackHost / storedTokenHostIds
  const loaded = await native.loadAppState()
  assert.deepEqual(plain(loaded), {
    hostsJson: '[{"hostId":"h1"}]',
    activeHostId: 'h1',
    deviceKey: 'dev-1',
    snapshotJson: '{"hosts":{}}',
    appearanceJson: appearanceSample,
    fallbackHost: {
      hostId: 'h1',
      hostName: 'Office PC',
      origins: ['http://192.168.1.8:3456', 'https://pc.example'],
    },
    storedTokenHostIds: ['h1', 'h2'],
  })

  // fallbackHost 无有效 origins 时归一化为 null
  mockLoadResponse = {
    hostsJson: '',
    activeHostId: '',
    deviceKey: '',
    snapshotJson: '',
    appearanceJson: '',
    fallbackHost: { hostId: 'h1', hostName: 'Empty', origins: [] },
    storedTokenHostIds: [],
  }
  const loadedNoOrigins = await native.loadAppState()
  assert.equal(loadedNoOrigins.fallbackHost, null)
  assert.equal(loadedNoOrigins.appearanceJson, '')

  // 旧版原生壳缺少 saveAppState / loadAppState 时必须安全降级
  const legacyNative = createBridgeSandbox({})
  assert.deepEqual(plain(await legacyNative.saveAppState({ activeHostId: 'h1' })), { ok: false })
  assert.deepEqual(plain(await legacyNative.loadAppState()), {
    hostsJson: '',
    activeHostId: '',
    deviceKey: '',
    snapshotJson: '',
    appearanceJson: '',
    fallbackHost: null,
    storedTokenHostIds: [],
  })

  // 原生调用抛错时也应安全降级而不中断启动流程
  const failingNative = createBridgeSandbox({
    async saveAppState() {
      throw new Error('disk full')
    },
    async loadAppState() {
      throw new Error('keystore busy')
    },
  })
  assert.deepEqual(plain(await failingNative.saveAppState({ activeHostId: 'h1' })), { ok: false })
  assert.deepEqual(plain(await failingNative.loadAppState()), {
    hostsJson: '',
    activeHostId: '',
    deviceKey: '',
    snapshotJson: '',
    appearanceJson: '',
    fallbackHost: null,
    storedTokenHostIds: [],
  })
})

test('native-bridge.js 运行时：onNetworkChange、prewarmSession、局域网快速 connectTimeout 与悬浮窗接口移除', async () => {
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const httpCalls = []
  const prewarmCalls = []
  const networkListeners = new Map()
  let removedListeners = 0

  function createRuntimeSandbox({ pluginOverrides = {}, httpImpl } = {}) {
    const sandbox = {
      window: {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'android',
          Plugins: {
            CapacitorHttp: {
              async request(opts) {
                httpCalls.push(opts)
                if (typeof httpImpl === 'function') return httpImpl(opts)
                return { status: 200, data: JSON.stringify({ ok: true }), headers: {} }
              },
            },
            DshxNative: {
              async consumeLaunchTarget() {
                return { hasTarget: false }
              },
              addListener(name, fn) {
                networkListeners.set(name, fn)
                return {
                  remove() {
                    removedListeners += 1
                    if (networkListeners.get(name) === fn) {
                      networkListeners.delete(name)
                    }
                  },
                }
              },
              async prewarmSession(payload) {
                prewarmCalls.push(payload)
                return { ok: true, cached: prewarmCalls.length > 1 }
              },
              ...pluginOverrides,
            },
          },
        },
        addEventListener() {},
        open() {},
      },
      localStorage: { setItem() {}, getItem: () => null },
      document: { getElementById: () => null },
      Event: class MockEvent {
        constructor(type) {
          this.type = type
        }
      },
      URL,
      performance: { now: () => 100 },
      setTimeout,
      clearTimeout,
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(bridgeSrc, sandbox)
    return sandbox.window.DSHXNative
  }

  const plain = (value) => JSON.parse(JSON.stringify(value))
  const native = createRuntimeSandbox()

  // 1. 悬浮窗接口已彻底移除
  assert.equal('getFloatingWindowState' in native, false)
  assert.equal('requestOverlayPermission' in native, false)
  assert.equal('setFloatingWindowEnabled' in native, false)

  // 2. onNetworkChange 订阅 networkChanged 并在退订时释放句柄
  const receivedNetEvents = []
  const unsubscribe = native.onNetworkChange((ev) => receivedNetEvents.push(ev))
  assert.equal(typeof networkListeners.get('networkChanged'), 'function')
  networkListeners.get('networkChanged')({ online: true, transport: 'wifi' })
  networkListeners.get('networkChanged')({ online: false, transport: 'none' })
  assert.deepEqual(plain(receivedNetEvents), [
    { online: true, transport: 'wifi' },
    { online: false, transport: 'none' },
  ])
  unsubscribe()
  await new Promise((r) => setImmediate(r))
  assert.equal(removedListeners, 1)

  // 3. prewarmSession 正常转发、空参数短路与旧壳降级
  const pw1 = await native.prewarmSession({ origin: 'http://192.168.1.20:3456', token: 'tok-abc' })
  const pw2 = await native.prewarmSession({ origin: 'http://192.168.1.20:3456', token: 'tok-abc' })
  assert.deepEqual(plain(pw1), { ok: true, cached: false })
  assert.deepEqual(plain(pw2), { ok: true, cached: true })
  assert.equal(prewarmCalls.length, 2)
  assert.deepEqual(plain(prewarmCalls[0]), { origin: 'http://192.168.1.20:3456', token: 'tok-abc' })

  const pwMissing = await native.prewarmSession({ origin: 'http://192.168.1.20:3456', token: '' })
  assert.deepEqual(plain(pwMissing), { ok: false, cached: false })
  assert.equal(prewarmCalls.length, 2)

  const legacyNative = createRuntimeSandbox({ pluginOverrides: { prewarmSession: undefined } })
  assert.deepEqual(plain(await legacyNative.prewarmSession({ origin: 'https://x.example', token: 't' })), {
    ok: false,
    cached: false,
  })

  // 4. 局域网快速 connectTimeout、远端 4000ms 默认 connectTimeout、显式覆盖与 probeHealth 自适应默认超时
  httpCalls.length = 0
  await native.request('http://192.168.1.10:3456', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('http://10.0.0.5:3456', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('http://172.16.8.2:3456', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('http://172.32.8.2:3456', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('http://workstation.local:3456', '/_dshx/api/state', { timeoutMs: 1200 })
  await native.request('http://desktop.lan:3456', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('https://demo.trycloudflare.com', '/_dshx/api/state', { timeoutMs: 8000 })
  await native.request('https://demo.trycloudflare.com', '/_dshx/api/state', {
    timeoutMs: 8000,
    connectTimeoutMs: 2200,
    readTimeoutMs: 12000,
  })
  assert.equal(httpCalls[0].connectTimeout, 1800)
  assert.equal(httpCalls[0].readTimeout, 8000)
  assert.equal(httpCalls[1].connectTimeout, 1800)
  assert.equal(httpCalls[2].connectTimeout, 1800)
  assert.equal(httpCalls[3].connectTimeout, 4000, '172.32.x.x 不属于私有局域网段，应使用远端默认 connectTimeout')
  assert.equal(httpCalls[4].connectTimeout, 1200, 'connectTimeout 不应超过 timeoutMs')
  assert.equal(httpCalls[4].readTimeout, 1200)
  assert.equal(httpCalls[5].connectTimeout, 1800)
  assert.equal(httpCalls[6].connectTimeout, 4000)
  assert.equal(httpCalls[6].readTimeout, 8000)
  assert.equal(httpCalls[7].connectTimeout, 2200)
  assert.equal(httpCalls[7].readTimeout, 12000)

  httpCalls.length = 0
  const lanProbe = await native.probeHealth('http://192.168.1.10:3456')
  const remoteProbe = await native.probeHealth('https://demo.trycloudflare.com')
  const customProbe = await native.probeHealth('http://192.168.1.10:3456', 900)
  assert.equal(lanProbe.ok, true)
  assert.equal(remoteProbe.ok, true)
  assert.equal(customProbe.ok, true)
  assert.equal(httpCalls[0].connectTimeout, 1200, '局域网 probeHealth 默认超时应为 1200ms')
  assert.equal(httpCalls[0].readTimeout, 1200)
  assert.equal(httpCalls[1].connectTimeout, 2500, '远端 probeHealth 默认超时应为 2500ms')
  assert.equal(httpCalls[1].readTimeout, 2500)
  assert.equal(httpCalls[2].connectTimeout, 900)
  assert.equal(httpCalls[2].readTimeout, 900)
})

test('Android 6 套主题配色对齐桌面端 theme.css、控制台条主题透传与外观状态原生持久化完整', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const mainJava = readFileSync(join(javaDir, 'MainActivity.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const themeCss = readFileSync(join(REPO_ROOT, 'src', 'public', 'theme.css'), 'utf8')

  // 1. DshWebViewActivity 声明 4 个主题 Intent extras 与严格 #RRGGBB 安全解析器
  assert.ok(webViewJava.includes('public static final String EXTRA_THEME_PRESET = "themePreset"'))
  assert.ok(webViewJava.includes('public static final String EXTRA_BG_COLOR = "bgColor"'))
  assert.ok(webViewJava.includes('public static final String EXTRA_BAR_COLOR = "barBgColor"'))
  assert.ok(webViewJava.includes('public static final String EXTRA_ACCENT_COLOR = "accentColor"'))
  assert.ok(webViewJava.includes('parseHexColorOrDefault('))
  assert.ok(webViewJava.includes('clean.length() != 7 || clean.charAt(0) != \'#\''))

  // 2. 6 套主题预设在浅色与深色模式下的关键令牌均精确对齐 src/public/theme.css
  const presets = ['ocean', 'graphite', 'sakura', 'forest', 'amber', 'violet']
  for (const preset of presets) {
    assert.ok(webViewJava.includes(`case "${preset}":`), `DshWebViewActivity 必须映射主题预设 ${preset}`)

    const lightBlockRe = new RegExp(
      `html\\[data-theme="light"\\]\\[data-theme-preset="${preset}"\\]\\s*\\{([\\s\\S]*?)\\}`,
    )
    const darkBlockRe = new RegExp(
      `html\\[data-theme="dark"\\]\\[data-theme-preset="${preset}"\\]\\s*\\{([\\s\\S]*?)\\}`,
    )
    const lightBlock = themeCss.match(lightBlockRe)?.[1] || ''
    const darkBlock = themeCss.match(darkBlockRe)?.[1] || ''
    assert.ok(lightBlock, `theme.css 应包含浅色预设 ${preset}`)
    assert.ok(darkBlock, `theme.css 应包含深色预设 ${preset}`)

    for (const [modeLabel, block] of [
      ['light', lightBlock],
      ['dark', darkBlock],
    ]) {
      for (const token of ['--bg', '--card', '--text', '--muted', '--line', '--accent', '--accent-fg']) {
        const hex = block.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})\\b`))?.[1]
        assert.ok(hex, `theme.css ${preset} (${modeLabel}) 应定义 ${token}`)
        assert.ok(
          webViewJava.toUpperCase().includes(`"${hex.toUpperCase()}"`),
          `DshWebViewActivity 应包含 ${preset} (${modeLabel}) ${token} = ${hex.toUpperCase()}`,
        )
      }
    }
  }

  // onNewIntent 调用 applyIntentExtras + applySystemBarColors 实时更新控制台条、系统栏与遮罩层
  assert.ok(webViewJava.includes('applyIntentExtras(intent);'))
  assert.ok(webViewJava.includes('applySystemBarColors();'))
  assert.ok(webViewJava.includes('loadingOverlay.setBackgroundColor(bgColor)'))
  assert.ok(webViewJava.includes('consoleBarRow.setBackgroundColor(barColor)'))

  // 3. MainActivity 从 dshx_mobile_state 读取 appearanceJson 实现第 0 毫秒预设匹配冷启动配色
  assert.ok(mainJava.includes('"dshx_mobile_state"'), 'MainActivity 必须读取 dshx_mobile_state')
  assert.ok(mainJava.includes('"appearanceJson"'), 'MainActivity 必须读取 appearanceJson')
  assert.ok(mainJava.includes('new JSONObject(rawAppearance)'), 'MainActivity 需在 try/catch 中解析 appearanceJson')
  assert.ok(mainJava.includes('optString("theme"'), 'MainActivity 必须解析 theme 偏好')
  assert.ok(mainJava.includes('optString("themePreset"'), 'MainActivity 必须解析 themePreset 偏好')
  assert.ok(
    mainJava.includes('DshWebViewActivity.resolveThemeBgColor('),
    'MainActivity 应通过统一色板解析预设启动底色',
  )

  // 4. DshxNativePlugin 持久化 appearanceJson（上限 2048 字符）并在 openDshInstance 透传主题 extras
  assert.ok(pluginJava.includes('MAX_APPEARANCE_JSON_CHARS = 2048'))
  assert.ok(pluginJava.includes('applyStateField(editor, data, call, "appearanceJson", MAX_APPEARANCE_JSON_CHARS, true)'))
  assert.ok(pluginJava.includes('statePrefs.getString("appearanceJson", "")'))
  assert.ok(pluginJava.includes('ret.put("appearanceJson", appearanceJson)'))
  assert.ok(pluginJava.includes('call.getString("themePreset", "")'))
  assert.ok(pluginJava.includes('call.getString("bgColor", "")'))
  assert.ok(pluginJava.includes('call.getString("barBgColor", "")'))
  assert.ok(pluginJava.includes('call.getString("accentColor", "")'))
  assert.ok(pluginJava.includes('DshWebViewActivity.EXTRA_THEME_PRESET'))
  assert.ok(pluginJava.includes('DshWebViewActivity.EXTRA_BG_COLOR'))
  assert.ok(pluginJava.includes('DshWebViewActivity.EXTRA_BAR_COLOR'))
  assert.ok(pluginJava.includes('DshWebViewActivity.EXTRA_ACCENT_COLOR'))
})

test('Wave 11 Android 原生优化：Keep-Alive 连接池复用、wait=25 长轮询、Warm WebView 池、控制台条快捷切实例与图标瘦身', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const noticeJava = readFileSync(join(javaDir, 'NoticeSyncService.java'), 'utf8')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const prepareJs = readFileSync(join(MOBILE_DIR, 'scripts', 'prepare-android.mjs'), 'utf8')

  // 1. NoticeSyncService: 长轮询 wait=25 + 自适应超时 + 旧服防空转守卫 + Keep-Alive 不在 finally 中 disconnect
  assert.ok(noticeJava.includes('wait=25'), 'NoticeSyncService 稳态轮询必须携带 wait=25')
  assert.ok(noticeJava.includes('LONG_POLL_WAIT_SECONDS = 25'))
  assert.ok(noticeJava.includes('LONG_POLL_READ_TIMEOUT_MS = 32_000'))
  assert.ok(noticeJava.includes('SHORT_POLL_READ_TIMEOUT_MS = 5_000'))
  assert.ok(noticeJava.includes('LAN_CONNECT_TIMEOUT_MS = 2_500'))
  assert.ok(noticeJava.includes('REMOTE_CONNECT_TIMEOUT_MS = 4_000'))
  assert.ok(noticeJava.includes('isPrivateLanOrigin('), 'NoticeSyncService 必须区分局域网与远端连接超时')
  assert.ok(noticeJava.includes('LONG_POLL_HONORED_THRESHOLD_MS = 5_000L'))
  assert.ok(noticeJava.includes('FAST_REPOLL_DELAY_SECONDS = 1L'))
  assert.ok(noticeJava.includes('shouldFastRepoll('), 'NoticeSyncService 必须具备旧版服务端防空转守卫')
  assert.ok(noticeJava.includes('SystemClock.elapsedRealtime()'), '长轮询耗时必须使用单调时钟测量')
  assert.ok(noticeJava.includes('drainResponseQuietly('), '非 200 响应必须排空并关闭流以复用 Keep-Alive')
  const noticeFetchBlock = noticeJava.slice(noticeJava.indexOf('private JSONObject fetchJson('))
  assert.equal(
    /finally\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(noticeFetchBlock),
    false,
    'NoticeSyncService.fetchJson 不得在 finally 中无条件调用 conn.disconnect()',
  )
  assert.ok(
    /catch\s*\([^)]*\)\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(noticeFetchBlock),
    'NoticeSyncService.fetchJson 仅应在 catch 异常路径中调用 conn.disconnect()',
  )

  // 2. DshWebViewActivity: Keep-Alive 复用（performSessionBootstrap & fetchJsonKeepAlive 无 finally disconnect）
  assert.ok(webViewJava.includes('drainResponseQuietly('))
  const bootstrapBlock = webViewJava.slice(
    webViewJava.indexOf('private static void performSessionBootstrap('),
    webViewJava.indexOf('private static String buildOpenUrl('),
  )
  assert.equal(
    /finally\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(bootstrapBlock),
    false,
    'performSessionBootstrap 不得在 finally 中无条件调用 conn.disconnect()',
  )
  assert.ok(
    /catch\s*\([^)]*\)\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(bootstrapBlock),
    'performSessionBootstrap 仅应在 catch 异常路径中调用 conn.disconnect()',
  )

  // 3. Warm WebView 单槽预热池：MutableContextWrapper 零 Activity 泄漏 + DshxNativePlugin 600ms 错峰触发
  assert.ok(webViewJava.includes('private static WebView WARM_WEBVIEW;'))
  assert.ok(webViewJava.includes('static void prewarmWebView('))
  assert.ok(webViewJava.includes('new MutableContextWrapper(appContext)'))
  assert.ok(webViewJava.includes('private WebView acquireWebView()'))
  assert.ok(webViewJava.includes('((MutableContextWrapper) ctx).setBaseContext(this)'))
  assert.ok(
    webViewJava.includes('((MutableContextWrapper) wvCtx).setBaseContext(getApplicationContext())'),
    'onDestroy 必须将 MutableContextWrapper 重置回 ApplicationContext 防止 Activity 泄漏',
  )
  assert.ok(webViewJava.includes('webView = acquireWebView();'))
  assert.ok(pluginJava.includes('WEBVIEW_PREWARM_DELAY_MS = 600L'))
  assert.ok(pluginJava.includes('new Handler(Looper.getMainLooper())'))
  assert.ok(pluginJava.includes('mainHandler.postDelayed('))
  assert.ok(pluginJava.includes('DshWebViewActivity.prewarmWebView(appCtx)'))
  assert.ok(pluginJava.includes('cancelWebViewPrewarm()'), 'handleOnDestroy 必须取消未执行的预热回调')

  // 4. 42dp 控制台条内置快捷实例切换器
  assert.ok(webViewJava.includes('headerTitleWrap.setOnClickListener(v -> openInstanceSwitcher())'))
  assert.ok(webViewJava.includes('ICON_CHEVRON_DOWN'))
  assert.ok(webViewJava.includes('private void openInstanceSwitcher()'))
  assert.ok(webViewJava.includes('/_dshx/api/instances'))
  assert.ok(webViewJava.includes('new AlertDialog.Builder(this)'))
  assert.ok(webViewJava.includes('badge.setText("当前")'))
  assert.ok(webViewJava.includes('.setNeutralButton("返回控制台"'))
  assert.ok(webViewJava.includes('private void switchToInstanceInPlace(String nextKey, String nextTitle)'))
  assert.ok(webViewJava.includes('dismissInstanceSwitcherDialog()'), 'onDestroy 必须关闭实例切换弹窗防止 WindowLeaked')

  // 5. prepare-android.mjs 不再复制 5 档无用 ic_launcher_foreground.png，并自动清理残留文件
  assert.equal(
    prepareJs.includes("copyFileSync(APP_ICON_SRC, join(mipDir, 'ic_launcher_foreground.png'))"),
    false,
    'prepare-android.mjs 不应再复制无用的 ic_launcher_foreground.png',
  )
  assert.equal(
    prepareJs.includes("copyFileSync(iconSrc, join(mipDir, 'ic_launcher_foreground.png'))"),
    false,
    'applyAppLauncherIcons 不应复制无用的 ic_launcher_foreground.png',
  )

  const tempRes = mkdtempSync(join(tmpdir(), 'dshx-android-icons-'))
  try {
    const densities = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']
    for (const d of densities) {
      const mip = join(tempRes, `mipmap-${d}`)
      mkdirSync(mip, { recursive: true })
      writeFileSync(join(mip, 'ic_launcher_foreground.png'), 'stale-foreground')
    }
    mkdirSync(join(tempRes, 'mipmap-anydpi-v26'), { recursive: true })
    writeFileSync(join(tempRes, 'mipmap-anydpi-v26', 'ic_launcher.xml'), '<adaptive-icon/>')
    writeFileSync(join(tempRes, 'mipmap-anydpi-v26', 'ic_launcher_round.xml'), '<adaptive-icon/>')
    mkdirSync(join(tempRes, 'drawable-v24'), { recursive: true })
    writeFileSync(join(tempRes, 'drawable-v24', 'ic_launcher_foreground.xml'), '<vector/>')

    applyAppLauncherIcons(tempRes)

    for (const d of densities) {
      const mip = join(tempRes, `mipmap-${d}`)
      assert.equal(existsSync(join(mip, 'ic_launcher.png')), true, `应保留 mipmap-${d}/ic_launcher.png`)
      assert.equal(existsSync(join(mip, 'ic_launcher_round.png')), true, `应保留 mipmap-${d}/ic_launcher_round.png`)
      assert.equal(
        existsSync(join(mip, 'ic_launcher_foreground.png')),
        false,
        `应删除无用的 mipmap-${d}/ic_launcher_foreground.png`,
      )
    }
    assert.equal(existsSync(join(tempRes, 'mipmap-anydpi-v26', 'ic_launcher.xml')), false)
    assert.equal(existsSync(join(tempRes, 'mipmap-anydpi-v26', 'ic_launcher_round.xml')), false)
    assert.equal(existsSync(join(tempRes, 'drawable-v24', 'ic_launcher_foreground.xml')), false)
  } finally {
    rmSync(tempRes, { recursive: true, force: true })
  }
})

test('Wave 12 Android 原生能力：Keep-Alive httpRequest、前台 SSE、UDP 局域网发现、WebView 热保留与 IME/下载支持', () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const mainJava = readFileSync(join(javaDir, 'MainActivity.java'), 'utf8')

  // 1. DshxNativePlugin: 4 线程 Keep-Alive httpRequest（禁止手动 Accept-Encoding、正常路径不 disconnect）
  assert.ok(pluginJava.includes('Executors.newFixedThreadPool(4)'), 'httpExecutor 应为有界 4 线程池')
  assert.ok(pluginJava.includes('httpExecutor.shutdownNow()'), 'handleOnDestroy 必须关闭 httpExecutor')
  assert.ok(pluginJava.includes('public void httpRequest(PluginCall call)'))
  assert.ok(pluginJava.includes('MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024'))
  assert.ok(pluginJava.includes('"accept-encoding".equalsIgnoreCase('), 'httpRequest 必须忽略手动 Accept-Encoding 以保留透明 gzip')
  const httpRequestBlock = pluginJava.slice(
    pluginJava.indexOf('public void httpRequest(PluginCall call)'),
    pluginJava.indexOf('public void startEventStream(PluginCall call)'),
  )
  assert.equal(
    /finally\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(httpRequestBlock),
    false,
    'httpRequest 正常分支不得在 finally 中调用 conn.disconnect() 破坏 Keep-Alive 连接池',
  )
  assert.ok(
    /catch\s*\([^)]*\)\s*\{[\s\S]*?conn\.disconnect\s*\(\)/.test(httpRequestBlock),
    'httpRequest 仅应在 catch 异常路径调用 conn.disconnect()',
  )

  // 2. DshxNativePlugin: 原生前台 SSE（单线程 + 代次号 + 4s/40s 超时 + serverEvent）
  assert.ok(pluginJava.includes('sseExecutor = Executors.newSingleThreadExecutor()'))
  assert.ok(pluginJava.includes('sseExecutor.shutdownNow()'), 'handleOnDestroy 必须关闭 sseExecutor')
  assert.ok(pluginJava.includes('sseGeneration = new AtomicLong(0L)'))
  assert.ok(pluginJava.includes('volatile HttpURLConnection activeSseConn'))
  assert.ok(pluginJava.includes('public void startEventStream(PluginCall call)'))
  assert.ok(pluginJava.includes('public void stopEventStream(PluginCall call)'))
  assert.ok(pluginJava.includes('/_dshx/api/events'))
  assert.ok(pluginJava.includes('text/event-stream'))
  assert.ok(pluginJava.includes('SSE_CONNECT_TIMEOUT_MS = 4_000'))
  assert.ok(pluginJava.includes('SSE_READ_TIMEOUT_MS = 40_000'))
  assert.ok(pluginJava.includes('notifyListeners("serverEvent"'))
  assert.ok(pluginJava.includes("line.charAt(0) == ':'"), 'SSE 解析器必须忽略心跳注释行')

  // 3. DshxNativePlugin: UDP4 局域网自动发现（41982 / DSHX_DISCOVER_V1 / 多网卡广播 / hostId 去重 / finally 关闭）
  assert.ok(pluginJava.includes('public void discoverLanHosts(PluginCall call)'))
  assert.ok(pluginJava.includes('LAN_DISCOVERY_PORT = 41982'))
  assert.ok(pluginJava.includes('LAN_DISCOVERY_MAGIC = "DSHX_DISCOVER_V1"'))
  assert.ok(pluginJava.includes('new DatagramSocket()'))
  assert.ok(pluginJava.includes('socket.setBroadcast(true)'))
  assert.ok(pluginJava.includes('"255.255.255.255"'))
  assert.ok(pluginJava.includes('NetworkInterface.getNetworkInterfaces()'))
  assert.ok(pluginJava.includes('ifaceAddr.getBroadcast()'))
  assert.ok(pluginJava.includes('SystemClock.elapsedRealtime()'))
  assert.ok(pluginJava.includes('socket.close()'))

  // 4. DshxNativePlugin + DshWebViewActivity + MainActivity: clearRetainedWebView / 内存回收 / IME / 下载
  assert.ok(pluginJava.includes('public void clearRetainedWebView(PluginCall call)'))
  assert.ok(pluginJava.includes('DshWebViewActivity.clearRetainedWebView()'))
  assert.ok(webViewJava.includes('public static void clearRetainedWebView()'))
  assert.ok(webViewJava.includes('RETAINED_INSTANCE'))
  assert.ok(webViewJava.includes('onTrimMemory'))
  assert.ok(webViewJava.includes('onLowMemory'))
  assert.ok(mainJava.includes('onTrimMemory'))
  assert.ok(mainJava.includes('DshWebViewActivity.clearRetainedWebView()'))
  assert.ok(webViewJava.includes('ViewCompat.setOnApplyWindowInsetsListener'))
  assert.ok(webViewJava.includes('WindowInsetsCompat.Type.ime()'))
  assert.ok(webViewJava.includes('setDownloadListener'))
  assert.ok(webViewJava.includes('DownloadManager'))

  // 5. patchManifest: .DshWebViewActivity 幂等注入 windowSoftInputMode="adjustResize"
  const rawManifest = [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <application android:label="@string/app_name">',
    '        <provider android:name="androidx.core.content.FileProvider" />',
    '    </application>',
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '</manifest>',
  ].join('\n')
  const patched = patchManifest(rawManifest)
  assert.ok(
    patched.includes('android:windowSoftInputMode="adjustResize"'),
    'patchManifest 必须为 .DshWebViewActivity 声明 adjustResize',
  )
  assert.equal(patchManifest(patched), patched, '含 adjustResize 的 patchManifest 必须幂等')
})

test('Wave 12 native-bridge.js 运行时：Keep-Alive httpRequest 优先与降级、SSE、UDP 发现、返回键与 clearRetainedWebView', async () => {
  const rawBridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const minBridgeSrc = minifyJs(rawBridgeSrc)
  const plain = (value) => JSON.parse(JSON.stringify(value))

  for (const [label, bridgeSrc] of [
    ['source', rawBridgeSrc],
    ['minified', minBridgeSrc],
  ]) {
    const nativeHttpCalls = []
    const capHttpCalls = []
    const sseCalls = []
    const discoverCalls = []
    const nativeListeners = new Map()
    const appListeners = new Map()
    let removedNative = 0
    let removedApp = 0
    let minimized = 0
    let clearedRetained = 0

    function bootSandbox({ nativeOverrides = {}, appOverrides = {}, capHttpImpl } = {}) {
      const sandbox = {
        window: {
          Capacitor: {
            isNativePlatform: () => true,
            getPlatform: () => 'android',
            Plugins: {
              CapacitorHttp: {
                async request(opts) {
                  capHttpCalls.push(opts)
                  if (typeof capHttpImpl === 'function') return capHttpImpl(opts)
                  return { status: 200, data: JSON.stringify({ via: 'capacitor' }), headers: {} }
                },
              },
              DshxNative: {
                async consumeLaunchTarget() {
                  return { hasTarget: false }
                },
                addListener(name, fn) {
                  nativeListeners.set(name, fn)
                  return {
                    remove() {
                      removedNative += 1
                      if (nativeListeners.get(name) === fn) nativeListeners.delete(name)
                    },
                  }
                },
                async httpRequest(opts) {
                  nativeHttpCalls.push(opts)
                  return {
                    status: 200,
                    data: JSON.stringify({ via: 'native-pool' }),
                    headers: { 'retry-after': '3' },
                  }
                },
                async startEventStream(opts) {
                  sseCalls.push(['start', opts])
                  return { ok: true }
                },
                async stopEventStream() {
                  sseCalls.push(['stop'])
                  return { ok: true }
                },
                async discoverLanHosts(opts) {
                  discoverCalls.push(opts)
                  return {
                    hosts: [
                      {
                        hostId: 'h1',
                        hostName: 'Studio PC',
                        lanUrl: 'http://192.168.1.50:3456',
                        port: 3456,
                        version: '0.2.1',
                      },
                      {
                        hostId: 'bad',
                        hostName: 'Bad',
                        lanUrl: 'javascript:alert(1)',
                        port: 0,
                        version: '',
                      },
                    ],
                  }
                },
                async clearRetainedWebView() {
                  clearedRetained += 1
                  return { ok: true }
                },
                ...nativeOverrides,
              },
              App: {
                addListener(name, fn) {
                  appListeners.set(name, fn)
                  return {
                    remove() {
                      removedApp += 1
                      if (appListeners.get(name) === fn) appListeners.delete(name)
                    },
                  }
                },
                async minimizeApp() {
                  minimized += 1
                },
                ...appOverrides,
              },
            },
          },
          addEventListener() {},
          open() {},
        },
        localStorage: { setItem() {}, getItem: () => null },
        document: { getElementById: () => null },
        Event: class MockEvent {
          constructor(type) {
            this.type = type
          }
        },
        URL,
        performance: { now: () => 100 },
        setTimeout,
        clearTimeout,
      }
      sandbox.globalThis = sandbox
      vm.runInNewContext(bridgeSrc, sandbox)
      return sandbox.window.DSHXNative
    }

    // 1. 新壳：request() 与 fetchJson() 均优先走 DshxNative.httpRequest 连接池
    const native = bootSandbox()
    const postRes = await native.request('http://192.168.1.50:3456', '/_dshx/api/state', {
      method: 'POST',
      token: 'tok-pool',
      body: { ping: 1 },
      timeoutMs: 6000,
    })
    assert.equal(nativeHttpCalls.length, 1, `${label}: request 应走 nativePlugin.httpRequest`)
    assert.equal(capHttpCalls.length, 0, `${label}: 新壳不应回退到 CapacitorHttp`)
    assert.equal(nativeHttpCalls[0].headers.Authorization, 'Bearer tok-pool')
    assert.equal(nativeHttpCalls[0].headers['Content-Type'], 'application/json')
    assert.deepEqual(plain(nativeHttpCalls[0].data), { ping: 1 })
    assert.equal(postRes.status, 200)
    assert.deepEqual(plain(postRes.data), { via: 'native-pool' })
    assert.equal(postRes.retryAfterSec, 3)

    const ghRes = await native.fetchJson('https://api.github.com/repos/a/b/releases/latest', 4500)
    assert.equal(nativeHttpCalls.length, 2, `${label}: fetchJson 也应走 nativePlugin.httpRequest`)
    assert.equal(capHttpCalls.length, 0)
    assert.equal(ghRes.status, 200)
    assert.deepEqual(plain(ghRes.data), { via: 'native-pool' })

    // 2. SSE 事件流：start/stop/onServerEvent + 空参数拦截 + 取消订阅
    assert.deepEqual(
      plain(await native.startEventStream({ origin: 'http://192.168.1.50:3456', token: 'tok-sse' })),
      { ok: true },
    )
    assert.deepEqual(plain(await native.startEventStream({ origin: '', token: 'tok-sse' })), { ok: false })
    assert.deepEqual(plain(await native.stopEventStream()), { ok: true })
    assert.deepEqual(plain(sseCalls), [
      ['start', { origin: 'http://192.168.1.50:3456', token: 'tok-sse' }],
      ['stop'],
    ])

    const serverEvents = []
    const unsubSse = native.onServerEvent((ev) => serverEvents.push(ev))
    nativeListeners.get('serverEvent')({ event: 'ready', data: '{"ok":true}', origin: 'http://192.168.1.50:3456' })
    assert.equal(serverEvents.length, 1)
    assert.equal(serverEvents[0].event, 'ready')
    unsubSse()
    await new Promise((r) => setImmediate(r))
    assert.equal(removedNative, 1)

    // 3. UDP LAN 自动发现：超时钳位 [300..2500] 且过滤非 http(s) lanUrl
    const discovered = await native.discoverLanHosts({ hostId: ' h1 ', timeoutMs: 9999 })
    assert.deepEqual(plain(discoverCalls[0]), { hostId: 'h1', timeoutMs: 2500 })
    assert.deepEqual(plain(discovered), {
      hosts: [
        {
          hostId: 'h1',
          hostName: 'Studio PC',
          lanUrl: 'http://192.168.1.50:3456',
          port: 3456,
          version: '0.2.1',
        },
      ],
    })

    // 4. 返回键桥接、minimizeApp 与 clearRetainedWebView
    const backEvents = []
    const unsubBack = native.onBackButton((ev) => backEvents.push(ev))
    appListeners.get('backButton')({ canGoBack: false })
    assert.equal(backEvents.length, 1)
    unsubBack()
    await new Promise((r) => setImmediate(r))
    assert.equal(removedApp, 1)

    assert.deepEqual(plain(await native.minimizeApp()), { ok: true })
    assert.equal(minimized, 1)
    assert.deepEqual(plain(await native.clearRetainedWebView()), { ok: true })
    assert.equal(clearedRetained, 1)

    // 5. 旧壳降级：缺少 httpRequest / SSE / UDP / clearRetainedWebView / App 插件时安全降级
    const legacy = bootSandbox({
      nativeOverrides: {
        httpRequest: undefined,
        startEventStream: undefined,
        stopEventStream: undefined,
        discoverLanHosts: undefined,
        clearRetainedWebView: undefined,
      },
      appOverrides: {
        addListener: undefined,
        minimizeApp: undefined,
      },
    })
    const legacyRes = await legacy.request('https://demo.example', '/_dshx/api/health')
    assert.equal(capHttpCalls.length, 1, `${label}: 旧壳应回退到 CapacitorHttp.request`)
    assert.deepEqual(plain(legacyRes.data), { via: 'capacitor' })
    const legacyGh = await legacy.fetchJson('https://api.github.com/repos/a/b/releases/latest')
    assert.equal(capHttpCalls.length, 2)
    assert.deepEqual(plain(legacyGh.data), { via: 'capacitor' })
    assert.deepEqual(plain(await legacy.startEventStream({ origin: 'https://x.example', token: 't' })), { ok: false })
    assert.deepEqual(plain(await legacy.stopEventStream()), { ok: false })
    assert.deepEqual(plain(await legacy.discoverLanHosts()), { hosts: [] })
    assert.deepEqual(plain(await legacy.clearRetainedWebView()), { ok: false })
    assert.deepEqual(plain(await legacy.minimizeApp()), { ok: false })
    assert.equal(typeof legacy.onBackButton(() => {}), 'function')
  }
})

test('Wave 12 sync-web.mjs 词法压缩器：CSS/JS 边界语法安全、体积缩减且所有 mobile/www/*.js 通过 node --check', () => {
  // 1. minifyCss 保留字符串、url()、calc() 运算符空白、后代伪类空格与空自定义属性
  const cssSample = `
    /* header comment */
    :root {
      --empty: ;
      --gap: 16px;
    }
    .card :focus {
      width: calc(100% - 16px);
      content: "/* keep */ a : b ;";
      background-image: url(data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>);
      color: red;
    }
    .token { border: 1px/*comment*/solid #fff; }
  `
  const cssMin = minifyCss(cssSample)
  assert.equal(cssMin.includes('header comment'), false)
  assert.ok(cssMin.includes('.card :focus{'), '必须保留选择器 : 前的后代组合器空格')
  assert.ok(cssMin.includes('calc(100% - 16px)'), '必须保留 calc() 内 - 两侧空白')
  assert.ok(cssMin.includes('"/* keep */ a : b ;"'), '必须原样保留字符串字面量')
  assert.ok(cssMin.includes('url(data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>)'), '必须原样保留 url()')
  assert.ok(cssMin.includes('1px solid #fff'), '注释隔开的令牌压缩后不得粘连')
  assert.ok(cssMin.includes('--empty: ;'), '空 CSS 自定义属性值必须保留有效空白')
  assert.equal(cssMin.includes('color:red;}'), false, '应去除 } 前冗余分号')
  assert.ok(cssMin.length < cssSample.length)

  // 2. minifyJs 覆盖字符串、嵌套模板字符串、正则与除法区分、ASI、受限换行与相邻操作符防合并
  const jsSample = `
    // top comment
    import { alpha, beta } from './dep.js'
    const urlRe = /^https?:\\/\\/(?:\\[([^\\]]+)\\]|([^/:?#]+))/i // inline comment
    const str = "keep // not comment /* also keep */"
    export function calc(a, b, s) {
      const div1 = (a + b) / 2
      const div2 = [a][0] / b / 3
      const propObj = { return: 8 }
      const div3 = propObj.return / 2
      const unaryPlus = a + +b
      const unaryMinus = a - -b
      const ternaryDot = a ? .5 : 0
      let count = 2
      const gtCheck = count-- > 0
      if (a > 0) /ok/.test(s)
      const nested = \`head \${{
        val: div1 / 2,
        inner: \`sub \${/foo\\/bar/.test(s) ? 'yes' : 'no'}\`,
      }.inner} tail\`
      const asiA = 1
      const asiB = 2
      const brokenReturn = () => {
        return
        (123)
      }
      /* multi-line
         comment */
      return { alpha, beta, urlRe, str, div1, div2, div3, unaryPlus, unaryMinus, ternaryDot, gtCheck, nested, asi: asiA + asiB, und: brokenReturn() }
    }
  `
  const jsMin = minifyJs(jsSample)
  assert.equal(jsMin.includes('top comment'), false)
  assert.equal(jsMin.includes('inline comment'), false)
  assert.ok(jsMin.includes('"keep // not comment /* also keep */"'))
  assert.ok(jsMin.includes('import {alpha,beta} from \'./dep.js\''))
  assert.ok(jsMin.length < jsSample.length)

  // 写入临时 ESM 模块并用真实 node --check + 执行验证语义完全一致
  const tmpJsDir = mkdtempSync(join(tmpdir(), 'dshx-minify-js-'))
  try {
    writeFileSync(join(tmpJsDir, 'package.json'), '{"type":"module"}', 'utf8')
    writeFileSync(join(tmpJsDir, 'dep.js'), 'export const alpha = 10\nexport const beta = 20\n', 'utf8')
    const outJs = join(tmpJsDir, 'sample.js')
    writeFileSync(outJs, jsMin, 'utf8')
    execFileSync(process.execPath, ['--check', outJs], { stdio: 'pipe' })
    const evalScript = `
      import { calc } from ${JSON.stringify(`file:///${outJs.replace(/\\/g, '/')}`)}
      const res = calc(4, 2, 'foo/bar')
      if (res.div1 !== 3) throw new Error('div1 mismatch')
      if (res.div3 !== 4) throw new Error('div3 mismatch')
      if (res.unaryPlus !== 6) throw new Error('unaryPlus mismatch')
      if (res.unaryMinus !== 6) throw new Error('unaryMinus mismatch')
      if (res.ternaryDot !== 0.5) throw new Error('ternaryDot mismatch')
      if (res.gtCheck !== true) throw new Error('gtCheck mismatch')
      if (res.nested !== 'head sub yes tail') throw new Error('nested mismatch: ' + res.nested)
      if (res.asi !== 3) throw new Error('asi mismatch')
      if (res.und !== undefined) throw new Error('return ASI broken')
    `
    execFileSync(process.execPath, ['--input-type=module', '-e', evalScript], { stdio: 'pipe' })
  } finally {
    rmSync(tmpJsDir, { recursive: true, force: true })
  }

  // 3. 校验真实 syncWeb() 产物 *.js 全部通过 node --check、导入完整，且较源文件有显著压缩（不依赖预先存在的 mobile/www）
  const wwwDir = mkdtempSync(join(tmpdir(), 'dshx-mobile-minify-www-'))
  const srcMobileDir = join(REPO_ROOT, 'src', 'public', 'mobile')
  try {
    syncWeb({ outDir: wwwDir })
    assert.doesNotThrow(() => verifyBundledEsmImports(wwwDir))

    const jsFiles = readdirSync(wwwDir).filter((name) => name.endsWith('.js'))
    assert.ok(jsFiles.length >= 5, 'syncWeb 产物应包含全部 5 个同步后的 JS 文件')
    for (const name of jsFiles) {
      execFileSync(process.execPath, ['--check', join(wwwDir, name)], { stdio: 'pipe' })
    }

    let srcTotal = 0
    let wwwTotal = 0
    for (const name of ['style.css', 'app.js', 'i18n.js', 'routes.js', 'pwa-guide.js']) {
      srcTotal += readFileSync(join(srcMobileDir, name), 'utf8').length
      wwwTotal += readFileSync(join(wwwDir, name), 'utf8').length
    }
    assert.ok(wwwTotal < srcTotal * 0.9, `syncWeb 压缩后应至少缩减 10%（实际 ${wwwTotal}/${srcTotal}）`)
  } finally {
    rmSync(wwwDir, { recursive: true, force: true })
  }
})

test('统一原版控制台接入：Android App WebView 直开 /_dshx/app/、壳能力桥接 DSHXAppShell 与安全域校验', async () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const webViewJava = readFileSync(join(javaDir, 'DshWebViewActivity.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const appJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'app.js'), 'utf8')

  // 1. DshWebViewActivity 支持 targetPath=/_dshx/app/ 统一控制台模式、自动隐藏冗余顶栏、安全同源 JS 桥接与物理返回键协同
  assert.ok(webViewJava.includes('EXTRA_TARGET_PATH = "targetPath"'))
  assert.ok(webViewJava.includes('CONSOLE_APP_PATH = "/_dshx/app/"'))
  assert.ok(webViewJava.includes('addJavascriptInterface(new AppShellBridge(), "DSHXAppShell")'))
  assert.ok(webViewJava.includes('if (!isConsoleAppUrl(currentUrl))'))
  assert.ok(webViewJava.includes('window.__dshxHandleAppBack'))
  assert.ok(webViewJava.includes('syncConsoleChrome()'))
  assert.ok(webViewJava.includes('openUnifiedConsolePage()'))

  // 2. DshxNativePlugin 透传 targetPath，native-bridge.js 暴露 openUnifiedConsole
  assert.ok(pluginJava.includes('DshWebViewActivity.EXTRA_TARGET_PATH'))
  assert.ok(bridgeSrc.includes('async openUnifiedConsole('))
  assert.ok(appJs.includes('async function openNativeUnifiedConsole('))

  const calls = []
  const sandbox = {
    window: {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          DshxNative: {
            async openDshInstance(payload) {
              calls.push(payload)
              return { closed: true }
            },
          },
        },
      },
    },
    performance: { now: () => 0 },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(bridgeSrc, sandbox)
  await sandbox.window.DSHXNative.openUnifiedConsole({
    origin: 'https://dsh.example.com',
    token: 'tok-1',
    hostId: 'host-a',
    hostName: 'Home PC',
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].targetPath, '/_dshx/app/')
  assert.equal(calls[0].instanceKey, '__console__')
  assert.equal(calls[0].origin, 'https://dsh.example.com')
})

test('Android 16 实况胶囊通知（Live Updates / 灵动岛）：权限声明、Promoted Ongoing 构建与桥接完整落位', async () => {
  const javaDir = join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile')
  const noticeJava = readFileSync(join(javaDir, 'NoticeSyncService.java'), 'utf8')
  const pluginJava = readFileSync(join(javaDir, 'DshxNativePlugin.java'), 'utf8')
  const prepareJs = readFileSync(join(MOBILE_DIR, 'scripts', 'prepare-android.mjs'), 'utf8')
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')

  assert.ok(prepareJs.includes('android.permission.POST_PROMOTED_NOTIFICATIONS'), 'AndroidManifest 需声明 Android 16 实况通知权限')
  assert.ok(noticeJava.includes('CHANNEL_LIVE_ACTIVITY = "dshx_live_activity"'))
  assert.ok(noticeJava.includes('setRequestPromotedOngoing(true)'))
  assert.ok(noticeJava.includes('setShortCriticalText(shortText)'))
  assert.ok(noticeJava.includes('NotificationCompat.ProgressStyle'))
  assert.ok(noticeJava.includes('canPostPromotedNotifications'))
  assert.ok(noticeJava.includes('updateLiveActivity('))
  assert.ok(noticeJava.includes('clearLiveActivity('))
  assert.ok(pluginJava.includes('openLiveUpdateSettings'))
  assert.ok(pluginJava.includes('MANAGE_APP_PROMOTED_NOTIFICATIONS'))
  assert.ok(pluginJava.includes('liveUpdatesEnabled'))
  assert.ok(bridgeSrc.includes('async openLiveUpdateSettings('))
  assert.ok(bridgeSrc.includes('liveUpdatesEnabled'))
})

test('原生扫码字段契约、多链路配对回退与冷启动通知目标透传回归校验', async () => {
  const appJs = readFileSync(join(REPO_ROOT, 'src', 'public', 'mobile', 'app.js'), 'utf8')
  const pluginJava = readFileSync(
    join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile', 'DshxNativePlugin.java'),
    'utf8',
  )
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')

  // 1. Java 插件 scanQr 返回 { cancelled, text }，前端必须优先读取 res.text 并跳过 cancelled
  assert.ok(pluginJava.includes('ret.put("text", text != null ? text : "")'))
  assert.ok(appJs.includes('if (!res || res.cancelled) return'), '扫码取消时应静默返回')
  assert.ok(appJs.includes('res.text || res.content || res.value'), '扫码结果必须优先读取 DshxNativePlugin 返回的 res.text 字段')

  // 2. 多链路 QR 配对竞速回退与禁止裸调 buildCandidateEndpoints(host) 导致 https://localhost 泄漏
  assert.ok(appJs.includes('resolvePairTargetOrigin('), '多链路二维码配对必须竞速选择可达链路')
  assert.ok(appJs.includes('getHostCandidateEndpoints('), '必须经由 getHostCandidateEndpoints 显式传入活跃 origin')
  assert.equal(/buildCandidateEndpoints\(\s*host\s*\)/.test(appJs), false, '禁止省略 currentOrigin 导致 Capacitor https://localhost 污染候选链路')

  // 3. 通知同步必须先读真实原生状态，防止冷启动覆盖关闭后台通知服务；通知点击读取 target.title
  assert.ok(appJs.includes('native.getNotificationState()'), 'syncNativeNotificationsForHost 需在未指定开关时读取原生真实状态')
  assert.ok(appJs.includes('target.title || target.instanceTitle'), '通知点击目标需读取 DshxNativePlugin 的 title 字段')

  // 4. native-bridge.js 启动预读 consumeLaunchTarget 后必须缓存一次供 app.js 读取（且只消费一次）
  let nativeCalls = 0
  const storage = new Map()
  const sandbox = {
    window: {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          DshxNative: {
            async consumeLaunchTarget() {
              nativeCalls += 1
              if (nativeCalls === 1) {
                return {
                  hasTarget: true,
                  hostId: 'host-z',
                  origin: 'https://z.example',
                  instanceKey: '0.2.1@web',
                  title: 'My Web',
                  fromNotification: true,
                }
              }
              return { hasTarget: false }
            },
            addListener() {
              return { remove() {} }
            },
          },
        },
      },
      addEventListener() {},
      open() {},
    },
    localStorage: {
      setItem(k, v) { storage.set(k, String(v)) },
      getItem(k) { return storage.has(k) ? storage.get(k) : null },
    },
    document: { getElementById: () => null },
    Event: class MockEvent { constructor(type) { this.type = type } },
    performance: { now: () => 0 },
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(bridgeSrc, sandbox)
  const first = await sandbox.window.DSHXNative.consumeLaunchTarget()
  assert.equal(first.hasTarget, true, 'app.js 首次调用 consumeLaunchTarget 必须能拿到冷启动通知目标')
  assert.equal(first.hostId, 'host-z')
  assert.equal(first.instanceKey, '0.2.1@web')
  assert.equal(first.title, 'My Web')
  const second = await sandbox.window.DSHXNative.consumeLaunchTarget()
  assert.equal(second.hasTarget, false, '第二次调用应遵守单次消费语义')
})
