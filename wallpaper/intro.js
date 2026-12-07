(() => {
  const root = document.documentElement;
  const screen = document.getElementById('bootScreen');
  const percentEl = document.getElementById('bootPercent');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let leavingTimer = 0, finishTimer = 0, pctFrame = 0;

  const allowed = () => !reduced.matches
    && !root.classList.contains('reduce-motion')
    && !root.classList.contains('skip-intro');

  const enterDesktop = () => {
    if (!root.classList.contains('terminal-ready')) root.classList.add('terminal-ready');
  };

  const stopCounter = () => {
    if (pctFrame) { cancelAnimationFrame(pctFrame); pctFrame = 0; }
  };

  const finish = (enter = true) => {
    clearTimeout(leavingTimer);
    clearTimeout(finishTimer);
    stopCounter();
    if (root.classList.contains('booting')) root.classList.remove('booting');
    screen.hidden = true;
    screen.classList.remove('is-leaving');
    if (enter) enterDesktop();
  };

  const runCounter = (durationMs) => {
    stopCounter();
    if (!percentEl) return;
    const started = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - started) / durationMs);
      // 先快后稳的电影感读数曲线
      const eased = 1 - Math.pow(1 - p, 2.6);
      percentEl.textContent = `${String(Math.round(eased * 100)).padStart(2, '0')}%`;
      if (p < 1) pctFrame = requestAnimationFrame(step);
      else pctFrame = 0;
    };
    percentEl.textContent = '00%';
    pctFrame = requestAnimationFrame(step);
  };

  window.replayWallpaperIntro = () => {
    finish(false);
    if (!allowed()) { enterDesktop(); return; }
    if (root.classList.contains('terminal-ready')) root.classList.remove('terminal-ready');
    screen.hidden = false;
    void screen.offsetWidth;
    root.classList.add('booting');
    runCounter(2050);

    leavingTimer = setTimeout(() => {
      screen.classList.add('is-leaving');
      // 幕帘开始分开 180ms 后启动桌面编排入场，衔接丝滑无黑屏断层
      finishTimer = setTimeout(() => {
        enterDesktop();
        setTimeout(() => {
          if (root.classList.contains('booting')) root.classList.remove('booting');
          screen.hidden = true;
          screen.classList.remove('is-leaving');
        }, 420);
      }, 180);
    }, 2200);
  };

  document.getElementById('replayIntro')?.addEventListener('click', window.replayWallpaperIntro);
  document.getElementById('skipIntro')?.addEventListener('click', () => finish());
  reduced.addEventListener('change', () => { if (!allowed()) finish(); });
  new MutationObserver(() => { if (!allowed()) finish(); }).observe(root, { attributes: true, attributeFilter: ['class'] });

  window.replayWallpaperIntro();
})();
