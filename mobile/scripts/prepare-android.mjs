import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncWeb } from './sync-web.mjs'

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(MOBILE_DIR, '..')
const ANDROID_DIR = join(MOBILE_DIR, 'android')
const OVERLAY_ANDROID = join(MOBILE_DIR, 'native', 'android')
const APP_ICON_SRC = join(REPO_ROOT, 'src', 'public', 'icon.png')

export const ANDROID_RES_OVERLAYS = [
  'xml/network_security_config.xml',
  'values/colors.xml',
  'values/styles.xml',
  'values-night/colors.xml',
  'values-night/styles.xml',
  'drawable/splash_logo.xml',
  'drawable/splash_brand.xml',
]

const ZXING_DEP = "    implementation 'com.journeyapps:zxing-android-embedded:4.3.0'"

/**
 * 将 semver 版本号（如 `0.1.27-rc.7` 或 `1.2.3`）确定性映射为单调递增的 Android versionCode。
 * 格式：major * 1_000_000 + minor * 10_000 + patch * 100 + preOffset（正式版 99，rc/alpha/beta 0..98）。
 */
export function computeVersionCode(versionStr) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(versionStr || '').trim())
  if (!m) return 100
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  let preOffset = 99
  if (m[4]) {
    const numMatch = /(\d+)$/.exec(m[4])
    preOffset = numMatch ? Math.min(98, Math.max(0, Number(numMatch[1]))) : 0
  }
  return major * 1_000_000 + minor * 10_000 + patch * 100 + preOffset
}

/** 幂等修补 AndroidManifest.xml：声明网络状态与相机权限、清理遗留悬浮窗配置、允许局域网明文流量、挂载 DshWebViewActivity。 */
export function patchManifest(rawXml) {
  let xml = String(rawXml || '')

  // 清理旧版本残留在 AndroidManifest.xml 中的系统悬浮窗权限与服务声明，保持幂等
  xml = xml.replace(
    /^[ \t]*<uses-permission\b[^>]*android:name=["']android\.permission\.SYSTEM_ALERT_WINDOW["'][^>]*\/>[ \t]*(?:\r?\n)?/gm,
    '',
  )
  xml = xml.replace(
    /^[ \t]*<service\b[^>]*android:name=["'][^"']*FloatingWindowService["'][^>]*(?:\/>|>[\s\S]*?<\/service>)[ \t]*(?:\r?\n)*/gm,
    '',
  )

  if (!xml.includes('android.permission.CAMERA')) {
    xml = xml.replace(
      '<uses-permission android:name="android.permission.INTERNET" />',
      '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.CAMERA" />',
    )
  }

  if (!xml.includes('android.permission.ACCESS_NETWORK_STATE')) {
    xml = xml.replace(
      '<uses-permission android:name="android.permission.INTERNET" />',
      '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
    )
  }

  for (const perm of [
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.POST_PROMOTED_NOTIFICATIONS',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.REQUEST_INSTALL_PACKAGES',
    'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  ]) {
    if (!xml.includes(perm)) {
      xml = xml.replace(
        '<uses-permission android:name="android.permission.CAMERA" />',
        `<uses-permission android:name="android.permission.CAMERA" />\n    <uses-permission android:name="${perm}" />`,
      )
    }
  }

  if (!xml.includes('android.hardware.camera.any')) {
    xml = xml.replace(
      '</manifest>',
      '    <uses-feature android:name="android.hardware.camera.any" android:required="false" />\n</manifest>',
    )
  }

  if (!xml.includes('android:networkSecurityConfig=')) {
    xml = xml.replace(
      '<application',
      '<application\n        android:networkSecurityConfig="@xml/network_security_config"\n        android:usesCleartextTraffic="true"',
    )
  }

  // 禁用 Android AutoBackup：防止系统仅恢复 dshx_secure_tokens.xml 而丢失不可备份的 AndroidKeyStore 硬件密钥，导致解密失败静默清零 Token。
  xml = xml.replace(/<application\b[^>]*>/, (tag) => {
    if (/android:allowBackup\s*=/.test(tag)) {
      return tag.replace(/android:allowBackup\s*=\s*["']true["']/, 'android:allowBackup="false"')
    }
    return tag.replace('<application', '<application\n        android:allowBackup="false"')
  })

  if (!xml.includes('.DshWebViewActivity')) {
    const activityBlock = [
      '        <activity',
      '            android:name=".DshWebViewActivity"',
      '            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density"',
      '            android:windowSoftInputMode="adjustResize"',
      '            android:theme="@style/AppTheme.NoActionBar"',
      '            android:exported="false" />',
      '',
    ].join('\n')
    xml = xml.replace('        <provider', `${activityBlock}\n        <provider`)
  } else {
    xml = xml.replace(
      /(<activity\b[^>]*android:name="\.DshWebViewActivity"[^>]*android:theme=")@style\/Theme\.AppCompat\.Light\.NoActionBar(")/,
      '$1@style/AppTheme.NoActionBar$2',
    )
    xml = xml.replace(
      /<activity\b[^>]*android:name=["']\.DshWebViewActivity["'][^>]*>/,
      (tag) => {
        if (/android:windowSoftInputMode\s*=/.test(tag)) {
          return tag.replace(
            /android:windowSoftInputMode\s*=\s*["'][^"']*["']/,
            'android:windowSoftInputMode="adjustResize"',
          )
        }
        if (/(\r?\n)([ \t]*)(android:theme=)/.test(tag)) {
          return tag.replace(
            /(\r?\n)([ \t]*)(android:theme=)/,
            '$1$2android:windowSoftInputMode="adjustResize"$1$2$3',
          )
        }
        return tag.replace(/(\s*)(\/?>)$/, ' android:windowSoftInputMode="adjustResize"$1$2')
      },
    )
  }

  if (!xml.includes('.QrScanActivity')) {
    const qrBlock = [
      '        <activity',
      '            android:name=".QrScanActivity"',
      '            android:screenOrientation="portrait"',
      '            android:stateNotNeeded="true"',
      '            android:theme="@style/Theme.AppCompat.NoActionBar"',
      '            android:exported="false" />',
      '',
    ].join('\n')
    xml = xml.replace('        <provider', `${qrBlock}\n        <provider`)
  }

  if (!xml.includes('.NoticeSyncService')) {
    const svcBlock = [
      '        <service',
      '            android:name=".NoticeSyncService"',
      '            android:exported="false"',
      '            android:foregroundServiceType="dataSync" />',
      '',
    ].join('\n')
    xml = xml.replace('        <provider', `${svcBlock}\n        <provider`)
  }

  return xml
}

/** 幂等修补 app/build.gradle：版本号、ZXing 扫码依赖、Release 签名环境变量块、ABI 过滤与 16KB 打包选项。 */
export function patchAppBuildGradle(rawGradle, { versionName = '0.1.0', versionCode = 10000 } = {}) {
  let gradle = String(rawGradle || '')

  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`)

  if (!gradle.includes('com.journeyapps:zxing-android-embedded')) {
    gradle = gradle.replace(
      "    implementation project(':capacitor-android')",
      `    implementation project(':capacitor-android')\n${ZXING_DEP}`,
    )
  }

  if (!gradle.includes('DSHX_RELEASE_ABI_FILTER')) {
    gradle = gradle.replace(
      '        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"',
      [
        '        testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"',
        "        if (System.getenv('DSHX_RELEASE_ABI_FILTER') == '1') {",
        '            ndk {',
        "                abiFilters 'arm64-v8a', 'armeabi-v7a'",
        '            }',
        '        }',
      ].join('\n'),
    )
  }

  if (!gradle.includes('DSHX_ANDROID_KEYSTORE')) {
    const signingBlock = [
      '    signingConfigs {',
      '        release {',
      "            def ksPath = System.getenv('DSHX_ANDROID_KEYSTORE')",
      '            if (ksPath) {',
      '                storeFile file(ksPath)',
      "                storePassword System.getenv('DSHX_ANDROID_KEYSTORE_PASSWORD')",
      "                keyAlias System.getenv('DSHX_ANDROID_KEY_ALIAS')",
      "                keyPassword(System.getenv('DSHX_ANDROID_KEY_PASSWORD') ?: System.getenv('DSHX_ANDROID_KEYSTORE_PASSWORD'))",
      '                enableV1Signing true',
      '                enableV2Signing true',
      '                enableV3Signing true',
      '            }',
      '        }',
      '    }',
      '    buildTypes {',
    ].join('\n')
    gradle = gradle.replace('    buildTypes {', signingBlock)
  }

  if (!gradle.includes("signingConfigs.release")) {
    gradle = gradle.replace(
      '        release {\n            minifyEnabled false',
      [
        '        release {',
        "            if (System.getenv('DSHX_ANDROID_KEYSTORE')) {",
        '                signingConfig signingConfigs.release',
        '            }',
        '            minifyEnabled false',
      ].join('\n'),
    )
  }

  return gradle
}

function runCapacitor(args, cwd) {
  const capBin = join(MOBILE_DIR, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor')
  const res = spawnSync(process.execPath, [capBin, ...args], {
    cwd,
    stdio: 'inherit',
  })
  if (res.status !== 0) {
    throw new Error(`Capacitor command failed (${res.status}): cap ${args.join(' ')}`)
  }
}

/** 复制 Android XML 资源覆盖层并清理 Capacitor 默认 splash.png，消除启动白屏与默认蓝白启动图。 */
export function applyAndroidResOverlays(resDir, overlayResDir = join(OVERLAY_ANDROID, 'res')) {
  for (const relPath of ANDROID_RES_OVERLAYS) {
    const src = join(overlayResDir, relPath)
    if (!existsSync(src)) {
      throw new Error(`找不到 Android 资源覆盖文件：${src}`)
    }
    const dest = join(resDir, relPath)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(src, dest)
  }

  if (existsSync(resDir)) {
    for (const entry of readdirSync(resDir, { withFileTypes: true })) {
      if (entry.isDirectory() && (entry.name === 'drawable' || /^drawable-(?:land|port)-/.test(entry.name))) {
        rmSync(join(resDir, entry.name, 'splash.png'), { force: true })
      }
    }
  }
}

/**
 * 用 DSH-X 图标替换 Capacitor 默认图标，并移除 adaptive xml 与 5 档无用 ic_launcher_foreground.png（瘦身 ~720 KB）。
 */
export function applyAppLauncherIcons(resDir, iconSrc = APP_ICON_SRC) {
  if (!existsSync(iconSrc)) {
    return
  }
  for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
    const mipDir = join(resDir, `mipmap-${density}`)
    if (existsSync(mipDir)) {
      copyFileSync(iconSrc, join(mipDir, 'ic_launcher.png'))
      copyFileSync(iconSrc, join(mipDir, 'ic_launcher_round.png'))
      rmSync(join(mipDir, 'ic_launcher_foreground.png'), { force: true })
    }
  }
  for (const stale of [
    join(resDir, 'mipmap-anydpi-v26', 'ic_launcher.xml'),
    join(resDir, 'mipmap-anydpi-v26', 'ic_launcher_round.xml'),
    join(resDir, 'drawable-v24', 'ic_launcher_foreground.xml'),
  ]) {
    rmSync(stale, { force: true })
  }
}

export function prepareAndroid() {
  syncWeb()

  if (!existsSync(ANDROID_DIR)) {
    runCapacitor(['add', 'android'], MOBILE_DIR)
  } else {
    runCapacitor(['sync', 'android'], MOBILE_DIR)
  }

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const versionName = String(pkg.version || '0.1.0')
  const versionCode = computeVersionCode(versionName)

  // 复制原生 Java 类
  const javaDestDir = join(ANDROID_DIR, 'app', 'src', 'main', 'java', 'com', 'dshx', 'mobile')
  const javaSrcDir = join(OVERLAY_ANDROID, 'java', 'com', 'dshx', 'mobile')
  mkdirSync(javaDestDir, { recursive: true })
  for (const name of [
    'MainActivity.java',
    'SecureTokenStore.java',
    'DshWebViewActivity.java',
    'QrScanActivity.java',
    'NoticeSyncService.java',
    'DshxNativePlugin.java',
  ]) {
    copyFileSync(join(javaSrcDir, name), join(javaDestDir, name))
  }
  // 清理旧工程目录中可能残留的悬浮窗服务源码
  rmSync(join(javaDestDir, 'FloatingWindowService.java'), { force: true })

  // 复制网络安全配置、DayNight 启动主题与品牌 Splash 资源，并移除 Capacitor 默认 splash.png
  const resDir = join(ANDROID_DIR, 'app', 'src', 'main', 'res')
  applyAndroidResOverlays(resDir)
  rmSync(join(resDir, 'drawable-nodpi', 'dshx_bubble.png'), { force: true })

  // 用 DSH-X 图标替换 Capacitor 默认图标，并移除 adaptive xml 与无用 ic_launcher_foreground.png
  applyAppLauncherIcons(resDir)

  // 修补 AndroidManifest.xml 与 app/build.gradle
  const manifestPath = join(ANDROID_DIR, 'app', 'src', 'main', 'AndroidManifest.xml')
  writeFileSync(manifestPath, patchManifest(readFileSync(manifestPath, 'utf8')), 'utf8')

  const gradlePath = join(ANDROID_DIR, 'app', 'build.gradle')
  writeFileSync(
    gradlePath,
    patchAppBuildGradle(readFileSync(gradlePath, 'utf8'), { versionName, versionCode }),
    'utf8',
  )

  return { androidDir: ANDROID_DIR, versionName, versionCode }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const info = prepareAndroid()
  console.log(`Prepared Android project at ${info.androidDir} (${info.versionName}, code=${info.versionCode})`)
}
