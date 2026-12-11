(() => {
  const root = document.documentElement;
  const systemDark = matchMedia('(prefers-color-scheme: dark)');

  const PRESET_LIST = ['ocean', 'amber', 'forest', 'violet', 'sakura', 'graphite'];
  const MASCOT_LIST = ['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish'];
  const FONT_LIST = ['system', 'editorial', 'rounded', 'mono'];
  const LAYOUT_LIST = ['standard', 'minimal', 'pure'];

  const PRESET_META = {
    ocean: { zh: '深海蓝', code: 'OCEAN' },
    amber: { zh: '琥珀暖纸', code: 'AMBER' },
    forest: { zh: '松林苔绿', code: 'FOREST' },
    violet: { zh: '星云紫韵', code: 'VIOLET' },
    sakura: { zh: '浅樱暮霞', code: 'SAKURA' },
    graphite: { zh: '极简石墨', code: 'GRAPHITE' },
  };
  const MASCOT_META = {
    classic: { unit: '01', zh: '经典大肥鱼', en: 'CLASSIC FISH' },
    'big-fish': { unit: '02', zh: '萌耳大肥鱼', en: 'PLUSH BIG FISH' },
    whale: { unit: '03', zh: '深海星鲸', en: 'STAR WHALE' },
    'sakura-cat': { unit: '04', zh: '樱花白猫', en: 'SAKURA CAT' },
    kitsune: { unit: '05', zh: '翠林茶狐', en: 'FOREST KITSUNE' },
    'cyber-fish': { unit: '06', zh: '星夜机娘鱼', en: 'CYBER FISH' },
  };
  const FONT_META = {
    system: { zh: '精密终端', code: 'SYS' },
    editorial: { zh: '书卷衬线', code: 'SERIF' },
    rounded: { zh: '圆润亲和', code: 'ROUND' },
    mono: { zh: '极客等宽', code: 'MONO' },
  };
  const LAYOUT_META = {
    minimal: { zh: '精简模式' },
    pure: { zh: '纯粹模式' },
    standard: { zh: '标准终端' },
  };

  const STUDIO_KEY = 'dsh-wp-studio-v2';
  const readStore = (k, list, fallback) => {
    try {
      const v = localStorage.getItem(k);
      return list.includes(v) ? v : fallback;
    } catch { return fallback; }
  };
  const saveStore = (k, v) => { try { localStorage.setItem(k, String(v)); } catch {} };
  const loadStudioMap = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(STUDIO_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  };
  let studioOverrides = loadStudioMap();
  const persistStudioMap = () => {
    try { localStorage.setItem(STUDIO_KEY, JSON.stringify(studioOverrides)); } catch {}
  };

  // 记录 Wallpaper Engine 各属性最近一次下发值与首次初始化状态：
  // 解决“在右下角 STUDIO 面板修改后，重启 Wallpaper Engine 被初始属性快照冲回默认”的问题，
  // 同时保证用户在 Wallpaper Engine 右侧属性面板主动修改时依然立刻接管生效。
  const lastWeValues = Object.create(null);
  const weSeenKeys = new Set();

  const setStudioOverride = (key, value, baseKey = key) => {
    studioOverrides[key] = {
      value,
      weBase: Object.hasOwn(lastWeValues, baseKey) ? lastWeValues[baseKey] : null,
    };
    persistStudioMap();
  };
  const clearStudioOverride = (key) => {
    if (Object.hasOwn(studioOverrides, key)) {
      delete studioOverrides[key];
      persistStudioMap();
    }
  };
  const shouldAdoptWeProp = (key, incoming, overrideKey = key) => {
    const isLiveChange = weSeenKeys.has(key);
    weSeenKeys.add(key);
    lastWeValues[key] = incoming;
    if (isLiveChange) {
      clearStudioOverride(overrideKey);
      return true;
    }
    const ov = studioOverrides[overrideKey];
    if (!ov) return true;
    if (ov.weBase === null || ov.weBase === incoming) {
      if (ov.weBase === null) {
        ov.weBase = incoming;
        persistStudioMap();
      }
      return false;
    }
    clearStudioOverride(overrideKey);
    return true;
  };

  let theme = 'schedule';
  let layoutMode = LAYOUT_LIST.includes(studioOverrides.layoutmode?.value)
    ? studioOverrides.layoutmode.value
    : readStore('dsh-wp-layout', LAYOUT_LIST, 'standard');
  let colorPreset = PRESET_LIST.includes(studioOverrides.colorpreset?.value)
    ? studioOverrides.colorpreset.value
    : readStore('dsh-wp-preset', PRESET_LIST, 'ocean');
  let mascotStyle = MASCOT_LIST.includes(studioOverrides.mascotstyle?.value)
    ? studioOverrides.mascotstyle.value
    : readStore('dsh-wp-mascot', MASCOT_LIST, 'classic');
  let fontPreset = FONT_LIST.includes(studioOverrides.fontpreset?.value)
    ? studioOverrides.fontpreset.value
    : readStore('dsh-wp-font', FONT_LIST, 'system');
  let mascotScale = (() => {
    const ov = Number(studioOverrides.charactersize?.value);
    if (Number.isFinite(ov) && ov >= 50 && ov <= 120) return Math.round(ov);
    try {
      const n = Number(localStorage.getItem('dsh-wp-scale'));
      return Number.isFinite(n) && n >= 50 && n <= 120 ? Math.round(n) : 100;
    } catch { return 100; }
  })();
  let motion = true;
  let paused = false;
  let manualScheme = ['light', 'dark'].includes(studioOverrides.scheme?.value)
    ? studioOverrides.scheme.value
    : null;
  let manualBaseline = null;

  // 独立浏览器预览默认 0（完全跟随屏幕原生 VSync，杜绝 60Hz 抖动掉帧）；Wallpaper Engine 传入上限时自动服从。
  window.wallpaperFPS = 0;
  window.wallpaperAudioSensitivity = 1;
  window.wallpaperAudioEnergy = 0;

  // 接管壁纸内部动效开关（供 mascot.js / water.js 共享）：
  // 仅服从 Wallpaper Engine 的「启用动画」属性与暂停态，不受 Windows 11「辅助功能 → 视觉效果 → 动画效果」关闭影响。
  const motionListeners = new Set();
  let lastMotionReduced = null;
  window.launcherMotion = Object.freeze({
    reduced: () => !motion || paused,
    onReduceChange(fn) {
      if (typeof fn !== 'function') return () => {};
      motionListeners.add(fn);
      return () => motionListeners.delete(fn);
    },
  });

  const syncMotion = () => {
    const nextReduced = !motion || paused;
    root.classList.toggle('reduce-motion', nextReduced);
    root.classList.toggle('wallpaper-paused', paused);
    root.classList.toggle('wallpaper-hidden', document.hidden);
    if (nextReduced !== lastMotionReduced) {
      lastMotionReduced = nextReduced;
      for (const fn of [...motionListeners]) {
        try { fn(nextReduced); } catch {}
      }
    }
  };

  const baseScheme = () => {
    let scheme = theme;
    if (theme === 'schedule') {
      const hour = new Date().getHours();
      scheme = hour >= 7 && hour < 19 ? 'light' : 'dark';
    } else if (theme === 'system') {
      scheme = systemDark.matches ? 'dark' : 'light';
    }
    return scheme;
  };

  const syncTheme = () => {
    const base = baseScheme();
    if (manualScheme && manualBaseline === null) manualBaseline = base;
    if (manualScheme && base !== manualBaseline) {
      manualScheme = null;
      manualBaseline = null;
      clearStudioOverride('scheme');
    }
    const scheme = manualScheme || base;
    if (root.dataset.colorScheme !== scheme) root.dataset.colorScheme = scheme;
    const button = document.getElementById('toggleTheme');
    if (button) {
      button.setAttribute('aria-pressed', String(scheme === 'dark'));
      button.title = scheme === 'dark' ? '切换到白天模式' : '切换到夜间模式';
    }
    const studioThemeBtn = document.getElementById('studioToggleTheme');
    if (studioThemeBtn) {
      studioThemeBtn.textContent = scheme === 'dark' ? '切浅色 ☀' : '切深色 ☾';
      studioThemeBtn.setAttribute('aria-pressed', String(scheme === 'dark'));
    }
  };

  const syncAppearance = () => {
    if (root.dataset.layoutMode !== layoutMode) root.dataset.layoutMode = layoutMode;
    if (root.dataset.themePreset !== colorPreset) root.dataset.themePreset = colorPreset;
    if (root.dataset.fontPreset !== fontPreset) root.dataset.fontPreset = fontPreset;
    if (root.dataset.mascotStyle !== mascotStyle) root.dataset.mascotStyle = mascotStyle;
    root.style.setProperty('--mascot-scale', String(mascotScale / 100));

    const pm = PRESET_META[colorPreset] || PRESET_META.ocean;
    const mm = MASCOT_META[mascotStyle] || MASCOT_META.classic;
    const fm = FONT_META[fontPreset] || FONT_META.system;
    const lm = LAYOUT_META[layoutMode] || LAYOUT_META.standard;

    const setText = (id, text) => { const el = document.getElementById(id); if (el && el.textContent !== text) el.textContent = text; };
    setText('headerTelemetry', `${pm.code} · ${fm.code}`);
    setText('heroPresetChip', pm.zh);
    setText('companionCode', `UNIT ${mm.unit} // ONLINE`);
    setText('companionName', `${mm.zh} · ${mm.en}`);
    setText('workspaceCode', `DSH / ${mm.unit}`);
    setText('bootSummary', `${pm.code} // ${mm.zh} // ${fm.zh}`);
    setText('studioLayoutName', lm.zh);
    setText('studioThemeName', pm.zh);
    setText('studioMascotName', mm.zh);
    setText('studioFontName', fm.zh);
    setText('studioScaleVal', `${mascotScale}%`);

    const scaleInput = document.getElementById('studioScale');
    if (scaleInput && Number(scaleInput.value) !== mascotScale) scaleInput.value = String(mascotScale);

    for (const btn of document.querySelectorAll('[data-layout]')) {
      btn.classList.toggle('is-active', btn.dataset.layout === layoutMode);
    }

    for (const btn of document.querySelectorAll('[data-preset]')) {
      btn.classList.toggle('is-active', btn.dataset.preset === colorPreset);
    }
    for (const btn of document.querySelectorAll('[data-mascot]')) {
      btn.classList.toggle('is-active', btn.dataset.mascot === mascotStyle);
    }
    for (const btn of document.querySelectorAll('[data-font]')) {
      btn.classList.toggle('is-active', btn.dataset.font === fontPreset);
    }

    if (globalThis.launcherMascot?.setStyle && globalThis.launcherMascot.getStyle() !== mascotStyle) {
      globalThis.launcherMascot.setStyle(mascotStyle);
    }
  };

  // ---- 精密时钟：逐位数字翻动动画 + 60 秒进度轨 + 天文秒轨游标 ----
  const setDigit = (id, ch) => {
    const el = document.getElementById(id);
    if (!el || el.textContent === ch) return;
    const hadVal = el.textContent !== '-' && el.textContent !== '';
    el.textContent = ch;
    if (hadVal && motion && !paused && !document.hidden) {
      el.classList.remove('is-tick');
      void el.offsetWidth;
      el.classList.add('is-tick');
    }
  };

  let lastMinuteKey = '';
  const syncClock = () => {
    const clock = document.getElementById('clockTime');
    if (!clock) return;
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const sec = now.getSeconds();
    const minuteKey = `${hours}:${minutes}`;

    if (minuteKey !== lastMinuteKey) {
      lastMinuteKey = minuteKey;
      setDigit('clockH0', hours[0]);
      setDigit('clockH1', hours[1]);
      setDigit('clockM0', minutes[0]);
      setDigit('clockM1', minutes[1]);
      clock.dateTime = minuteKey;

      const date = document.getElementById('clockDate');
      const weekday = document.getElementById('clockWeekday');
      const timezone = document.getElementById('clockTimezone');
      if (date) date.textContent = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
      if (weekday) weekday.textContent = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()];
      if (timezone) {
        const offset = -now.getTimezoneOffset();
        timezone.textContent = `${offset >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
      }
      // 整分钟同步一次昼夜时段，避免跳过 07:00 / 19:00 分界。
      syncTheme();
    }

    const secVal = document.getElementById('clockSecVal');
    if (secVal) secVal.textContent = String(sec).padStart(2, '0');
    const fill = document.getElementById('secondsFill');
    if (fill) {
      const ratio = (sec + 1) / 60;
      fill.style.transition = sec === 0 ? 'none' : '';
      fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
    const secHand = document.getElementById('orbitSecHand');
    if (secHand) {
      const deg = (sec / 60) * 360;
      secHand.style.transform = `rotate(${deg}deg)`;
    }
  };

  let clockTimer = 0;
  const scheduleClock = () => {
    clearTimeout(clockTimer);
    if (paused || document.hidden) return;
    const hideSec = root.classList.contains('hide-seconds') || !motion;
    const interval = hideSec ? (60_000 - Date.now() % 60_000 + 25) : (1000 - Date.now() % 1000 + 18);
    clockTimer = setTimeout(() => {
      if (!paused && !document.hidden) syncClock();
      scheduleClock();
    }, interval);
  };

  const refresh = () => {
    syncTheme();
    syncAppearance();
    syncClock();
    scheduleClock();
  };

  // 允许快速定制面板与外部脚本切换预设（持久化并在重启后保留；Wallpaper Engine 侧边栏主动改动时自动接管）
  window.dshWallpaper = Object.freeze({
    setLayout(next) {
      if (!LAYOUT_LIST.includes(next)) return;
      layoutMode = next;
      saveStore('dsh-wp-layout', next);
      setStudioOverride('layoutmode', next);
      syncAppearance();
    },
    setPreset(next) {
      if (!PRESET_LIST.includes(next)) return;
      colorPreset = next;
      saveStore('dsh-wp-preset', next);
      setStudioOverride('colorpreset', next);
      syncAppearance();
    },
    setMascot(next) {
      if (!MASCOT_LIST.includes(next)) return;
      mascotStyle = next;
      saveStore('dsh-wp-mascot', next);
      setStudioOverride('mascotstyle', next);
      syncAppearance();
    },
    setFont(next) {
      if (!FONT_LIST.includes(next)) return;
      fontPreset = next;
      saveStore('dsh-wp-font', next);
      setStudioOverride('fontpreset', next);
      syncAppearance();
    },
    setScale(next) {
      const clamped = Math.round(Math.max(50, Math.min(120, Number(next) || 100)));
      mascotScale = clamped;
      saveStore('dsh-wp-scale', clamped);
      setStudioOverride('charactersize', clamped);
      syncAppearance();
    },
  });

  systemDark.addEventListener('change', syncTheme);

  document.addEventListener('DOMContentLoaded', () => {
    refresh();

    const flipScheme = () => {
      const next = root.dataset.colorScheme === 'dark' ? 'light' : 'dark';
      manualBaseline = baseScheme();
      manualScheme = next;
      setStudioOverride('scheme', next, 'theme');
      syncTheme();
    };
    document.getElementById('toggleTheme')?.addEventListener('click', flipScheme);
    document.getElementById('studioToggleTheme')?.addEventListener('click', flipScheme);

    const dock = document.getElementById('studioDock');
    const toggleStudioBtn = document.getElementById('toggleStudio');
    const setDockOpen = (open) => {
      if (!dock || !toggleStudioBtn) return;
      dock.hidden = !open;
      toggleStudioBtn.setAttribute('aria-expanded', String(open));
      root.classList.toggle('studio-open', open);
    };
    toggleStudioBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      setDockOpen(dock.hidden);
    });
    document.getElementById('closeStudio')?.addEventListener('click', () => setDockOpen(false));
    document.addEventListener('pointerdown', (e) => {
      if (dock && !dock.hidden && !dock.contains(e.target) && e.target !== toggleStudioBtn) {
        setDockOpen(false);
      }
    });

    for (const btn of document.querySelectorAll('[data-layout]')) {
      btn.addEventListener('click', () => window.dshWallpaper.setLayout(btn.dataset.layout));
    }

    for (const btn of document.querySelectorAll('[data-preset]')) {
      btn.addEventListener('click', () => window.dshWallpaper.setPreset(btn.dataset.preset));
    }
    for (const btn of document.querySelectorAll('[data-mascot]')) {
      btn.addEventListener('click', () => window.dshWallpaper.setMascot(btn.dataset.mascot));
    }
    for (const btn of document.querySelectorAll('[data-font]')) {
      btn.addEventListener('click', () => window.dshWallpaper.setFont(btn.dataset.font));
    }
    document.getElementById('studioScale')?.addEventListener('input', (e) => {
      window.dshWallpaper.setScale(e.target.value);
    });
  });

  document.addEventListener('visibilitychange', () => {
    syncMotion();
    if (!document.hidden) refresh();
    else clearTimeout(clockTimer);
  });

  // 在脚本加载时注册，保证 Wallpaper Engine 的首批属性零遗漏。
  window.wallpaperPropertyListener = {
    applyUserProperties(properties) {
      if (properties.layoutmode && LAYOUT_LIST.includes(properties.layoutmode.value)) {
        if (shouldAdoptWeProp('layoutmode', properties.layoutmode.value)) {
          layoutMode = properties.layoutmode.value;
          saveStore('dsh-wp-layout', layoutMode);
          syncAppearance();
        }
      }
      if (properties.theme && ['schedule', 'light', 'dark', 'system'].includes(properties.theme.value)) {
        const nextTheme = properties.theme.value;
        const adoptTheme = shouldAdoptWeProp('theme', nextTheme, 'scheme');
        theme = nextTheme;
        if (adoptTheme) {
          manualScheme = null;
          manualBaseline = null;
        }
        syncTheme();
      }
      if (properties.colorpreset && PRESET_LIST.includes(properties.colorpreset.value)) {
        if (shouldAdoptWeProp('colorpreset', properties.colorpreset.value)) {
          colorPreset = properties.colorpreset.value;
          saveStore('dsh-wp-preset', colorPreset);
          syncAppearance();
        }
      }
      if (properties.mascotstyle && MASCOT_LIST.includes(properties.mascotstyle.value)) {
        if (shouldAdoptWeProp('mascotstyle', properties.mascotstyle.value)) {
          mascotStyle = properties.mascotstyle.value;
          saveStore('dsh-wp-mascot', mascotStyle);
          syncAppearance();
        }
      }
      if (properties.fontpreset && FONT_LIST.includes(properties.fontpreset.value)) {
        if (shouldAdoptWeProp('fontpreset', properties.fontpreset.value)) {
          fontPreset = properties.fontpreset.value;
          saveStore('dsh-wp-font', fontPreset);
          syncAppearance();
        }
      }
      if (properties.motion) {
        motion = properties.motion.value === true;
        syncMotion();
        scheduleClock();
      }
      if (properties.showambient) root.classList.toggle('hide-ambient', properties.showambient.value === false);
      if (properties.showlogo) root.classList.toggle('hide-logo', properties.showlogo.value === false);
      if (properties.showclock) root.classList.toggle('hide-clock', properties.showclock.value === false);
      if (properties.showseconds) {
        root.classList.toggle('hide-seconds', properties.showseconds.value === false);
        scheduleClock();
      }
      if (properties.showspectrum) root.classList.toggle('hide-spectrum', properties.showspectrum.value === false);
      if (properties.showintro) root.classList.toggle('skip-intro', properties.showintro.value === false);
      if (properties.showdock) root.classList.toggle('hide-dock', properties.showdock.value === false);
      if (properties.audiosensitivity) {
        const value = Number(properties.audiosensitivity.value);
        if (Number.isFinite(value)) window.wallpaperAudioSensitivity = Math.max(50, Math.min(200, value)) / 100;
      }
      if (properties.charactersize) {
        const size = Number(properties.charactersize.value);
        if (Number.isFinite(size)) {
          const clamped = Math.round(Math.max(50, Math.min(120, size)));
          if (shouldAdoptWeProp('charactersize', clamped)) {
            mascotScale = clamped;
            saveStore('dsh-wp-scale', mascotScale);
            syncAppearance();
          }
        }
      }
    },
    applyGeneralProperties(properties) {
      const fps = Number(properties.fps);
      if (Number.isFinite(fps) && fps > 0) window.wallpaperFPS = Math.max(1, Math.min(60, fps));
    },
    setPaused(value) {
      paused = value === true;
      syncMotion();
      if (!paused) refresh();
      else clearTimeout(clockTimer);
    },
  };

  syncMotion();
  syncTheme();
  syncAppearance();
})();
