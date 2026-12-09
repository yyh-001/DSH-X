import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  DEFAULT_INDEX_PLACEHOLDERS,
  DESKTOP_WEB_ASSETS,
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

test('transformIndexHtml: 替换桌面端模板占位符并在 <head> 开头幂等注入 /native-bridge.js', () => {
  const input = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN" data-lang="__APP_LANG__" data-theme="__APP_THEME__" data-theme-preset="__APP_THEME_PRESET__" data-font-preset="__APP_FONT_PRESET__" data-font-scale="__APP_FONT_SCALE__" data-mascot-style="__APP_MASCOT_STYLE__" data-panel-transparency="__APP_PANEL_TRANSPARENCY__" data-reduce-motion="__APP_REDUCE_MOTION__" data-hide-background="__APP_HIDE_BACKGROUND__" data-hide-big-fish="__APP_HIDE_BIG_FISH__">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <script>window.__inlineBoot = true</script>',
    '  <link rel="stylesheet" href="/launcher.css" />',
    '</head>',
    '<body><span id="appVer">__APP_VERSION__</span></body>',
    '</html>',
  ].join('\n')

  const once = transformIndexHtml(input, { appVersion: '9.8.7-rc.1' })
  assert.ok(once.includes('<span id="appVer">9.8.7-rc.1</span>'))
  for (const [token, expected] of Object.entries(DEFAULT_INDEX_PLACEHOLDERS)) {
    assert.equal(once.includes(token), false, `占位符 ${token} 必须已替换`)
    assert.ok(once.includes(expected), `应写入默认值 ${expected}`)
  }
  assert.ok(once.includes('data-lang="zh"'))
  assert.ok(once.includes('data-theme="system"'))
  assert.ok(once.includes('data-theme-preset="ocean"'))
  assert.ok(once.includes('data-font-preset="system"'))
  assert.ok(once.includes('data-font-scale="default"'))
  assert.ok(once.includes('data-mascot-style="classic"'))
  assert.ok(once.includes('data-panel-transparency="15"'))
  assert.ok(once.includes('data-reduce-motion="false"'))
  assert.ok(once.includes('data-hide-background="false"'))
  assert.ok(once.includes('data-hide-big-fish="false"'))

  const headIdx = once.indexOf('<head>')
  const bridgeIdx = once.indexOf('<script src="/native-bridge.js"></script>')
  const inlineIdx = once.indexOf('<script>window.__inlineBoot = true</script>')
  assert.ok(bridgeIdx > headIdx && inlineIdx > bridgeIdx, '/native-bridge.js 必须位于 <head> 开头且早于内联脚本')

  // 重复执行必须幂等，不重复注入 script 标签
  const twice = transformIndexHtml(once, { appVersion: '9.8.7-rc.1' })
  assert.equal(twice, once)
})

test('syncWeb: 同步完整桌面端 src/public/ + mascot/*.webp|.svg + /native-bridge.js，并拦截静态与动态缺失 ESM 导入', () => {
  assert.equal(MOBILE_WEB_ASSETS, DESKTOP_WEB_ASSETS)
  assert.equal(DESKTOP_WEB_ASSETS.includes('background-character.png'), false, '不应打包大体积冗余 background-character.png')
  assert.deepEqual(
    extractRelativeEsmSpecifiers([
      "import { a } from './i18n.js'",
      "export { b } from './routes.js'",
      "const mod = await import('./pwa-guide.js')",
      "const lazy = await import(`./extra.js?v=1`)",
    ].join('\n')).sort(),
    ['./extra.js?v=1', './i18n.js', './pwa-guide.js', './routes.js'],
  )

  const rootVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version
  const tempOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-'))
  try {
    syncWeb({ outDir: tempOut })
    for (const file of ['index.html', 'native-bridge.js', ...DESKTOP_WEB_ASSETS]) {
      assert.equal(existsSync(join(tempOut, file)), true, `应生成桌面端静态文件 ${file}`)
    }
    assert.equal(existsSync(join(tempOut, 'background-character.png')), false, '产物中不应包含冗余 background-character.png')
    assert.equal(existsSync(join(tempOut, 'manage.js')), false, '产物中不应残留旧版 manage.js')

    // 校验 mascot 目录仅同步 .webp 与 .svg，跳过大体积 .png
    const mascotDir = join(tempOut, 'mascot')
    assert.equal(existsSync(mascotDir), true, '应生成 mascot 目录')
    const mascotFiles = readdirSync(mascotDir)
    assert.ok(mascotFiles.some((f) => f.endsWith('.webp')), 'mascot 目录应包含 .webp 资源')
    assert.ok(mascotFiles.some((f) => f.endsWith('.svg')), 'mascot 目录应包含 .svg 资源')
    assert.equal(
      mascotFiles.some((f) => f.toLowerCase().endsWith('.png')),
      false,
      'mascot 目录不应打包大体积 .png 资源',
    )
    assert.equal(existsSync(join(mascotDir, 'head-v9.webp')), true)
    assert.equal(existsSync(join(mascotDir, 'style-big-fish.webp')), true)

    const html = readFileSync(join(tempOut, 'index.html'), 'utf8')
    assert.ok(html.includes('<script src="/native-bridge.js"></script>'))
    assert.ok(html.includes(rootVersion), 'index.html 应已替换仓库根 package.json 版本号')
    assert.equal(/__APP_[A-Z0-9_]+__/.test(html), false, 'index.html 不应残留任何 __APP_*__ 占位符')
    assert.doesNotThrow(() => verifyBundledEsmImports(tempOut))
  } finally {
    rmSync(tempOut, { recursive: true, force: true })
  }

  // 构造缺失静态相对 ESM 依赖的源码目录，syncWeb 必须抛出明确错误阻止生成残缺包
  const tempSrc = mkdtempSync(join(tmpdir(), 'dshx-mobile-src-broken-'))
  const tempBrokenOut = mkdtempSync(join(tmpdir(), 'dshx-mobile-www-broken-'))
  try {
    writeFileSync(join(tempSrc, 'index.html'), '<head></head><body>__APP_VERSION__</body>', 'utf8')
    writeFileSync(join(tempSrc, 'remote-shell.js'), "import { foo } from './missing-module.js'\nconsole.log(foo)\n", 'utf8')
    assert.throws(
      () => syncWeb({ srcPublicDir: tempSrc, outDir: tempBrokenOut }),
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
    writeFileSync(join(tempDynSrc, 'index.html'), '<head></head><body>__APP_VERSION__</body>', 'utf8')
    writeFileSync(
      join(tempDynSrc, 'remote-shell.js'),
      "export async function openManage() { return import('./missing-lazy-manage.js') }\n",
      'utf8',
    )
    assert.throws(
      () => syncWeb({ srcPublicDir: tempDynSrc, outDir: tempDynOut }),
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
  assert.ok(bridgeJs.includes('window.__DSHX_REMOTE_DESKTOP__ = true'))
  assert.ok(bridgeJs.includes("window.__DSHX_APP_BASE__ = ''"))
  assert.ok(bridgeJs.includes('window.__DSHX_NATIVE_SHELL__ = true'))
  assert.ok(bridgeJs.includes('setActiveSession('))
  assert.ok(bridgeJs.includes('getActiveSession('))
  assert.ok(bridgeJs.includes('clearActiveSession('))
  assert.ok(pluginJava.includes('call.getString("path")'), 'DshxNativePlugin.startEventStream 必须支持可选 path 参数')
  assert.ok(pluginJava.includes('isValidEventStreamPath(cleanPath)'), 'DshxNativePlugin.startEventStream 必须校验 path 安全性')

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

    // 2. SSE 事件流：start/stop/onServerEvent + 默认/自定义 path + 非法 path 与空参数拦截 + 取消订阅
    assert.deepEqual(
      plain(await native.startEventStream({ origin: 'http://192.168.1.50:3456', token: 'tok-sse' })),
      { ok: true },
    )
    assert.deepEqual(
      plain(
        await native.startEventStream({
          origin: 'http://192.168.1.50:3456',
          token: 'tok-sse',
          path: '/_dshx/app/api/events',
        }),
      ),
      { ok: true },
    )
    assert.deepEqual(plain(await native.startEventStream({ origin: '', token: 'tok-sse' })), { ok: false })
    assert.deepEqual(
      plain(await native.startEventStream({ origin: 'http://192.168.1.50:3456', token: 'tok-sse', path: '/api/events' })),
      { ok: false },
    )
    assert.deepEqual(
      plain(
        await native.startEventStream({
          origin: 'http://192.168.1.50:3456',
          token: 'tok-sse',
          path: '/_dshx/../api/events',
        }),
      ),
      { ok: false },
    )
    assert.deepEqual(
      plain(
        await native.startEventStream({
          origin: 'http://192.168.1.50:3456',
          token: 'tok-sse',
          path: '/_dshx/api/events\nX-Injected: 1',
        }),
      ),
      { ok: false },
    )
    assert.deepEqual(plain(await native.stopEventStream()), { ok: true })
    assert.deepEqual(plain(sseCalls), [
      ['start', { origin: 'http://192.168.1.50:3456', token: 'tok-sse', path: '/_dshx/api/events' }],
      ['start', { origin: 'http://192.168.1.50:3456', token: 'tok-sse', path: '/_dshx/app/api/events' }],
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
      let bracelessObj
      if (a > 0) bracelessObj = { ok: 1 }
      else bracelessObj = { ok: 2 }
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
      return { alpha, beta, urlRe, str, div1, div2, div3, unaryPlus, unaryMinus, ternaryDot, gtCheck, bracelessObj, nested, asi: asiA + asiB, und: brokenReturn() }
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
  const srcPublicDir = join(REPO_ROOT, 'src', 'public')
  try {
    syncWeb({ outDir: wwwDir })
    assert.doesNotThrow(() => verifyBundledEsmImports(wwwDir))

    const jsFiles = readdirSync(wwwDir).filter((name) => name.endsWith('.js'))
    assert.ok(jsFiles.length >= 20, `syncWeb 产物应包含全部桌面端与桥接 JS 文件（实际 ${jsFiles.length}）`)
    for (const name of jsFiles) {
      execFileSync(process.execPath, ['--check', join(wwwDir, name)], { stdio: 'pipe' })
    }

    let srcTotal = 0
    let wwwTotal = 0
    for (const name of ['launcher.css', 'theme.css', 'mascot.js', 'remote-shell.js', 'mcp-skills-page.js']) {
      srcTotal += readFileSync(join(srcPublicDir, name), 'utf8').length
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
  assert.ok(noticeJava.includes('hasPromotableCharacteristics'))
  assert.ok(noticeJava.includes('postTestLiveActivity('))
  assert.ok(noticeJava.includes('updateLiveActivity('))
  assert.ok(noticeJava.includes('clearLiveActivity('))
  assert.ok(pluginJava.includes('openLiveUpdateSettings'))
  assert.ok(pluginJava.includes('APP_NOTIFICATION_PROMOTION_SETTINGS'))
  assert.ok(pluginJava.includes('MANAGE_APP_PROMOTED_NOTIFICATIONS'))
  assert.ok(pluginJava.includes('testLiveUpdate'))
  assert.ok(pluginJava.includes('liveUpdatesEnabled'))
  assert.ok(bridgeSrc.includes('async openLiveUpdateSettings('))
  assert.ok(bridgeSrc.includes('async testLiveUpdate('))
  assert.ok(bridgeSrc.includes('liveUpdatesEnabled'))
})

test('原生扫码字段契约与冷启动通知目标透传回归校验', async () => {
  const pluginJava = readFileSync(
    join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile', 'DshxNativePlugin.java'),
    'utf8',
  )
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')

  // 1. Java 插件 scanQr 返回 { cancelled, text }
  assert.ok(pluginJava.includes('ret.put("text", text != null ? text : "")'))
  assert.ok(pluginJava.includes('ret.put("cancelled", false)'))

  // 2. native-bridge.js 启动预读 consumeLaunchTarget 后必须缓存一次供前端读取（且只消费一次）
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

test('DshxNativePlugin.startEventStream: 支持可选 path 参数与严格前缀/字符校验', () => {
  const pluginJava = readFileSync(
    join(MOBILE_DIR, 'native', 'android', 'java', 'com', 'dshx', 'mobile', 'DshxNativePlugin.java'),
    'utf8',
  )
  const sseBlock = pluginJava.slice(
    pluginJava.indexOf('public void startEventStream(PluginCall call)'),
    pluginJava.indexOf('public void stopEventStream(PluginCall call)'),
  )
  assert.ok(sseBlock.includes('call.getString("path")'), '应读取可选 path 参数')
  assert.ok(sseBlock.includes('"/_dshx/api/events"'), '缺省 path 应回落为 /_dshx/api/events')
  assert.ok(sseBlock.includes('isValidEventStreamPath(cleanPath)'), '必须调用路径校验方法')
  assert.ok(sseBlock.includes('String eventsUrl = cleanOrigin + cleanPath;'), '应将 cleanOrigin 与 cleanPath 拼接')
  assert.ok(sseBlock.includes('!path.startsWith("/_dshx/")'), '必须限制 path 以 /_dshx/ 开头')
  assert.ok(sseBlock.includes('path.contains("..")'), '必须拦截路径穿越 ..')
  assert.ok(sseBlock.includes('containsCrLf(path)'), '必须拦截换行符')
  assert.ok(sseBlock.includes('Character.isWhitespace(ch)'), '必须拦截任意空白字符')
})

test('native-bridge.js 运行时：启动标志注入、setActiveSession 与 window.fetch 透明代理垫片', async () => {
  const rawBridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const minBridgeSrc = minifyJs(rawBridgeSrc)
  const plain = (value) => JSON.parse(JSON.stringify(value))

  // 非原生浏览器环境绝不注入标志、DSHXNative 或改写 fetch/EventSource
  const browserOriginalFetch = () => 'browser-fetch'
  const browserOriginalEs = function BrowserEs() {}
  const browserClasses = new Set()
  const browserSandbox = {
    window: {
      Capacitor: { isNativePlatform: () => false },
      fetch: browserOriginalFetch,
      EventSource: browserOriginalEs,
      location: { origin: 'https://dsh.example.com' },
    },
    document: {
      documentElement: {
        classList: {
          add(...names) {
            names.forEach((n) => browserClasses.add(n))
          },
        },
      },
      getElementById: () => null,
    },
  }
  browserSandbox.globalThis = browserSandbox
  vm.runInNewContext(rawBridgeSrc, browserSandbox)
  assert.equal(browserSandbox.window.DSHXNative, undefined)
  assert.equal(browserSandbox.window.__DSHX_REMOTE_DESKTOP__, undefined)
  assert.equal(browserSandbox.window.__DSHX_NATIVE_SHELL__, undefined)
  assert.equal(browserSandbox.window.fetch, browserOriginalFetch)
  assert.equal(browserSandbox.window.EventSource, browserOriginalEs)
  assert.equal(browserClasses.size, 0)

  for (const [label, bridgeSrc] of [
    ['source', rawBridgeSrc],
    ['minified', minBridgeSrc],
  ]) {
    const nativeHttpCalls = []
    const passthroughCalls = []
    const rootClasses = new Set()
    let nextNativeHttpImpl = async (opts) => ({
      status: 200,
      data: JSON.stringify({ ok: true, url: opts.url }),
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-custom': 'yes' },
    })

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
              async httpRequest(opts) {
                nativeHttpCalls.push(opts)
                return nextNativeHttpImpl(opts)
              },
            },
          },
        },
        location: { origin: 'https://localhost' },
        fetch: async (input, init) => {
          passthroughCalls.push([input, init])
          return new Response('local-static-asset', { status: 200, headers: { 'content-type': 'text/plain' } })
        },
        Response,
        Headers,
        Request,
        addEventListener() {},
        open() {},
      },
      location: { origin: 'https://localhost' },
      document: {
        documentElement: {
          classList: {
            add(...names) {
              names.forEach((n) => rootClasses.add(n))
            },
          },
        },
        getElementById: () => null,
      },
      localStorage: { setItem() {}, getItem: () => null },
      URL,
      URLSearchParams,
      Response,
      Headers,
      Request,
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

    // 1. 启动即注入统一远程+原生标志与 html class
    assert.equal(sandbox.window.__DSHX_REMOTE_DESKTOP__, true, `${label}: 应注入 __DSHX_REMOTE_DESKTOP__`)
    assert.equal(sandbox.window.__DSHX_APP_BASE__, '', `${label}: 应注入 __DSHX_APP_BASE__=''`)
    assert.equal(sandbox.window.__DSHX_NATIVE_SHELL__, true, `${label}: 应注入 __DSHX_NATIVE_SHELL__`)
    assert.equal(rootClasses.has('remote-desktop'), true, `${label}: html 应添加 remote-desktop`)
    assert.equal(rootClasses.has('mobile-app-shell'), true, `${label}: html 应添加 mobile-app-shell`)

    const native = sandbox.window.DSHXNative
    assert.deepEqual(plain(native.getActiveSession()), { hostId: '', origin: '', token: '' })

    // 2. 未配对（无 activeOrigin）时：/api/* 与 /_dshx/api/* 直接返回 401 unpaired JSON，本地静态资源放行原始 fetch
    const unpairedApi = await sandbox.window.fetch('/api/state')
    assert.equal(unpairedApi.status, 401)
    assert.equal(unpairedApi.ok, false)
    assert.deepEqual(await unpairedApi.json(), { ok: false, error: 'unpaired' })

    const unpairedMe = await sandbox.window.fetch('/_dshx/api/me')
    assert.equal(unpairedMe.status, 401)
    assert.deepEqual(await unpairedMe.json(), { ok: false, error: 'unpaired' })
    assert.equal(nativeHttpCalls.length, 0, `${label}: 未配对时不应发起原生 HTTP 请求`)

    for (const staticPath of ['/launcher.css', '/icons.svg', '/mascot/head-v9.webp', '/icon.png', '/i18n-en.js']) {
      const staticRes = await sandbox.window.fetch(staticPath)
      assert.equal(staticRes.status, 200)
      assert.equal(await staticRes.text(), 'local-static-asset')
    }
    assert.equal(passthroughCalls.length, 5, `${label}: 本地静态资源必须全部放行原始 fetch`)
    assert.equal(nativeHttpCalls.length, 0)

    // 3. 设置活跃会话并验证规范化与防御性拷贝
    const session = native.setActiveSession({
      hostId: ' host-1 ',
      origin: 'http://192.168.1.50:3456/',
      token: ' tok-secret ',
    })
    assert.deepEqual(plain(session), {
      hostId: 'host-1',
      origin: 'http://192.168.1.50:3456',
      token: 'tok-secret',
    })
    session.token = 'tampered'
    assert.equal(native.getActiveSession().token, 'tok-secret', `${label}: getActiveSession 应返回副本防止外部篡改`)

    // 4. /api/... 自动映射为 /_dshx/app/api/...，保留查询串、请求体与自定义头
    const stateRes = await sandbox.window.fetch('/api/plugins?profile=default')
    assert.equal(stateRes.status, 200)
    assert.equal(stateRes.headers.get('x-custom'), 'yes')
    assert.deepEqual(await stateRes.json(), {
      ok: true,
      url: 'http://192.168.1.50:3456/_dshx/app/api/plugins?profile=default',
    })
    assert.equal(nativeHttpCalls[0].headers.Authorization, 'Bearer tok-secret')

    const postRes = await sandbox.window.fetch('/api/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-connection': 'remote-a' },
      body: JSON.stringify({ id: 'inst-1' }),
    })
    assert.equal(postRes.status, 200)
    assert.equal(nativeHttpCalls[1].url, 'http://192.168.1.50:3456/_dshx/app/api/start')
    assert.equal(nativeHttpCalls[1].method, 'POST')
    assert.equal(nativeHttpCalls[1].headers['x-dsh-connection'], 'remote-a')
    assert.equal(nativeHttpCalls[1].data, '{"id":"inst-1"}')

    // 5. /_dshx/api/... 直接转发到宿主机对应路径
    const meRes = await sandbox.window.fetch('/_dshx/api/me', { cache: 'no-store' })
    assert.equal(meRes.status, 200)
    assert.equal(nativeHttpCalls[2].url, 'http://192.168.1.50:3456/_dshx/api/me')
    assert.equal(nativeHttpCalls[2].headers.Authorization, 'Bearer tok-secret')

    // 6. 非 JSON 文本响应与 204 空响应体均正确构造标准 Response
    nextNativeHttpImpl = async () => ({
      status: 200,
      data: 'line-1\nline-2\n',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
    const logRes = await sandbox.window.fetch('/api/logs/export')
    assert.equal(logRes.status, 200)
    assert.equal(logRes.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.equal(await logRes.text(), 'line-1\nline-2\n')

    nextNativeHttpImpl = async () => ({ status: 204, data: '', headers: {} })
    const noContentRes = await sandbox.window.fetch('/api/ping', { method: 'POST' })
    assert.equal(noContentRes.status, 204)
    assert.equal(noContentRes.ok, true)
    assert.equal(await noContentRes.text(), '')

    // 7. 有 origin 无 token 时：公开健康接口放行，需鉴权接口直接返回 401
    nextNativeHttpImpl = async () => ({ status: 200, data: JSON.stringify({ ok: true }), headers: {} })
    native.setActiveSession({ hostId: 'host-1', origin: 'http://192.168.1.50:3456', token: '' })
    const pubHealth = await sandbox.window.fetch('/_dshx/api/health')
    assert.equal(pubHealth.status, 200)
    assert.equal('Authorization' in nativeHttpCalls[nativeHttpCalls.length - 1].headers, false)
    const needTokenRes = await sandbox.window.fetch('/_dshx/api/me')
    assert.equal(needTokenRes.status, 401)
    assert.deepEqual(await needTokenRes.json(), { ok: false, error: 'unpaired' })

    // 8. 跨域请求放行原始 fetch，绝不泄露 Bearer Token
    const prevPassthroughCount = passthroughCalls.length
    await sandbox.window.fetch('https://example.com/api/other')
    assert.equal(passthroughCalls.length, prevPassthroughCount + 1)

    // 9. clearActiveSession 清空会话后 /api/* 再次返回 401
    native.clearActiveSession()
    assert.deepEqual(plain(native.getActiveSession()), { hostId: '', origin: '', token: '' })
    const clearedRes = await sandbox.window.fetch('/api/state')
    assert.equal(clearedRes.status, 401)
    assert.deepEqual(await clearedRes.json(), { ok: false, error: 'unpaired' })
  }
})

test('native-bridge.js 运行时：window.EventSource 透明桥接原生 SSE 与未配对静默守卫', async () => {
  const rawBridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const minBridgeSrc = minifyJs(rawBridgeSrc)
  const plain = (value) => JSON.parse(JSON.stringify(value))

  for (const [label, bridgeSrc] of [
    ['source', rawBridgeSrc],
    ['minified', minBridgeSrc],
  ]) {
    const sseCalls = []
    const nativeListeners = new Map()
    const origEsCalls = []
    let removedListeners = 0

    class MockOriginalEventSource {
      constructor(url, opts) {
        origEsCalls.push([url, opts])
        this.url = url
        this.readyState = 0
      }
      close() {
        this.readyState = 2
      }
    }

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
              addListener(name, fn) {
                nativeListeners.set(name, fn)
                return {
                  remove() {
                    removedListeners += 1
                    if (nativeListeners.get(name) === fn) nativeListeners.delete(name)
                  },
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
            },
          },
        },
        location: { origin: 'https://localhost' },
        EventSource: MockOriginalEventSource,
        Event: class MockEvent {
          constructor(type) {
            this.type = type
          }
        },
        MessageEvent: class MockMessageEvent {
          constructor(type, init = {}) {
            this.type = type
            this.data = init.data ?? ''
            this.origin = init.origin ?? ''
          }
        },
        addEventListener() {},
        open() {},
      },
      location: { origin: 'https://localhost' },
      document: { getElementById: () => null },
      localStorage: { setItem() {}, getItem: () => null },
      URL,
      performance: { now: () => 100 },
      setTimeout,
      clearTimeout,
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(bridgeSrc, sandbox)

    const native = sandbox.window.DSHXNative

    // 1. 未配对时创建 EventSource('/api/events')：不启动流、不注册监听、不触发 onerror 报错风暴
    let unpairedErrors = 0
    const unpairedEs = new sandbox.window.EventSource('/api/events')
    unpairedEs.onerror = () => {
      unpairedErrors += 1
    }
    await new Promise((r) => setImmediate(r))
    assert.equal(unpairedEs.readyState, 2, `${label}: 未配对时 readyState 应为 CLOSED`)
    assert.equal(sseCalls.length, 0, `${label}: 未配对时不应调用 startEventStream`)
    assert.equal(unpairedErrors, 0, `${label}: 未配对时不应触发 onerror 报错风暴`)
    unpairedEs.close()
    assert.equal(sseCalls.length, 0)

    // 2. 配对后：EventSource('/api/events') 透传 path=/_dshx/app/api/events，完整派发 open / state / message / error
    native.setActiveSession({ hostId: 'h1', origin: 'http://192.168.1.50:3456', token: 'tok-sse' })
    const es = new sandbox.window.EventSource('/api/events')
    assert.equal(es.readyState, 0, `${label}: 启动后应为 CONNECTING`)
    assert.deepEqual(plain(sseCalls[0]), [
      'start',
      { origin: 'http://192.168.1.50:3456', token: 'tok-sse', path: '/_dshx/app/api/events' },
    ])

    let openCount = 0
    const statePayloads = []
    const messagePayloads = []
    let onmessageCount = 0
    let errorCount = 0

    es.onopen = () => {
      openCount += 1
    }
    const onState = (ev) => {
      statePayloads.push({ type: ev.type, data: ev.data, origin: ev.origin })
    }
    es.addEventListener('state', onState)
    es.onmessage = (ev) => {
      onmessageCount += 1
      messagePayloads.push(ev.data)
    }
    es.addEventListener('message', (ev) => {
      messagePayloads.push(`listener:${ev.data}`)
    })
    es.onerror = () => {
      errorCount += 1
    }

    const emit = nativeListeners.get('serverEvent')
    assert.equal(typeof emit, 'function')

    // open 事件
    emit({ event: 'open', origin: 'http://192.168.1.50:3456' })
    assert.equal(es.readyState, 1, `${label}: 收到 open 后 readyState 应为 OPEN`)
    assert.equal(openCount, 1)

    // 具名 state 事件（不触发 onmessage）
    emit({ event: 'state', data: '{"running":2}', origin: 'http://192.168.1.50:3456' })
    assert.deepEqual(statePayloads, [
      { type: 'state', data: '{"running":2}', origin: 'http://192.168.1.50:3456' },
    ])
    assert.equal(onmessageCount, 0)

    // 跨主机旧 origin 的脏事件必须被忽略
    emit({ event: 'state', data: '{"stale":true}', origin: 'http://10.0.0.99:3456' })
    assert.equal(statePayloads.length, 1)

    // removeEventListener 生效
    es.removeEventListener('state', onState)
    emit({ event: 'state', data: '{"running":3}', origin: 'http://192.168.1.50:3456' })
    assert.equal(statePayloads.length, 1)

    // 默认 message 事件同时触发 onmessage 与 addEventListener('message')
    emit({ event: 'message', data: 'ping', origin: 'http://192.168.1.50:3456' })
    assert.equal(onmessageCount, 1)
    assert.deepEqual(messagePayloads, ['ping', 'listener:ping'])

    // close() 释放监听并停止原生 SSE 流
    es.close()
    assert.equal(es.readyState, 2)
    await new Promise((r) => setImmediate(r))
    assert.equal(removedListeners, 1)
    assert.deepEqual(plain(sseCalls[1]), ['stop'])

    // 3. /_dshx/app/api/events 同样桥接，且 401 错误立即关闭而不制造重试风暴
    const es2 = new sandbox.window.EventSource('/_dshx/app/api/events')
    let es2Errors = 0
    es2.onerror = (ev) => {
      es2Errors += 1
      assert.equal(ev.status, 401)
    }
    nativeListeners.get('serverEvent')({ event: 'error', status: 401, origin: 'http://192.168.1.50:3456' })
    assert.equal(es2Errors, 1)
    assert.equal(es2.readyState, 2, `${label}: 401 错误应关闭 NativeEventSource`)

    // 4. clearActiveSession 自动关闭活跃 NativeEventSource
    const es3 = new sandbox.window.EventSource('/api/events')
    assert.equal(es3.readyState, 0)
    native.clearActiveSession()
    assert.equal(es3.readyState, 2)

    // 5. 非 DSH-X 路径回落原始 EventSource
    const otherEs = new sandbox.window.EventSource('https://other.example/stream')
    assert.equal(origEsCalls.length, 1)
    assert.equal(otherEs.url, 'https://other.example/stream')
  }
})

test('native-bridge.js 运行时：DSHXNative.request 保留原始 text 与 DSHXNative.fetchText 读取纯文本 SHA-256 校验文件', async () => {
  const rawBridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const minBridgeSrc = minifyJs(rawBridgeSrc)
  const plain = (value) => JSON.parse(JSON.stringify(value))
  const shaLine = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  dsh-x-mobile.apk\n'

  for (const [label, bridgeSrc] of [
    ['source', rawBridgeSrc],
    ['minified', minBridgeSrc],
  ]) {
    const nativeHttpCalls = []
    const capHttpCalls = []
    let nextResponse = { status: 200, data: shaLine, headers: { 'content-type': 'text/plain; charset=utf-8' } }

    function bootSandbox({ useNativeHttp = true } = {}) {
      const sandbox = {
        window: {
          Capacitor: {
            isNativePlatform: () => true,
            getPlatform: () => 'android',
            Plugins: {
              CapacitorHttp: {
                async request(opts) {
                  capHttpCalls.push(opts)
                  return nextResponse
                },
              },
              DshxNative: {
                async consumeLaunchTarget() {
                  return { hasTarget: false }
                },
                addListener() {
                  return { remove() {} }
                },
                ...(useNativeHttp
                  ? {
                      async httpRequest(opts) {
                        nativeHttpCalls.push(opts)
                        return nextResponse
                      },
                    }
                  : {}),
              },
            },
          },
          location: { origin: 'https://localhost' },
          addEventListener() {},
          open() {},
        },
        location: { origin: 'https://localhost' },
        document: { getElementById: () => null },
        localStorage: { setItem() {}, getItem: () => null },
        URL,
        performance: { now: () => 100 },
        setTimeout,
        clearTimeout,
      }
      sandbox.globalThis = sandbox
      vm.runInNewContext(bridgeSrc, sandbox)
      return sandbox.window.DSHXNative
    }

    const native = bootSandbox({ useNativeHttp: true })

    // 1. DSHXNative.request 对纯文本响应保留原始 text，同时保持 data: null 兼容
    const reqTextRes = await native.request('https://github.com', '/yyh-001/DSH-X/releases/download/v1.0.0/app.apk.sha256')
    assert.equal(reqTextRes.status, 200, `${label}: request 状态码应为 200`)
    assert.equal(reqTextRes.data, null, `${label}: 非 JSON 文本响应 data 应保持 null`)
    assert.equal(reqTextRes.text, shaLine, `${label}: request 应返回原始纯文本 text`)
    assert.equal(reqTextRes.retryAfterSec, 0)

    // 2. DSHXNative.request 对 JSON 字符串同时返回解析后的 data 与原始 text；对对象响应 text 为空串
    nextResponse = { status: 200, data: '{"ok":true}', headers: {} }
    const reqJsonRes = await native.request('http://192.168.1.50:3456', '/_dshx/api/health')
    assert.deepEqual(plain(reqJsonRes.data), { ok: true })
    assert.equal(reqJsonRes.text, '{"ok":true}')

    nextResponse = { status: 200, data: { ok: true }, headers: {} }
    const reqObjRes = await native.request('http://192.168.1.50:3456', '/_dshx/api/health')
    assert.deepEqual(plain(reqObjRes.data), { ok: true })
    assert.equal(reqObjRes.text, '')

    // 3. DSHXNative.fetchText 使用 Accept: text/plain, */* 与指定超时，返回 { status, text }
    nextResponse = { status: 200, data: shaLine, headers: { 'content-type': 'text/plain' } }
    const shaUrl = 'https://github.com/yyh-001/DSH-X/releases/download/v1.0.0/dsh-x-mobile.apk.sha256'
    const textRes = await native.fetchText(shaUrl, 8000)
    const lastCall = nativeHttpCalls[nativeHttpCalls.length - 1]
    assert.equal(lastCall.url, shaUrl)
    assert.equal(lastCall.method, 'GET')
    assert.equal(lastCall.headers.Accept, 'text/plain, */*', `${label}: fetchText 必须发送 Accept: text/plain, */*`)
    assert.equal(lastCall.headers['User-Agent'], 'DSH-X-Mobile')
    assert.equal(lastCall.connectTimeout, 8000)
    assert.equal(lastCall.readTimeout, 8000)
    assert.equal(lastCall.responseType, 'text')
    assert.deepEqual(plain(textRes), { status: 200, text: shaLine })

    // 4. 默认超时为 10000ms 且支持回退到 CapacitorHttp
    const legacyNative = bootSandbox({ useNativeHttp: false })
    const legacyTextRes = await legacyNative.fetchText(shaUrl)
    const capCall = capHttpCalls[capHttpCalls.length - 1]
    assert.equal(capCall.headers.Accept, 'text/plain, */*')
    assert.equal(capCall.connectTimeout, 10000)
    assert.equal(capCall.readTimeout, 10000)
    assert.deepEqual(plain(legacyTextRes), { status: 200, text: shaLine })
  }
})

test('index.html 统一桌面端：原生 App 冷启动扫码配对与未配对浏览器均无 TDZ 崩溃且首页渲染完整', async () => {
  const srcPublicDir = join(REPO_ROOT, 'src', 'public')
  const rawIndexHtml = readFileSync(join(srcPublicDir, 'index.html'), 'utf8')
  const bundledIndexHtml = transformIndexHtml(rawIndexHtml, { appVersion: '0.2.1-rc.9' })
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')

  const hiddenIds = new Set()
  for (const m of bundledIndexHtml.matchAll(/<([a-z0-9-]+)\b([^>]*)>/gi)) {
    const attrs = m[2]
    const idm = attrs.match(/\bid="([^"]+)"/i)
    if (idm && /\bhidden(?:\s|=|$)/i.test(attrs)) hiddenIds.add(idm[1])
  }
  const inlineScripts = [...bundledIndexHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  assert.equal(inlineScripts.length, 2, 'index.html 应包含首屏外观与主控两段内联脚本')

  function makeEl(tag, id = '') {
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: hiddenIds.has(id),
      disabled: false,
      value: '',
      checked: false,
      textContent: '',
      innerHTML: '',
      children: [],
      content: { children: [] },
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v },
      getAttribute(k) { return this.attributes[k] ?? null },
      removeAttribute(k) { delete this.attributes[k] },
      addEventListener(type, fn) { (this._ev ||= {})[type] = [...((this._ev?.[type]) || []), fn] },
      removeEventListener() {},
      dispatchEvent(ev) { for (const fn of (this._ev?.[ev.type] || [])) fn(ev); return true },
      querySelector: () => makeEl('div'),
      querySelectorAll: () => [],
      closest: () => null,
      append() {},
      prepend() {},
      replaceChildren() {},
      insertAdjacentElement() {},
      focus() {},
      blur() {},
      animate: () => ({ finished: Promise.resolve(), cancel() {} }),
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 }),
      getContext: () => null,
    }
  }

  function createPageSandbox({ native = false, unpaired = false } = {}) {
    const els = new Map()
    const docEl = makeEl('html')
    docEl.dataset = {
      lang: 'zh',
      theme: 'system',
      themePreset: 'ocean',
      fontPreset: 'system',
      fontScale: 'default',
      mascotStyle: 'classic',
      panelTransparency: '15',
      reduceMotion: 'false',
      hideBackground: 'false',
      hideBigFish: 'false',
    }
    const winListeners = new Map()
    const docListeners = new Map()
    const store = new Map()
    const nativeRequests = []
    const browserFetches = []
    const sseStarts = []
    let savedToken = null
    let lastPaintedMarkup = ''

    const mockDshxNative = {
      async loadAppState() {
        return { hostsJson: '', activeHostId: '', deviceKey: '', snapshotJson: '', appearanceJson: '', fallbackHost: null, storedTokenHostIds: [] }
      },
      async saveAppState() { return { ok: true } },
      async consumeLaunchTarget() { return { hasTarget: false } },
      async getNotificationState() {
        return { enabled: false, granted: false, liveUpdatesEnabled: true, liveUpdatesSupported: false, canPostPromotedNotifications: false }
      },
      async getBackgroundState() { return { ignoringBatteryOptimizations: true } },
      async getAppInfo() { return { platform: 'android', versionName: '0.2.1-rc.9', versionCode: 20109 } },
      async saveHostToken({ hostId, token }) { savedToken = { hostId, token }; return { ok: true } },
      async getHostToken({ hostId }) { return { token: savedToken?.hostId === hostId ? savedToken.token : '' } },
      async prewarmSession() { return { ok: true } },
      async scanQr() {
        return {
          cancelled: false,
          text: 'http://192.168.0.87:61525/_dshx/app/#pair=ABC123&hostName=DESKTOP-VVK1FOG&lan=http%3A%2F%2F192.168.0.87%3A61525',
        }
      },
      async startEventStream(opts) { sseStarts.push(opts); return { ok: true } },
      async stopEventStream() { return { ok: true } },
      addListener: () => Promise.resolve({ remove() {} }),
      async httpRequest(opts) {
        nativeRequests.push({ method: opts.method, url: opts.url, auth: opts.headers?.Authorization || '' })
        if (opts.url.endsWith('/_dshx/api/health')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ ok: true, hostId: 'h1', hostName: 'DESKTOP-VVK1FOG' }) }
        }
        if (opts.url.endsWith('/_dshx/api/pair/complete')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: JSON.stringify({
              ok: true,
              token: 'dev-tok-1',
              device: { deviceId: 'd1', deviceName: 'DSH-X Android' },
              host: { hostId: 'h1', hostName: 'DESKTOP-VVK1FOG', endpoints: { lan: 'http://192.168.0.87:61525' } },
            }),
          }
        }
        if (opts.url.endsWith('/_dshx/api/me')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: JSON.stringify({
              ok: true,
              device: { deviceId: 'd1', deviceName: 'DSH-X Android' },
              host: { hostId: 'h1', hostName: 'DESKTOP-VVK1FOG', endpoints: { lan: 'http://192.168.0.87:61525' } },
            }),
          }
        }
        if (opts.url.endsWith('/_dshx/app/api/state')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: JSON.stringify({
              installed: ['0.2.3-alpha.4'],
              versions: [{ version: '0.2.3-alpha.4', status: 'running', url: 'http://127.0.0.1:41234' }],
              instances: [{ version: '0.2.3-alpha.4', profile: 'web', home: 'C:/Users/yyh/.dsh', status: 'running', url: 'http://127.0.0.1:41234', remoteKey: 'rk1' }],
              launchPresets: [
                { id: '0000000000000000', name: 'DSH', version: 'auto', profile: 'web', port: 0 },
                { id: '1111111111111111', name: 'work3', version: 'auto', profile: 'work3', port: 0 },
              ],
              profile: 'web',
              dshHome: 'C:/Users/yyh/.dsh',
            }),
          }
        }
        if (opts.url.endsWith('/_dshx/app/api/remote')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ tags: { latest: '0.2.2' }, versions: ['0.2.2', '0.2.3-alpha.4'] }) }
        }
        if (opts.url.endsWith('/_dshx/app/api/self')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ current: '0.2.1-rc.9', latest: '0.2.1-rc.9', update: false }) }
        }
        if (opts.url.endsWith('/_dshx/app/api/settings')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ lang: 'zh', theme: 'light', themePreset: 'ocean', fontPreset: 'editorial', fontScale: 'default', mascotStyle: 'classic', panelTransparency: 15 }) }
        }
        return { status: 404, headers: { 'content-type': 'application/json' }, data: '{}' }
      },
    }

    const ctx = {
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      queueMicrotask,
      Promise,
      URL,
      URLSearchParams,
      Map,
      Set,
      WeakMap,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      RegExp,
      Error,
      TypeError,
      ReferenceError,
      Uint8Array,
      TextDecoder,
      atob,
      btoa,
      performance,
      crypto: globalThis.crypto,
      Response,
      Headers,
      Event,
      MessageEvent,
      CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail } },
      ...(native
        ? {
            Capacitor: {
              isNativePlatform: () => true,
              getPlatform: () => 'android',
              Plugins: {
                DshxNative: mockDshxNative,
                App: { addListener: () => Promise.resolve({ remove() {} }), minimizeApp: async () => {} },
                StatusBar: { setStyle: async () => {}, setBackgroundColor: async () => {} },
              },
            },
          }
        : {
            __DSHX_REMOTE_DESKTOP__: true,
            __DSHX_REMOTE_UNPAIRED__: unpaired,
            __DSHX_APP_BASE__: '/_dshx/app',
          }),
      location: {
        href: native ? 'https://localhost/' : 'http://192.168.0.87:61525/_dshx/app/',
        origin: native ? 'https://localhost' : 'http://192.168.0.87:61525',
        pathname: native ? '/' : '/_dshx/app/',
        search: '',
        hash: '',
        hostname: native ? 'localhost' : '192.168.0.87',
        protocol: native ? 'https:' : 'http:',
        reload() {},
        replace() {},
      },
      history: { replaceState() {}, pushState() {} },
      navigator: { userAgent: native ? 'Android DSHXNativeApp/1.0' : 'Mozilla/5.0 Android Chrome', clipboard: { writeText: async () => {} } },
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      getComputedStyle: () => ({ opacity: '1', transform: 'none', getPropertyValue: () => '' }),
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
      ResizeObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      addEventListener(type, fn) { (winListeners.get(type) || winListeners.set(type, []).get(type)).push(fn) },
      removeEventListener() {},
      dispatchEvent(ev) { for (const fn of (winListeners.get(ev.type) || [])) fn(ev); return true },
      fetch: async (url) => {
        browserFetches.push(String(url))
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
      EventSource: class { close() {} addEventListener() {} },
      document: {
        readyState: 'loading',
        documentElement: docEl,
        body: makeEl('body'),
        head: makeEl('head'),
        hidden: false,
        activeElement: null,
        getElementById(id) { if (!els.has(id)) els.set(id, makeEl('div', id)); return els.get(id) },
        querySelector: () => makeEl('div'),
        querySelectorAll: () => [],
        createElement: (tag) => makeEl(tag),
        createTextNode: (t) => ({ textContent: t }),
        addEventListener(type, fn) { (docListeners.get(type) || docListeners.set(type, []).get(type)).push(fn) },
        removeEventListener() {},
      },
    }
    ctx.window = ctx
    ctx.globalThis = ctx
    ctx.self = ctx
    vm.createContext(ctx)

    if (native) vm.runInContext(bridgeSrc, ctx, { filename: 'native-bridge.js' })
    vm.runInContext(inlineScripts[0], ctx, { filename: 'index-script-0.js' })
    for (const file of ['motion.js', 'launcher-boot.js', 'launch-list.js', 'log-view.js', 'ui-helpers.js', 'i18n-en.js']) {
      vm.runInContext(readFileSync(join(srcPublicDir, file), 'utf8'), ctx, { filename: file })
    }
    const origUpdate = ctx.launcherLaunchList.update
    ctx.launcherLaunchList.update = (el, markup) => {
      lastPaintedMarkup = markup
      origUpdate(el, markup)
    }
    vm.runInContext(inlineScripts[1], ctx, { filename: 'index-script-1.js' })
    vm.runInContext(readFileSync(join(srcPublicDir, 'remote-shell.js'), 'utf8'), ctx, { filename: 'remote-shell.js' })
    ctx.document.readyState = 'interactive'
    for (const fn of (docListeners.get('DOMContentLoaded') || [])) fn({ type: 'DOMContentLoaded' })

    return {
      ctx,
      els,
      nativeRequests,
      browserFetches,
      sseStarts,
      getLastPaintedMarkup: () => lastPaintedMarkup,
    }
  }

  // 1. 原生 Android App 冷启动 -> 扫码配对 -> 原地重载控制面并渲染真实启动项
  const app = createPageSandbox({ native: true })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(typeof app.ctx.dshxReloadConsoleState, 'function')
  assert.equal(typeof app.ctx.dshxResetConsoleState, 'function')
  assert.equal(app.els.get('remotePairDialog').hidden, false, '未配对冷启动应弹出配对弹窗')
  assert.equal(app.nativeRequests.length, 0, '配对前不应发起带鉴权的 /api/state 请求')

  await app.els.get('remotePairScanQrBtn').onclick()
  await new Promise((r) => setTimeout(r, 60))

  assert.equal(app.els.get('remotePairDialog').hidden, true, '扫码配对成功后应关闭配对弹窗')
  assert.equal(app.els.get('remoteHostChipName').textContent, 'DESKTOP-VVK1FOG')
  assert.equal(app.els.get('remoteHostChip').dataset.state, 'ok')
  assert.ok(
    app.nativeRequests.some((r) => r.method === 'GET' && r.url === 'http://192.168.0.87:61525/_dshx/app/api/state' && r.auth === 'Bearer dev-tok-1'),
    '扫码配对成功后必须原地拉取 /_dshx/app/api/state',
  )
  assert.ok(
    app.sseStarts.some((s) => s.origin === 'http://192.168.0.87:61525' && s.path === '/_dshx/app/api/events' && s.token === 'dev-tok-1'),
    '扫码配对成功后必须建立 /_dshx/app/api/events 原生 SSE',
  )
  assert.ok(app.getLastPaintedMarkup().includes('work3'), '首页应渲染宿主机的真实启动项，而非空白卡片')
  assert.ok(app.getLastPaintedMarkup().includes('/_dshx/open/rk1'), '运行中实例应带有远程打开链接')
  assert.equal(app.els.get('launchAdd').hidden, false, '首页添加启动项按钮应正常显示')
  assert.doesNotThrow(() => app.ctx.dshxResetConsoleState(), '吊销/退出配对时重置控制台不得抛错')

  // 2. 未配对浏览器访问 /_dshx/app/ 同样不得因同步 render() 触发 TDZ 中断
  const browser = createPageSandbox({ native: false, unpaired: true })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(typeof browser.ctx.dshxReloadConsoleState, 'function')
  assert.equal(browser.els.get('launchAdd').hidden, false)
  assert.equal(
    browser.browserFetches.some((u) => u.includes('/api/state') || u.includes('/api/settings')),
    false,
    '未配对浏览器首屏应跳过 401 数据请求',
  )
})

test('remote-shell.js 原生离线体验：断连横幅与主机弹窗均提供「重新扫码」、离线保留「退出远程配对」且配对支持多链路回退', async () => {
  const srcPublicDir = join(REPO_ROOT, 'src', 'public')
  const rawIndexHtml = readFileSync(join(srcPublicDir, 'index.html'), 'utf8')
  const bundledIndexHtml = transformIndexHtml(rawIndexHtml, { appVersion: '0.2.1-rc.9' })
  const bridgeSrc = readFileSync(join(MOBILE_DIR, 'web-overlay', 'native-bridge.js'), 'utf8')
  const remoteShellSrc = readFileSync(join(srcPublicDir, 'remote-shell.js'), 'utf8')

  const hiddenIds = new Set()
  for (const m of bundledIndexHtml.matchAll(/<([a-z0-9-]+)\b([^>]*)>/gi)) {
    const attrs = m[2]
    const idm = attrs.match(/\bid="([^"]+)"/i)
    if (idm && /\bhidden(?:\s|=|$)/i.test(attrs)) hiddenIds.add(idm[1])
  }

  function makeEl(tag, id = '') {
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: hiddenIds.has(id),
      disabled: false,
      value: '',
      checked: false,
      textContent: '',
      innerHTML: '',
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {},
      removeEventListener() {},
      appendChild() {},
      setAttribute() {},
      querySelector: () => makeEl('div'),
      querySelectorAll: () => [],
      focus() {},
    }
  }

  const els = new Map()
  const store = new Map()
  const savedHosts = [{
    hostId: 'h1',
    hostName: 'OLD-PC',
    activeEndpoint: 'http://192.168.0.99:61525',
    endpoints: { lan: 'http://192.168.0.99:61525', custom: '', tunnel: '' },
    updatedAt: Date.now(),
  }]
  store.set('dshx_mobile_hosts_v1', JSON.stringify(savedHosts))
  store.set('dshx_mobile_active_host_id', 'h1')

  let currentToken = 'stale-token'
  let reconnectedCount = 0
  let logoutApiCalls = 0
  const pairAttempts = []

  const mockDshxNative = {
    async loadAppState() {
      return { hostsJson: JSON.stringify(savedHosts), activeHostId: 'h1', deviceKey: 'dk1', snapshotJson: '', appearanceJson: '', fallbackHost: null, storedTokenHostIds: ['h1'] }
    },
    async saveAppState() { return { ok: true } },
    async consumeLaunchTarget() { return { hasTarget: false } },
    async getNotificationState() {
      return { enabled: false, granted: false, liveUpdatesEnabled: true, liveUpdatesSupported: false, canPostPromotedNotifications: false }
    },
    async getBackgroundState() { return { ignoringBatteryOptimizations: true } },
    async getAppInfo() { return { platform: 'android', versionName: '0.2.1-rc.9', versionCode: 20109 } },
    async getHostToken() { return { token: currentToken } },
    async saveHostToken({ token }) { currentToken = token; return { ok: true } },
    async deleteHostToken() { currentToken = ''; return { ok: true } },
    async prewarmSession() { return { ok: true } },
    async configureNotifications() { return { enabled: false, granted: false, liveUpdatesEnabled: true } },
    async clearRetainedWebView() { return { ok: true } },
    async scanQr() {
      // 新二维码包含失效局域网地址 + 可用公网隧道，验证多链路配对回退
      return {
        cancelled: false,
        text: 'http://192.168.0.99:61525/_dshx/app/#pair=NEWCODE&hostName=DESKTOP-VVK1FOG&lan=http%3A%2F%2F192.168.0.99%3A61525&tunnel=https%3A%2F%2Flive.trycloudflare.com',
      }
    },
    addListener: () => Promise.resolve({ remove() {} }),
    async httpRequest(opts) {
      if (opts.url.endsWith('/_dshx/api/logout')) {
        logoutApiCalls += 1
        throw new Error('offline')
      }
      if (opts.url.endsWith('/_dshx/api/health')) {
        // 模拟旧 LAN 不可达，且首次配对健康探测也均失败以强制走 POST /pair/complete 链路回退
        throw new Error('connect timeout')
      }
      if (opts.url.endsWith('/_dshx/api/pair/complete')) {
        pairAttempts.push(opts.url)
        if (opts.url.startsWith('http://192.168.0.99')) {
          throw new Error('network unreachable')
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          data: JSON.stringify({
            ok: true,
            token: 'fresh-token',
            device: { deviceId: 'd2', deviceName: 'DSH-X Android' },
            host: {
              hostId: 'h1',
              hostName: 'DESKTOP-VVK1FOG',
              endpoints: { lan: 'http://192.168.0.99:61525', tunnel: 'https://live.trycloudflare.com' },
            },
          }),
        }
      }
      if (opts.url.endsWith('/_dshx/api/me')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          data: JSON.stringify({
            ok: true,
            device: { deviceId: 'd2', deviceName: 'DSH-X Android' },
            host: { hostId: 'h1', hostName: 'DESKTOP-VVK1FOG', endpoints: { tunnel: 'https://live.trycloudflare.com' } },
          }),
        }
      }
      return { status: 404, headers: {}, data: '{}' }
    },
  }

  const winListeners = new Map()
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    URL,
    URLSearchParams,
    Map,
    Set,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    TypeError,
    Uint8Array,
    TextDecoder,
    atob,
    performance,
    crypto: globalThis.crypto,
    Response,
    Headers,
    Event,
    MessageEvent,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail } },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        DshxNative: mockDshxNative,
        App: { addListener: () => Promise.resolve({ remove() {} }), minimizeApp: async () => {} },
        StatusBar: { setStyle: async () => {}, setBackgroundColor: async () => {} },
      },
    },
    location: { href: 'https://localhost/', origin: 'https://localhost', pathname: '/', search: '', hash: '', hostname: 'localhost', protocol: 'https:' },
    history: { replaceState() {} },
    navigator: { userAgent: 'Android DSHXNativeApp/1.0' },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    addEventListener(type, fn) { (winListeners.get(type) || winListeners.set(type, []).get(type)).push(fn) },
    removeEventListener() {},
    dispatchEvent(ev) {
      if (ev?.type === 'dshx:remote-reconnected') reconnectedCount += 1
      for (const fn of (winListeners.get(ev.type) || [])) fn(ev)
      return true
    },
    appConfirm: async () => true,
    document: {
      documentElement: makeEl('html'),
      head: makeEl('head'),
      hidden: false,
      getElementById(id) { if (!els.has(id)) els.set(id, makeEl('div', id)); return els.get(id) },
      querySelector: () => null,
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
    },
  }
  ctx.window = ctx
  ctx.globalThis = ctx
  ctx.self = ctx
  vm.createContext(ctx)

  vm.runInContext(bridgeSrc, ctx, { filename: 'native-bridge.js' })
  vm.runInContext(remoteShellSrc, ctx, { filename: 'remote-shell.js' })
  await new Promise((r) => setTimeout(r, 40))

  // 1. 离线冷启动：断连横幅显示且展示「重新扫码」按钮
  assert.equal(els.get('remoteOfflineBanner').hidden, false, '主机不可达时应显示断连横幅')
  assert.equal(els.get('remoteReconnectScanBtn').hidden, false, '原生 App 断连横幅必须展示「重新扫码」按钮')

  // 2. 打开主机弹窗：顶部展示「重新扫码」，底部即使离线也保留「退出远程配对」
  ctx.dshxRemoteShell.openHostDialog()
  assert.equal(els.get('remoteHostScanBtn').hidden, false, '主机与链路弹窗应展示「重新扫码」按钮')
  assert.equal(els.get('remoteDialogLogoutBtn').hidden, false, '离线状态下也必须保留「退出远程配对」按钮')

  // 3. 离线点击「退出远程配对」应立即清理本地凭据并弹配对窗，不发起注定超时的远端 /logout
  await els.get('remoteDialogLogoutBtn').onclick()
  assert.equal(logoutApiCalls, 0, '离线退出配对应直接清理本地凭据而不卡在远端请求')
  assert.equal(currentToken, '', '退出后应删除本地 Keystore 令牌')
  assert.equal(els.get('remotePairDialog').hidden, false, '退出后应直接弹出配对弹窗')

  // 4. 点击断连横幅「重新扫码」：LAN 失败后自动回退到 Tunnel 完成配对并触发原地重连
  await els.get('remoteReconnectScanBtn').onclick()
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(pairAttempts, [
    'http://192.168.0.99:61525/_dshx/api/pair/complete',
    'https://live.trycloudflare.com/_dshx/api/pair/complete',
  ])
  assert.equal(currentToken, 'fresh-token')
  assert.equal(els.get('remotePairDialog').hidden, true, '重新扫码配对成功后应关闭配对弹窗')
  assert.equal(els.get('remoteOfflineBanner').hidden, true, '重新扫码成功后应隐藏断连横幅')
  assert.equal(els.get('remoteHostChipName').textContent, 'DESKTOP-VVK1FOG')
  assert.ok(reconnectedCount >= 1, '重新扫码成功后必须触发 dshx:remote-reconnected 刷新首页')
})
