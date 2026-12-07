(() => {
  const root = document.documentElement;
  const host = document.querySelector('.music-spectrum');
  if (!host) return;
  const container = host.querySelector('.spectrum-bars');
  const status = host.querySelector('.spectrum-status');
  const liveTag = document.getElementById('audioLiveTag');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const BANDS = 32;
  const cols = Array.from({ length: BANDS }, () => {
    const col = document.createElement('div');
    col.className = 'spectrum-col';
    const bar = document.createElement('span');
    bar.className = 'spectrum-bar';
    const peak = document.createElement('i');
    peak.className = 'spectrum-peak';
    col.append(bar, peak);
    container.append(col);
    return { bar, peak };
  });

  const levels = new Float32Array(BANDS);
  const peaks = new Float32Array(BANDS);
  const peakVel = new Float32Array(BANDS);
  let lastSignal = -Infinity;
  let signalTimer = 0;
  let demoTimer = 0;
  let demoPhase = 0;

  const enabled = () => !document.hidden
    && !reduced.matches
    && !root.classList.contains('reduce-motion')
    && !root.classList.contains('wallpaper-paused')
    && !root.classList.contains('hide-spectrum');

  const quiet = () => {
    levels.fill(0);
    peaks.fill(0);
    peakVel.fill(0);
    window.wallpaperAudioEnergy = 0;
    root.style.setProperty('--audio-pulse', '0');
    for (const c of cols) {
      c.bar.style.transform = 'scaleY(.035)';
      c.peak.style.transform = 'translate3d(0,0,0)';
      c.peak.style.opacity = '0';
    }
    status.textContent = '等待音乐';
    if (liveTag) liveTag.textContent = 'STANDBY';
    host.dataset.active = 'false';
  };

  const reset = () => {
    clearTimeout(signalTimer);
    signalTimer = 0;
    quiet();
  };

  function receive(samples) {
    if (!enabled() || !samples || samples.length < 128) return;
    const safe = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
    const height = container.clientHeight || 88;
    let peakAll = 0;
    let bassSum = 0;

    for (let i = 0; i < BANDS; i++) {
      // 左右声道同频段合并（低频到高频），避免两半重复出现低音峰。
      const index = i * 2;
      const amplitude = (safe(samples[index]) + safe(samples[index + 1])
        + safe(samples[index + 64]) + safe(samples[index + 65])) / 4;
      peakAll = Math.max(peakAll, amplitude);
      if (i < 6) bassSum += amplitude;

      const target = Math.min(1, Math.sqrt(amplitude) * (window.wallpaperAudioSensitivity || 1));
      levels[i] += (target - levels[i]) * (target > levels[i] ? 0.68 : 0.24);
      const val = Math.max(0.035, levels[i]);

      // 重力自由落体峰值保持帽：冲顶即挂住，随后加速平滑回落
      if (val >= peaks[i]) {
        peaks[i] = val;
        peakVel[i] = 0;
      } else {
        peakVel[i] += 0.0042;
        peaks[i] = Math.max(val, peaks[i] - peakVel[i]);
      }

      cols[i].bar.style.transform = `scaleY(${val.toFixed(4)})`;
      const peakY = -Math.max(2, peaks[i] * (height - 4));
      cols[i].peak.style.transform = `translate3d(0,${peakY.toFixed(1)}px,0)`;
      cols[i].peak.style.opacity = peaks[i] > 0.055 ? '0.82' : '0';
    }

    const bass = Math.min(1, Math.sqrt(bassSum / 6) * (window.wallpaperAudioSensitivity || 1));
    window.wallpaperAudioEnergy = bass;
    root.style.setProperty('--audio-pulse', bass.toFixed(3));

    if (peakAll > 0.003) lastSignal = performance.now();
    const isActive = peakAll > 0.003 || performance.now() - lastSignal < 600;
    status.textContent = isActive ? '随音乐律动' : '等待音乐';
    if (liveTag) liveTag.textContent = isActive ? 'LIVE SIGNAL' : 'STANDBY';
    host.dataset.active = String(isActive);

    clearTimeout(signalTimer);
    signalTimer = setTimeout(reset, 750);
  }

  // 仅用于浏览器开发预览测试（默认完全静止；按键盘 M 可开关演示音频流）
  const togglePreviewAudio = () => {
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = 0;
      reset();
      return;
    }
    const buf = new Float32Array(128);
    demoTimer = setInterval(() => {
      if (!enabled()) return;
      demoPhase += 0.16;
      const kick = Math.pow(Math.max(0, Math.sin(demoPhase * 1.4)), 6) * 0.72;
      for (let i = 0; i < 64; i++) {
        const env = Math.exp(-i / 22);
        const wave = 0.08 + 0.32 * env * (0.5 + 0.5 * Math.sin(demoPhase * 2.1 + i * 0.28)) + (i < 10 ? kick * 0.65 : 0);
        const v = Math.min(1, Math.max(0, wave + Math.sin(demoPhase * 3.7 + i) * 0.06));
        buf[i] = v;
        buf[i + 64] = v;
      }
      receive(buf);
    }, 33);
  };
  window.addEventListener('keydown', (e) => {
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.altKey && !e.metaKey && !/INPUT|TEXTAREA/.test(e.target?.tagName || '')) {
      togglePreviewAudio();
    }
  });

  new MutationObserver(() => { if (!enabled()) reset(); }).observe(root, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); });
  reduced.addEventListener('change', () => { if (reduced.matches) reset(); });
  quiet();

  if (typeof window.wallpaperRegisterAudioListener === 'function') {
    window.wallpaperRegisterAudioListener(receive);
  }
})();
