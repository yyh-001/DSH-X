(() => {
  // 主题氛围微光粒子 + 轻柔 3D 指针景深视差（纯 Canvas 2D 低功耗合成，休眠/暂停 0 CPU）
  const root = document.documentElement;
  const canvas = document.getElementById('ambientCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return;

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let width = 0, height = 0, dpr = 1;
  let frame = 0, last = 0, elapsed = 0;

  // 鼠标景深视差目标与临界阻尼平滑值（脏检查写入 :root，静止时 0 全树样式重算）
  let targetPx = 0, targetPy = 0, curPx = 0, curPy = 0;
  let writtenPx = NaN, writtenPy = NaN;

  const COUNT = 34;
  const particles = Array.from({ length: COUNT }, (_, i) => ({
    x: Math.random(),
    y: Math.random(),
    z: 0.35 + Math.random() * 0.85,
    size: 1.8 + Math.random() * 3.8,
    phase: Math.random() * Math.PI * 2,
    speed: 0.008 + Math.random() * 0.016,
    drift: (Math.random() - 0.5) * 0.014,
    rot: Math.random() * Math.PI * 2,
    spin: (Math.random() - 0.5) * 0.9,
    seed: i,
  }));

  const THEME_PARTICLES = {
    ocean: { kind: 'bubble', light: '47,102,223', dark: '140,192,255', dirY: -1 },
    amber: { kind: 'mote', light: '186,102,18', dark: '245,198,125', dirY: -0.45 },
    forest: { kind: 'firefly', light: '29,127,87', dark: '110,231,183', dirY: -0.65 },
    violet: { kind: 'star', light: '109,74,255', dark: '196,176,255', dirY: -0.4 },
    sakura: { kind: 'petal', light: '218,88,132', dark: '248,168,196', dirY: 1 },
    graphite: { kind: 'dot', light: '55,65,81', dark: '203,213,225', dirY: -0.35 },
  };

  const active = () => !document.hidden
    && !reduced.matches
    && !root.classList.contains('reduce-motion')
    && !root.classList.contains('wallpaper-paused')
    && !root.classList.contains('hide-ambient');

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function drawStar(x, y, r, rot) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.45);
    ctx.quadraticCurveTo(0, 0, r * 1.45, 0);
    ctx.quadraticCurveTo(0, 0, 0, r * 1.45);
    ctx.quadraticCurveTo(0, 0, -r * 1.45, 0);
    ctx.quadraticCurveTo(0, 0, 0, -r * 1.45);
    ctx.fill();
    ctx.restore();
  }

  function drawPetal(x, y, r, rot) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.ellipse(0, 0, r * 1.55, r * 0.78, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function render(dt) {
    elapsed += dt;
    const preset = root.dataset.themePreset || 'ocean';
    const dark = root.dataset.colorScheme === 'dark';
    const cfg = THEME_PARTICLES[preset] || THEME_PARTICLES.ocean;
    const rgb = dark ? cfg.dark : cfg.light;
    const audio = Math.max(0, Math.min(1, Number(window.wallpaperAudioEnergy) || 0));

    // 平滑指针深度视差（±11px 轻柔纵深，仅变化超过 0.03px 时更新 :root 变量，消除空闲全树重算）
    const smooth = 1 - Math.exp(-dt * 4.5);
    curPx += (targetPx - curPx) * smooth;
    curPy += (targetPy - curPy) * smooth;
    if (Math.abs(targetPx - curPx) < 0.02) curPx = targetPx;
    if (Math.abs(targetPy - curPy) < 0.02) curPy = targetPy;
    if (Number.isNaN(writtenPx) || Math.abs(curPx - writtenPx) >= 0.03) {
      writtenPx = curPx;
      root.style.setProperty('--px', `${curPx.toFixed(2)}px`);
    }
    if (Number.isNaN(writtenPy) || Math.abs(curPy - writtenPy) >= 0.03) {
      writtenPy = curPy;
      root.style.setProperty('--py', `${curPy.toFixed(2)}px`);
    }

    ctx.clearRect(0, 0, width, height);

    const boost = 1 + audio * 1.5;
    for (const p of particles) {
      p.y += cfg.dirY * p.speed * p.z * dt * boost;
      p.x += (p.drift + Math.sin(elapsed * 0.55 + p.phase) * 0.008) * p.z * dt * boost;
      p.rot += p.spin * dt;

      if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
      if (p.y > 1.05) { p.y = -0.05; p.x = Math.random(); }
      if (p.x < -0.05) p.x = 1.05;
      if (p.x > 1.05) p.x = -0.05;

      const px = p.x * width + curPx * p.z * 1.3;
      const py = p.y * height + curPy * p.z * 1.3;
      const twinkle = 0.45 + 0.55 * Math.sin(elapsed * (1.2 + p.z) + p.phase);
      const baseAlpha = dark ? 0.34 : 0.28;
      const alpha = Math.min(0.85, baseAlpha * p.z * twinkle * (1 + audio * 0.65));
      const radius = p.size * p.z * (1 + audio * 0.22);

      ctx.fillStyle = `rgba(${rgb},${alpha.toFixed(3)})`;
      if (cfg.kind === 'petal') {
        drawPetal(px, py, radius * 1.1, p.rot);
      } else if (cfg.kind === 'star') {
        drawStar(px, py, radius * 1.15, p.rot * 0.4);
      } else if (cfg.kind === 'bubble') {
        ctx.beginPath();
        ctx.arc(px, py, radius * 1.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = `rgba(${rgb},${Math.min(0.6, alpha * 1.4).toFixed(3)})`;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      } else if (cfg.kind === 'firefly') {
        const g = ctx.createRadialGradient(px, py, 0, px, py, radius * 2.8);
        g.addColorStop(0, `rgba(${rgb},${Math.min(0.85, alpha * 1.6).toFixed(3)})`);
        g.addColorStop(1, `rgba(${rgb},0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, radius * 2.8, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function tick(now) {
    if (!active()) { frame = 0; return; }
    const targetFps = Number(window.wallpaperFPS) || 0;
    if (targetFps > 0 && last) {
      const minInterval = targetFps >= 58 ? 1000 / targetFps - 3.5 : 1000 / targetFps - 2.2;
      if (now - last < minInterval) {
        frame = requestAnimationFrame(tick);
        return;
      }
    }
    const dt = last ? Math.min((now - last) / 1000, 0.05) : 1 / 60;
    last = now;
    render(dt);
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
    if (active()) {
      frame = requestAnimationFrame(tick);
    } else {
      ctx.clearRect(0, 0, width, height);
      curPx = curPy = writtenPx = writtenPy = 0;
      root.style.setProperty('--px', '0px');
      root.style.setProperty('--py', '0px');
    }
  }

  window.addEventListener('pointermove', (e) => {
    if (!active() || e.pointerType === 'touch') return;
    targetPx = ((e.clientX / Math.max(1, width)) - 0.5) * 20;
    targetPy = ((e.clientY / Math.max(1, height)) - 0.5) * 14;
  }, { passive: true });
  window.addEventListener('blur', () => { targetPx = 0; targetPy = 0; });
  window.addEventListener('resize', resize, { passive: true });
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
  new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['class'] });

  resize();
  sync();
})();
