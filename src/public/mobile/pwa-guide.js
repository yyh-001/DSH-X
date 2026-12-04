// DSH-X 手机版 PWA 安装场景识别、HTTPS 引导与横幅/弹窗构建（纯原生 ESM）

import { isEphemeralTunnelHost, normalizeOrigin } from './routes.js'

export function isStandalonePwa(
  win = typeof window !== 'undefined' ? window : null
) {
  if (!win) return false
  return Boolean(
    (win.matchMedia && win.matchMedia('(display-mode: standalone)').matches) ||
    win.navigator?.standalone === true
  )
}

export function isSecurePwaOrigin(
  loc = typeof window !== 'undefined' ? window.location : null
) {
  if (!loc) return false
  return (
    loc.protocol === 'https:' ||
    /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i.test(loc.hostname || '')
  )
}

export function findStableHttpsEndpoint({ host = null, health = null, pendingUrlPair = null } = {}) {
  const candidates = [
    host?.endpoints?.custom,
    host?.endpoints?.tunnel,
    health?.tunnel?.publicUrl,
    pendingUrlPair?.endpoints?.custom,
    pendingUrlPair?.endpoints?.tunnel,
    pendingUrlPair?.serverUrl,
  ]
  for (const raw of candidates) {
    const origin = normalizeOrigin(raw)
    if (!origin || !origin.startsWith('https://')) continue
    try {
      const { hostname } = new URL(origin)
      if (!isEphemeralTunnelHost(hostname)) return origin
    } catch {
      // 忽略无效 URL
    }
  }
  return ''
}

export function buildHttpsSwitchUrl(httpsOrigin, { pendingCode = '', deviceName = '', fallbackHash = '', fallbackSearch = '' } = {}) {
  const clean = normalizeOrigin(httpsOrigin)
  if (!clean) return ''
  const target = new URL('/_dshx/m/', clean)
  const code = String(pendingCode || '').trim()
  if (code) {
    // 用 URL hash 携带一次性配对码，避免进入 HTTPS 代理日志或 Referer
    const hashParams = new URLSearchParams()
    hashParams.set('pair', code)
    const name = String(deviceName || '').trim()
    if (name) hashParams.set('name', name)
    target.hash = hashParams.toString()
  } else if (fallbackHash) {
    target.hash = fallbackHash
  } else if (fallbackSearch) {
    target.search = fallbackSearch
  }
  return target.toString()
}

export function detectPwaScenario({
  isNativeApp = false,
  pwaInstalled = false,
  userAgent = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '',
  hostname = typeof window !== 'undefined' ? (window.location.hostname || '') : '',
  secureOrigin = isSecurePwaOrigin(),
  hasDeferredPrompt = false,
  platform = 'web',
} = {}) {
  if (isNativeApp || pwaInstalled) return 'installed'
  const ua = String(userAgent || '')
  if (/MicroMessenger|QQ\/|DingTalk|Weibo|AlipayClient/i.test(ua)) return 'inApp'
  if (isEphemeralTunnelHost(hostname)) return 'ephemeral'
  if (!secureOrigin) return 'insecure'
  if (hasDeferredPrompt) return 'native'
  const isIos = platform === 'ios' || /iPhone|iPad|iPod/i.test(ua)
  if (isIos) {
    const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua)
    return isSafari ? 'iosSafari' : 'iosOther'
  }
  return 'manual'
}

export function buildPwaScenarioDescriptor(
  scenario,
  { t, stableHttps = '', onTriggerNative, onSwitchHttps, onOpenGuide }
) {
  if (scenario === 'native') {
    return {
      warn: false,
      title: t('pwaBannerTitleNative'),
      sub: t('pwaBannerSubNative'),
      primaryLabel: t('pwaBannerBtnNative'),
      settingsDesc: t('pwaSettingsDescNative'),
      onPrimaryAction: () => onTriggerNative?.(),
      dialog: null,
    }
  }

  if (scenario === 'inApp') {
    return {
      warn: true,
      title: t('pwaBannerTitleInApp'),
      sub: t('pwaBannerSubInApp'),
      primaryLabel: t('pwaBannerBtnInApp'),
      settingsDesc: t('pwaSettingsDescInApp'),
      onPrimaryAction: () => onOpenGuide?.('inApp'),
      dialog: {
        title: t('pwaGuideTitleInApp'),
        intro: t('pwaGuideIntroInApp'),
        steps: [t('pwaGuideInAppStep1'), t('pwaGuideInAppStep2'), t('pwaGuideInAppStep3')],
        note: t('pwaGuideInAppNote'),
      },
    }
  }

  if (scenario === 'ephemeral') {
    return {
      warn: true,
      title: t('pwaBannerTitleEphemeral'),
      sub: stableHttps ? t('pwaBannerSubEphemeralHttps') : t('pwaBannerSubEphemeralNoHttps'),
      primaryLabel: stableHttps ? t('pwaBannerBtnEphemeralHttps') : t('pwaBannerBtnEphemeralNoHttps'),
      settingsDesc: stableHttps ? t('pwaSettingsDescEphemeralHttps') : t('pwaSettingsDescEphemeralNoHttps'),
      onPrimaryAction: stableHttps
        ? () => onSwitchHttps?.(stableHttps)
        : () => onOpenGuide?.('ephemeral'),
      dialog: {
        title: t('pwaGuideTitleEphemeral'),
        intro: t('pwaGuideIntroEphemeral'),
        steps: [t('pwaGuideEphemeralStep1'), t('pwaGuideEphemeralStep2'), t('pwaGuideEphemeralStep3')],
        note: stableHttps ? t('pwaGuideInsecureNoteHttps', { url: stableHttps }) : t('pwaGuideEphemeralNote'),
        extraLabel: stableHttps ? t('pwaGuideInsecureExtraBtn') : '',
        onExtraAction: stableHttps ? () => onSwitchHttps?.(stableHttps) : null,
      },
    }
  }

  if (scenario === 'insecure') {
    return {
      warn: true,
      title: stableHttps ? t('pwaBannerTitleInsecureHttps') : t('pwaBannerTitleInsecureNoHttps'),
      sub: stableHttps ? t('pwaBannerSubInsecureHttps') : t('pwaBannerSubInsecureNoHttps'),
      primaryLabel: stableHttps ? t('pwaBannerBtnInsecureHttps') : t('pwaBannerBtnInsecureNoHttps'),
      settingsDesc: stableHttps ? t('pwaSettingsDescInsecureHttps') : t('pwaSettingsDescInsecureNoHttps'),
      onPrimaryAction: stableHttps
        ? () => onSwitchHttps?.(stableHttps)
        : () => onOpenGuide?.('insecure'),
      dialog: {
        title: t('pwaGuideTitleInsecure'),
        intro: t('pwaGuideIntroInsecure'),
        steps: [t('pwaGuideInsecureStep1'), t('pwaGuideInsecureStep2'), t('pwaGuideInsecureStep3')],
        note: stableHttps ? t('pwaGuideInsecureNoteHttps', { url: stableHttps }) : '',
        extraLabel: stableHttps ? t('pwaGuideInsecureExtraBtn') : '',
        onExtraAction: stableHttps ? () => onSwitchHttps?.(stableHttps) : null,
      },
    }
  }

  if (scenario === 'iosSafari') {
    return {
      warn: false,
      title: t('pwaBannerTitleIosSafari'),
      sub: t('pwaBannerSubIosSafari'),
      primaryLabel: t('pwaBannerBtnIosSafari'),
      settingsDesc: t('pwaSettingsDescIosSafari'),
      onPrimaryAction: () => onOpenGuide?.('iosSafari'),
      dialog: {
        title: t('pwaGuideTitleIosSafari'),
        intro: t('pwaGuideIntroIosSafari'),
        steps: [t('pwaGuideIosSafariStep1'), t('pwaGuideIosSafariStep2'), t('pwaGuideIosSafariStep3')],
        note: t('pwaGuideIosSafariNote'),
      },
    }
  }

  if (scenario === 'iosOther') {
    return {
      warn: false,
      title: t('pwaBannerTitleIosOther'),
      sub: t('pwaBannerSubIosOther'),
      primaryLabel: t('pwaBannerBtnIosOther'),
      settingsDesc: t('pwaSettingsDescIosOther'),
      onPrimaryAction: () => onOpenGuide?.('iosOther'),
      dialog: {
        title: t('pwaGuideTitleIosOther'),
        intro: t('pwaGuideIntroIosOther'),
        steps: [t('pwaGuideIosOtherStep1'), t('pwaGuideIosOtherStep2'), t('pwaGuideIosOtherStep3')],
        note: t('pwaGuideIosOtherNote'),
      },
    }
  }

  return {
    warn: false,
    title: t('pwaBannerTitleManual'),
    sub: t('pwaBannerSubManual'),
    primaryLabel: t('pwaBannerBtnManual'),
    settingsDesc: t('pwaSettingsDescManual'),
    onPrimaryAction: () => onOpenGuide?.('manual'),
    dialog: {
      title: t('pwaGuideTitleManual'),
      intro: t('pwaGuideIntroManual'),
      steps: [t('pwaGuideManualStep1'), t('pwaGuideManualStep2'), t('pwaGuideManualStep3')],
      note: t('pwaGuideManualNote'),
    },
  }
}

export function renderPwaBannerSlot({
  bannerEl,
  titleEl,
  subEl,
  actionsEl,
  descriptor,
  allowDismiss,
  t,
  createEl,
  createSvgIcon,
  onDismiss,
}) {
  bannerEl.hidden = false
  bannerEl.classList.toggle('warn', Boolean(descriptor.warn))
  titleEl.textContent = descriptor.title
  subEl.textContent = descriptor.sub
  const buttons = [
    createEl('button', {
      type: 'button',
      class: 'btn btn-sm btn-primary',
      text: descriptor.primaryLabel,
      onClick: descriptor.onPrimaryAction,
    }),
  ]
  if (allowDismiss) {
    buttons.push(
      createEl('button', {
        type: 'button',
        class: 'pwa-close-btn',
        'aria-label': t('pwaDismiss'),
        title: t('pwaDismiss'),
        onClick: onDismiss,
      }, [
        createSvgIcon(['M18 6 6 18', 'm6 6 12 12'], 'icon-sm'),
      ])
    )
  }
  actionsEl.replaceChildren(...buttons)
}
