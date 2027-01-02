(() => {
  const doc = document;
  const root = doc.documentElement;
  const scriptSrc = doc.currentScript?.src || (typeof location !== 'undefined' ? location.href : 'http://localhost/mascot.js');
  const assetRoot = new URL('./mascot/', scriptSrc);

  // 看板娘样式注册表：classic 保留原版 v8/v9 双耳分层骨骼，其余使用 WebP 或 SVG 立绘；
  // 全部动态层（角色位图、腮红、视线、圆角胶囊眼、几何上睑裁切与笑眼/睡眼矢量弧容器）均由 HTML GPU 合成层驱动，
  // 运行期仅更新 CSS transform / opacity，实现 Blink 逐帧 0 Layout、0 位图重绘的丝滑 60fps 表现。
  const STYLE_IDS = Object.freeze(['classic', 'big-fish', 'whale', 'sakura-cat', 'kitsune', 'cyber-fish', 'amber-daisy', 'star-cat', 'snow-dragon']);
  const DEFAULT_STYLE = 'classic';
  const VIEWBOX = 1254;
  const CLASSIC_LIGHT_FILES = Object.freeze(['head-v8.webp', 'tuft-v8.webp', 'bow-v8.webp', 'ear-v8.webp']);
  const CLASSIC_DARK_FILES = Object.freeze(['head-v9.webp', 'tuft-v9.webp', 'bow-v9.webp', 'ear-v9.webp']);
  const CLASSIC_FILES = Object.freeze([...CLASSIC_LIGHT_FILES, ...CLASSIC_DARK_FILES]);

  // 三款 SVG 按茶狐的眼位绘制，共用同一套定位和缩略图裁框。
  const KITSUNE_GEOMETRY = {
    imageBox: { x: -205, y: -30, width: 1465, height: 1465 },
    headPivot: { x: 395, y: 1385 },
    leftEye: { x: 224, y: 916, rx: 48, ry: 84, rot: 13 },
    rightEye: { x: 588, y: 998, rx: 47, ry: 82, rot: 13 },
    blushLeft: { x: 96, y: 1082, rx: 78, ry: 48, rot: 13 },
    blushRight: { x: 566, y: 1170, rx: 80, ry: 50, rot: 13 },
    blushBase: 0,
    thumbViewBox: '-239 3 1496 1458',
  };

  const STYLES = {
    classic: {
      id: 'classic',
      kind: 'layered',
      files: CLASSIC_FILES,
      headPivot: { x: 440, y: 1385 },
      // 与桌面图标 icon.png 完全一致的经典圆角胶囊眼比例与 19° 歪头倾角。
      leftEye: { x: 246, y: 830, rx: 52, ry: 90, rot: 19 },
      rightEye: { x: 671, y: 978, rx: 50, ry: 87, rot: 19 },
      blushLeft: { x: 76, y: 976, rx: 92, ry: 56, rot: 19 },
      blushRight: { x: 690, y: 1138, rx: 88, ry: 54, rot: 19 },
      blushBase: 0,
      thumbViewBox: '-480 55 1790 1380',
      palette: {
        eyeTop: '#141a32',
        eyeBottom: '#232a47',
        blushColor: '#ff829e',
      },
      darkPalette: {
        eyeTop: '#151929',
        eyeBottom: '#252c44',
        blushColor: '#ff8ea8',
      },
    },
    'big-fish': {
      id: 'big-fish',
      kind: 'portrait',
      file: 'style-big-fish.webp',
      imageBox: { x: -155, y: -30, width: 1425, height: 1425 },
      headPivot: { x: 405, y: 1385 },
      leftEye: { x: 210, y: 920, rx: 48, ry: 85, rot: 12 },
      rightEye: { x: 581, y: 987, rx: 47, ry: 83, rot: 12 },
      blushLeft: { x: 112, y: 1068, rx: 78, ry: 48, rot: 12 },
      blushRight: { x: 572, y: 1138, rx: 80, ry: 50, rot: 12 },
      blushBase: 0,
      thumbViewBox: '-180 60 1440 1350',
      palette: {
        eyeTop: '#141a32',
        eyeBottom: '#232a47',
        blushColor: '#ff829e',
      },
    },
    whale: {
      id: 'whale',
      kind: 'portrait',
      file: 'style-whale.webp',
      imageBox: { x: -330, y: -155, width: 1580, height: 1580 },
      headPivot: { x: 405, y: 1390 },
      leftEye: { x: 236, y: 910, rx: 48, ry: 84, rot: 14 },
      rightEye: { x: 622, y: 1002, rx: 47, ry: 82, rot: 14 },
      blushLeft: { x: 106, y: 1070, rx: 78, ry: 48, rot: 14 },
      blushRight: { x: 612, y: 1152, rx: 80, ry: 50, rot: 14 },
      blushBase: 0,
      thumbViewBox: '-363 133 1608 1319',
      palette: {
        eyeTop: '#141a32',
        eyeBottom: '#232a47',
        blushColor: '#ff8aa8',
      },
    },
    'sakura-cat': {
      id: 'sakura-cat',
      kind: 'portrait',
      file: 'style-sakura-cat.webp',
      imageBox: { x: -230, y: -20, width: 1480, height: 1480 },
      headPivot: { x: 430, y: 1395 },
      leftEye: { x: 256, y: 908, rx: 48, ry: 84, rot: 13 },
      rightEye: { x: 628, y: 988, rx: 47, ry: 82, rot: 13 },
      blushLeft: { x: 122, y: 1085, rx: 78, ry: 48, rot: 13 },
      blushRight: { x: 616, y: 1158, rx: 80, ry: 50, rot: 13 },
      blushBase: 0,
      thumbViewBox: '-262 28 1508 1459',
      palette: {
        eyeTop: '#2a1826',
        eyeBottom: '#3c2436',
        blushColor: '#ff85ad',
      },
    },
    kitsune: {
      id: 'kitsune',
      kind: 'portrait',
      file: 'style-kitsune.webp',
      ...KITSUNE_GEOMETRY,
      palette: {
        eyeTop: '#2c1d19',
        eyeBottom: '#3d2822',
        blushColor: '#ff9682',
      },
    },
    'cyber-fish': {
      id: 'cyber-fish',
      kind: 'portrait',
      file: 'style-cyber-fish.webp',
      imageBox: { x: -215, y: 18, width: 1430, height: 1430 },
      headPivot: { x: 465, y: 1403 },
      leftEye: { x: 254, y: 926, rx: 48, ry: 84, rot: 13 },
      rightEye: { x: 676, y: 1014, rx: 47, ry: 82, rot: 13 },
      blushLeft: { x: 154, y: 1106, rx: 78, ry: 48, rot: 13 },
      blushRight: { x: 706, y: 1193, rx: 80, ry: 50, rot: 13 },
      blushBase: 0,
      thumbViewBox: '-249 24 1436 1450',
      palette: {
        eyeTop: '#141a32',
        eyeBottom: '#232a47',
        blushColor: '#ff80c4',
      },
    },
    'amber-daisy': {
      id: 'amber-daisy',
      kind: 'portrait',
      file: 'style-amber-daisy.svg',
      ...KITSUNE_GEOMETRY,
      palette: { eyeTop: '#3a1d10', eyeBottom: '#7a3c14', blushColor: '#ff9682' },
    },
    'star-cat': {
      id: 'star-cat',
      kind: 'portrait',
      file: 'style-star-cat.svg',
      ...KITSUNE_GEOMETRY,
      blushLeft: { x: 172, y: 1112, rx: 70, ry: 44, rot: 13 },
      palette: { eyeTop: '#33256b', eyeBottom: '#6a55c8', blushColor: '#ff8fc0' },
      rightEyePalette: { eyeTop: '#7a4208', eyeBottom: '#d98a1c' },
    },
    'snow-dragon': {
      id: 'snow-dragon',
      kind: 'portrait',
      file: 'style-snow-dragon.svg',
      ...KITSUNE_GEOMETRY,
      palette: { eyeTop: '#2e2550', eyeBottom: '#5a4a8c', blushColor: '#ff9ab8' },
    },
  };

  function deepFreeze(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    for (const val of Object.values(obj)) deepFreeze(val);
    return Object.freeze(obj);
  }
  const FROZEN_CONFIGS = deepFreeze(
    Object.fromEntries(STYLE_IDS.map((id) => [id, JSON.parse(JSON.stringify(STYLES[id]))]))
  );

  const normalizeStyle = (value) => (
    typeof value === 'string' && Object.hasOwn(STYLES, value) ? value : DEFAULT_STYLE
  );
  const readDocumentStyle = () => normalizeStyle(
    root?.dataset?.mascotStyle ?? root?.getAttribute?.('data-mascot-style')
  );
  const readColorScheme = () => (
    (root?.dataset?.colorScheme ?? root?.getAttribute?.('data-color-scheme')) === 'dark' ? 'dark' : 'light'
  );
  const fmt = (n) => (Math.abs(n) < 1e-3 ? '0' : String(Math.round(n * 100) / 100));
  const fmtDeg = (n) => (Math.abs(n) < 1e-4 ? '0' : String(Math.round(n * 1000) / 1000));
  const fmtScale = (n) => String(Math.round(n * 10000) / 10000);
  const pct = (u) => `${Math.round((u / VIEWBOX) * 100000) / 1000}%`;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const softClampShiftY = (raw, topSoft = -7.5, topMax = -11.5, botSoft = 18, botMax = 22) => {
    if (raw < topSoft) return topSoft - (topSoft - topMax) * Math.tanh((topSoft - raw) / 6.5);
    if (raw > botSoft) return botSoft + (botMax - botSoft) * Math.tanh((raw - botSoft) / 6.5);
    return raw;
  };

  // 幂等 DOM 属性写入：避免在静止态或减少动态模式下发出无意义的属性变更。
  function setAttr(el, name, value) {
    if (!el) return;
    const next = String(value);
    if (el.getAttribute(name) !== next) el.setAttribute(name, next);
  }
  function removeAttr(el, name) {
    if (!el) return;
    if (el.hasAttribute ? el.hasAttribute(name) : el.getAttribute(name) !== null) {
      el.removeAttribute(name);
    }
  }

  function resolvePalette(style) {
    if (style.darkPalette && readColorScheme() === 'dark') return style.darkPalette;
    return style.palette;
  }

  function eyeGradientCss(palette) {
    return `linear-gradient(160deg,${palette.eyeTop} 0%,${palette.eyeBottom} 100%)`;
  }

  function blushGradientCss(palette) {
    return `radial-gradient(closest-side,${palette.blushColor}cc 0%,${palette.blushColor}47 58%,${palette.blushColor}00 100%)`;
  }

  /** 计算单只圆角胶囊眼（stadium pill）、柔和上眼睑细弧与饱满软糯笑眼弧几何参数。 */
  function buildEyeGeometry(side, eye) {
    const rx = eye.rx;
    const ry = eye.ry;
    const lidHalf = rx * 1.06;
    const lidStroke = Math.max(16, Math.round(rx * 0.35));
    // 上眼睑细弧略宽于胶囊眼宽以形成眼皮轻覆余量，笔触比闭眼弧更纤细圆润
    const droopHalf = rx * 1.24;
    const droopStroke = Math.max(10, Math.round(rx * 0.22));
    const vbW = Math.ceil((droopHalf + lidStroke) * 2.2);
    const vbH = Math.ceil(ry * 2.2);
    return { side, rx, ry, lidHalf, lidStroke, droopHalf, droopStroke, vbW, vbH };
  }

  function boxStyle(x, y, width, height) {
    return `left:${pct(x)};top:${pct(y)};width:${pct(width)};height:${pct(height)}`;
  }

  /** 构造 GPU 合成层位图节点（HTML <img>，脱离 SVG 光栅重绘），classic 保持双耳分层骨骼，Krea 样式为单层。 */
  function buildGpuArtMarkup(style) {
    if (style.kind === 'layered') {
      // 只急切加载当前明暗主题的 4 张图层，另一套配色挂 loading="lazy"，切主题时再按需拉取解码
      const isDark = readColorScheme() === 'dark';
      const lightAttr = isDark ? ' loading="lazy" decoding="async"' : ' decoding="async"';
      const darkAttr = isDark ? ' decoding="async"' : ' loading="lazy" decoding="async"';
      return `
        <div class="mascot-layer" data-part="ear" style="transform-origin:${pct(990)} ${pct(920)}">
          <img class="mascot-art mascot-light-layer" src="${assetRoot}ear-v8.webp" style="${boxStyle(871, 843, 413, 368)}" alt="" draggable="false"${lightAttr}/>
          <img class="mascot-art mascot-dark-layer" src="${assetRoot}ear-v9.webp" style="${boxStyle(871, 843, 413, 368)}" alt="" draggable="false"${darkAttr}/>
        </div>
        <div class="mascot-layer" data-part="ear-left" style="transform-origin:${pct(-135)} ${pct(560)}">
          <img class="mascot-art mascot-light-layer" src="${assetRoot}ear-v8.webp" style="${boxStyle(-441.5, 451, 413, 368)};transform:rotate(20deg) scaleX(-1)" alt="" draggable="false"${lightAttr}/>
          <img class="mascot-art mascot-dark-layer" src="${assetRoot}ear-v9.webp" style="${boxStyle(-441.5, 451, 413, 368)};transform:rotate(20deg) scaleX(-1)" alt="" draggable="false"${darkAttr}/>
        </div>
        <img class="mascot-art mascot-light-layer" src="${assetRoot}head-v8.webp" style="${boxStyle(-325, 198, 1398.6, 1225.8)}" alt="" draggable="false"${lightAttr}/>
        <img class="mascot-art mascot-dark-layer" src="${assetRoot}head-v9.webp" style="${boxStyle(-325, 198, 1398.6, 1225.8)}" alt="" draggable="false"${darkAttr}/>
        <div class="mascot-layer" data-part="tuft" style="transform-origin:${pct(505)} ${pct(350)}">
          <img class="mascot-art mascot-light-layer" src="${assetRoot}tuft-v8.webp" style="${boxStyle(250, 70, 410, 293.894)}" alt="" draggable="false"${lightAttr}/>
          <img class="mascot-art mascot-dark-layer" src="${assetRoot}tuft-v9.webp" style="${boxStyle(250, 70, 410, 293.894)}" alt="" draggable="false"${darkAttr}/>
        </div>
        <div class="mascot-layer" data-part="bow" style="transform-origin:${pct(1018)} ${pct(920)}">
          <img class="mascot-art mascot-light-layer" src="${assetRoot}bow-v8.webp" style="${boxStyle(896, 827, 230, 175)}" alt="" draggable="false"${lightAttr}/>
          <img class="mascot-art mascot-dark-layer" src="${assetRoot}bow-v9.webp" style="${boxStyle(896, 827, 230, 175)}" alt="" draggable="false"${darkAttr}/>
        </div>`;
    }
    const box = style.imageBox;
    return `
      <img class="mascot-art" data-part="art" src="${assetRoot}${style.file}" style="${boxStyle(box.x, box.y, box.width, box.height)}" alt="" draggable="false" decoding="async"/>`;
  }

  /** 构造单只 GPU 零布局胶囊眼：纯圆角胶囊（柔和压扁+微倾）+ 柔和上眼睑圆头细弧（犯困/思考）+ 静态轻量矢量笑眼/睡眼弧。 */
  function buildGpuEyeMarkup(side, eye, geom, palette, fixedPalette) {
    // 异色右眼不跟随明暗色板，省去换色时会覆盖它的 data-pal 标记。
    const pillAttr = fixedPalette ? '' : ' data-pal-pill="true"';
    const strokeAttr = fixedPalette ? '' : ' data-pal-stroke="eyeTop"';
    palette = fixedPalette || palette;
    const { rx, ry, lidHalf, lidStroke, droopHalf, droopStroke, vbW, vbH } = geom;
    const smileD = `M${fmt(-lidHalf)} ${fmt(ry * 0.16)}Q0 ${fmt(-ry * 0.48)} ${fmt(lidHalf)} ${fmt(ry * 0.16)}`;
    const sleepD = `M${fmt(-lidHalf)} ${fmt(ry * 0.04)}Q0 ${fmt(ry * 0.26)} ${fmt(lidHalf)} ${fmt(ry * 0.04)}`;
    // 温和下垂的上眼睑细弧（︵ 形）：中段微拱贴合胶囊顶缘，两端圆头轻垂
    const droopD = `M${fmt(-droopHalf)} ${fmt(ry * 0.11)}Q0 ${fmt(-ry * 0.19)} ${fmt(droopHalf)} ${fmt(ry * 0.11)}`;
    const vb = `${fmt(-vbW / 2)} ${fmt(-vbH / 2)} ${fmt(vbW)} ${fmt(vbH)}`;
    const lidBoxStyle = `width:${fmt((vbW / (rx * 2)) * 100)}%;height:${fmt((vbH / (ry * 2)) * 100)}%;opacity:0`;

    // socket 以眼心定位，内部 eye / droop-lid / lid 均为纯 HTML GPU 合成层（0 Blink Layout！）
    return `
      <div class="mascot-socket" data-part="socket-${side}" style="left:${pct(eye.x)};top:${pct(eye.y)};width:${pct(rx * 2)};height:${pct(ry * 2)};transform:translate(-50%,-50%) rotate(${fmt(eye.rot)}deg)">
        <div class="mascot-eye" data-part="eye-${side}">
          <div class="mascot-pill" data-part="pill-${side}"${pillAttr} style="background:${eyeGradientCss(palette)}"></div>
        </div>
        <div class="mascot-droop-lid" data-part="lid-droop-${side}" style="${lidBoxStyle}">
          <svg class="mascot-face-svg" viewBox="${vb}" aria-hidden="true">
            <path d="${droopD}" fill="none" stroke="${palette.eyeTop}"${strokeAttr}
              stroke-width="${fmt(droopStroke)}" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>
        <div class="mascot-lid" data-part="lid-${side}" style="${lidBoxStyle}">
          <div class="mascot-lid-layer" data-part="lid-smile-${side}" style="opacity:0">
            <svg class="mascot-face-svg" viewBox="${vb}" aria-hidden="true">
              <path d="${smileD}" fill="none" stroke="${palette.eyeTop}"${strokeAttr}
                stroke-width="${fmt(lidStroke)}" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
          <div class="mascot-lid-layer" data-part="lid-sleep-${side}" style="opacity:1">
            <svg class="mascot-face-svg" viewBox="${vb}" aria-hidden="true">
              <path d="${sleepD}" fill="none" stroke="${palette.eyeTop}"${strokeAttr}
                stroke-width="${fmt(lidStroke)}" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
        </div>
      </div>`;
  }

  function buildGpuBlushMarkup(style, palette) {
    const bl = style.blushLeft;
    const br = style.blushRight;
    const lRot = bl.rot ?? style.leftEye.rot ?? 0;
    const rRot = br.rot ?? style.rightEye.rot ?? 0;
    const baseOp = fmt(style.blushBase ?? 0);
    const bg = blushGradientCss(palette);
    return `
      <div class="mascot-blush" data-part="blush" style="opacity:${baseOp}">
        <div class="mascot-blush-spot" data-part="blush-left" data-pal-blush="true" style="left:${pct(bl.x)};top:${pct(bl.y)};width:${pct(bl.rx * 2)};height:${pct(bl.ry * 2)};transform:translate(-50%,-50%) rotate(${fmt(lRot)}deg);background:${bg}"></div>
        <div class="mascot-blush-spot" data-part="blush-right" data-pal-blush="true" style="left:${pct(br.x)};top:${pct(br.y)};width:${pct(br.rx * 2)};height:${pct(br.ry * 2)};transform:translate(-50%,-50%) rotate(${fmt(rRot)}deg);background:${bg}"></div>
      </div>`;
  }

  /** 构造主舞台：全 HTML GPU 合成层承载位图/腮红/胶囊眼 + 静态轻量矢量笑眼弧（运行期严格 0 Layout）。 */
  function buildStageMarkup(style) {
    const palette = resolvePalette(style);
    const leftGeom = buildEyeGeometry('left', style.leftEye);
    const rightGeom = buildEyeGeometry('right', style.rightEye);
    const pivot = style.headPivot;
    return {
      leftGeom,
      rightGeom,
      markup: `
        <div class="mascot-stage" data-stage-kind="${style.kind}">
          <div class="mascot-head" data-part="head" style="transform-origin:${pct(pivot.x)} ${pct(pivot.y)}">
            ${buildGpuArtMarkup(style)}
            ${buildGpuBlushMarkup(style, palette)}
            <div class="mascot-gaze" data-part="gaze">
              ${buildGpuEyeMarkup('left', style.leftEye, leftGeom, palette)}
              ${buildGpuEyeMarkup('right', style.rightEye, rightGeom, palette, style.rightEyePalette)}
            </div>
          </div>
        </div>`,
    };
  }

  /** 静态缩略图内部使用的 SVG 位图层（仅渲染一次，零动画、零 rAF）。 */
  function buildThumbArtLayers(style) {
    if (style.kind === 'layered') {
      return `
        <g>
          <image class="mascot-light-layer" href="${assetRoot}ear-v8.webp" x="871" y="843" width="413" height="368"/>
          <image class="mascot-dark-layer" href="${assetRoot}ear-v9.webp" x="871" y="843" width="413" height="368"/>
        </g>
        <g transform="translate(-235 635) rotate(20) scale(-1 1) translate(-206.5 -184)">
          <image class="mascot-light-layer" href="${assetRoot}ear-v8.webp" x="0" y="0" width="413" height="368"/>
          <image class="mascot-dark-layer" href="${assetRoot}ear-v9.webp" x="0" y="0" width="413" height="368"/>
        </g>
        <image class="mascot-light-layer" href="${assetRoot}head-v8.webp" x="-325" y="198" width="1398.6" height="1225.8"/>
        <image class="mascot-dark-layer" href="${assetRoot}head-v9.webp" x="-325" y="198" width="1398.6" height="1225.8"/>
        <g>
          <image class="mascot-light-layer" href="${assetRoot}tuft-v8.webp" x="250" y="70" width="410" height="293.894"/>
          <image class="mascot-dark-layer" href="${assetRoot}tuft-v9.webp" x="250" y="70" width="410" height="293.894"/>
        </g>
        <g>
          <image class="mascot-light-layer" href="${assetRoot}bow-v8.webp" x="896" y="827" width="230" height="175"/>
          <image class="mascot-dark-layer" href="${assetRoot}bow-v9.webp" x="896" y="827" width="230" height="175"/>
        </g>`;
    }
    const box = style.imageBox;
    return `
      <image href="${assetRoot}${style.file}" x="${fmt(box.x)}" y="${fmt(box.y)}" width="${fmt(box.width)}" height="${fmt(box.height)}" preserveAspectRatio="xMidYMid meet"/>`;
  }

  /** 为外观页 9 张选择器缩略图生成零动画静态胶囊眼 SVG（与 icon.png 家族视觉完全统一，独立 defs ID 前缀）。 */
  function buildStaticThumbSvg(style) {
    const idPrefix = `mt-${style.id}`;
    const palette = resolvePalette(style);
    const bl = style.blushLeft;
    const br = style.blushRight;
    const lRot = bl.rot ?? style.leftEye.rot ?? 0;
    const rRot = br.rot ?? style.rightEye.rot ?? 0;
    const vb = style.thumbViewBox || '0 0 1254 1254';
    const right = style.rightEyePalette;
    const gradient = (colors, suffix = '') => `          <linearGradient id="${idPrefix}${suffix}-eye-grad" x1="0" y1="0" x2="0.35" y2="1">
            <stop${suffix ? '' : ' data-pal="eyeTop"'} offset="0%" stop-color="${colors.eyeTop}"/>
            <stop${suffix ? '' : ' data-pal="eyeBottom"'} offset="100%" stop-color="${colors.eyeBottom}"/>
          </linearGradient>`;
    const thumbEye = (eye, suffix = '') => `
      <g transform="translate(${fmt(eye.x)} ${fmt(eye.y)}) rotate(${fmt(eye.rot)})">
        <rect x="${fmt(-eye.rx)}" y="${fmt(-eye.ry)}" width="${fmt(eye.rx * 2)}" height="${fmt(eye.ry * 2)}" rx="${fmt(eye.rx)}" ry="${fmt(eye.rx)}" fill="url(#${idPrefix}${suffix}-eye-grad)"/>
      </g>`;
    return `
      <svg class="mascot-thumb-svg" data-thumb-style="${style.id}" viewBox="${vb}" preserveAspectRatio="xMidYMax meet" aria-hidden="true">
        <defs>
          <radialGradient id="${idPrefix}-blush-grad" cx="50%" cy="50%" r="50%">
            <stop data-pal="blushColor" offset="0%" stop-color="${palette.blushColor}" stop-opacity="0.80"/>
            <stop data-pal="blushColor" offset="58%" stop-color="${palette.blushColor}" stop-opacity="0.28"/>
            <stop data-pal="blushColor" offset="100%" stop-color="${palette.blushColor}" stop-opacity="0"/>
          </radialGradient>
${gradient(palette)}${right ? '\n' + gradient(right, '-right') : ''}
        </defs>
        <g>
          ${buildThumbArtLayers(style)}
          <g opacity="0">
            <ellipse cx="${fmt(bl.x)}" cy="${fmt(bl.y)}" rx="${fmt(bl.rx)}" ry="${fmt(bl.ry)}"
              transform="rotate(${fmt(lRot)} ${fmt(bl.x)} ${fmt(bl.y)})" fill="url(#${idPrefix}-blush-grad)"/>
            <ellipse cx="${fmt(br.x)}" cy="${fmt(br.y)}" rx="${fmt(br.rx)}" ry="${fmt(br.ry)}"
              transform="rotate(${fmt(rRot)} ${fmt(br.x)} ${fmt(br.y)})" fill="url(#${idPrefix}-blush-grad)"/>
          </g>
          <g>
            ${thumbEye(style.leftEye)}
            ${thumbEye(style.rightEye, right ? '-right' : '')}
          </g>
        </g>
      </svg>`;
  }

  // 管理页的 t() 是主脚本的全局；单独嵌在别处时没有它，就留中文。带上 data-i18n-aria-label，切语言时 applyLang 会再翻一次
  const mascotLabel = typeof globalThis.t === 'function' ? globalThis.t('互动看板娘') : '互动看板娘';
  const host = doc.createElement('aside');
  host.className = 'mascot';
  host.setAttribute('aria-label', mascotLabel);
  host.dataset.i18nAriaLabel = '互动看板娘';
  host.innerHTML = `<button class="mascot-puppet" type="button" aria-label="${mascotLabel}" data-i18n-aria-label="互动看板娘"></button>`;
  doc.body.append(host);
  const button = host.querySelector('button');

  const shared = globalThis.launcherMotion;
  const reducedMedia = shared ? null : (typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null);

  let failed = false;
  const failedStyles = new Set();
  const probedStyles = new Set();
  const warmedImages = new Map();
  let requestedStyle = readDocumentStyle();
  let renderedStyle = requestedStyle;
  let lastDocumentStyle = requestedStyle;
  let lastColorScheme = readColorScheme();
  let parts = {};
  let eyeGeoms = { left: null, right: null };
  let activeConfig = STYLES[DEFAULT_STYLE];
  let writeCache = Object.create(null);

  // 管理页走 motion.js 的共用 60fps 帧时钟；单独的预览页没有它，退回逐帧 rAF。
  const onFrame = shared?.onFrame || ((fn) => {
    let id = requestAnimationFrame(function loop(t) { fn(t); if (id) id = requestAnimationFrame(loop); });
    return () => { cancelAnimationFrame(id); id = 0; };
  });
  let stopFrames = null, last = 0, clock = 0, nextBlink = 2.6 + Math.random() * 3.2;
  let blinkStart = -10, reactionTuft = 0, reactionBow = 0, reactionEar = 0;
  let blinkDuration = 0.23, doubleBlinkAt = Infinity, nextGlance = 3.2;
  let glanceX = 0, glanceY = 0;
  let pointerAt = -10, targetX = 0, targetY = 0, x = 0, y = 0, petGlow = 0;
  let lastClickAt = -10, rapidClickCount = 0;
  let pokePressed = false, pokePressDir = 0, pokeSide = 1, hasPendingPress = false;
  let forcePokeSquash = 0, forcePokeY = 0, forcePokeTilt = 0, forcePokeX = 0, forcePokeEnergy = 0;
  let switchToken = 0, switchRevealReady = true, leavingStage = null, leavingTimer = 0, warmTimer = 0;
  let isNeutral = false, lastActive = false;

  // 独立弹簧通道：柔和呼吸、平滑追视、几何上睑裁切、C² 软弹点击反馈与丝滑切换入场。
  const defaults = {
    tilt: 0, lift: 0, squash: 1,
    leftX: 1, leftY: 1, rightX: 1, rightY: 1,
    smile: 0, wink: 0, sleepLid: 0, lidDroop: 0, lidTilt: 0,
    ear: 0, tuft: 0, bow: 0, energy: 0.55, droop: 0,
    gazeX: 0, gazeY: 0,
    blush: 0, switchScale: 1, switchLift: 0, switchOpacity: 1,
    pokeSquash: 0, pokeY: 0, pokeTilt: 0, pokeX: 0, pokeEnergy: 0,
  };
  const springs = Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [key, { value, velocity: 0 }])
  );

  // 舒缓自然的待机编排：以平静呼吸与温和好奇为主，拉长停留间隔避免频繁切换情绪。
  const playlist = ['idle', 'curious', 'idle', 'thinking', 'idle', 'playful', 'idle', 'drowsy', 'sleeping', 'waking'];
  const stateDuration = (moodName) => {
    switch (moodName) {
      case 'idle': return 5.8 + Math.random() * 2.2;
      case 'curious': return 4.6 + Math.random() * 1.2;
      case 'sleeping': return 6.0;
      case 'drowsy': return 4.4;
      case 'thinking': return 4.2;
      case 'playful': return 3.8;
      case 'waking': return 2.4;
      default: return 4.5;
    }
  };
  let state = 'idle', stateAt = 0, stateUntil = 5.8, sequence = 0;

  // 配件共享情绪与呼吸节奏，再用不同阻尼产生先后关系；睡眠时保持安稳静谧。
  const moods = {
    idle: { energy: 0.55, tuft: 0, ear: 0, bow: 0 },
    curious: { energy: 0.80, tuft: 2.4, ear: -1.6, bow: -0.8 },
    thinking: { energy: 0.28, tuft: -3.2, ear: 1.6, bow: 0.8 },
    playful: { energy: 1.00, tuft: 1.8, ear: -1.6, bow: 0.8 },
    happy: { energy: 0.88, tuft: 3.2, ear: -2.4, bow: -1.5 },
    drowsy: { energy: 0.18, tuft: -2.0, ear: 1.0, bow: 0.8 },
    sleeping: { energy: 0.05, tuft: 0, ear: 0, bow: 0 },
    waking: { energy: 0.65, tuft: 3.0, ear: -2.2, bow: -0.8 },
    surprised: { energy: 1.05, tuft: 6.0, ear: -4.5, bow: -3.0 },
  };

  let previewState = '';
  const isPreviewPage = typeof location !== 'undefined' && typeof location.pathname === 'string'
    && (location.pathname === '/mascot-preview.html' || location.pathname.endsWith('/mascot-preview.html'));
  // 状态选择只在独立预览页开放，不影响管理页的自动播放与交互。
  if (isPreviewPage) {
    host.addEventListener('mascot-preview-state', (event) => {
      previewState = Object.hasOwn(moods, event.detail) ? event.detail : '';
      setState(previewState || 'idle', previewState ? Infinity : stateDuration('idle'));
    });
  }

  function setState(next, duration) {
    // 睡醒先轻快双眨眼再睁开，避免从闭合弧直接跳成胶囊眼。
    if (next === 'waking' && (state === 'sleeping' || state === 'drowsy')) {
      blinkStart = clock; blinkDuration = 0.25; doubleBlinkAt = clock + 0.36; nextBlink = clock + 2.8;
    }
    state = next; stateAt = clock; stateUntil = clock + duration;
    setAttr(host, 'data-state', next);
  }

  function spring(key, target, dt, stiffness = 70, damping = 17.5) {
    const channel = springs[key];
    // Substeps keep the damped oscillator stable on slower displays.
    const steps = Math.max(1, Math.ceil(dt / 0.008));
    const step = dt / steps;
    for (let i = 0; i < steps; i++) {
      channel.velocity += ((target - channel.value) * stiffness - channel.velocity * damping) * step;
      channel.value += channel.velocity * step;
    }
    return channel.value;
  }

  function writeTransform(el, key, value) {
    if (!el || writeCache[key] === value) return;
    writeCache[key] = value;
    if (el.style) el.style.transform = value;
    else setAttr(el, 'transform', value);
  }

  function writeOpacity(el, key, value) {
    if (!el || writeCache[key] === value) return;
    writeCache[key] = value;
    if (el.style) el.style.opacity = value;
    else setAttr(el, 'opacity', value);
  }

  function isReduced() {
    if (shared && typeof shared.reduced === 'function') return Boolean(shared.reduced());
    const rawAttr = root?.dataset?.reduceMotion ?? root?.getAttribute?.('data-reduce-motion');
    return Boolean(
      reducedMedia?.matches
      || root?.classList?.contains?.('reduce-motion')
      || rawAttr === 'true'
      || rawAttr === '1'
    );
  }

  const isHiddenPause = () => doc.hidden
    || root?.classList?.contains?.('big-fish-hidden')
    || doc.body?.classList?.contains?.('subpage-open')
    || root?.classList?.contains?.('internal-dsh-active');

  const active = () => !failed
    && !isReduced()
    && !isHiddenPause()
    && !root?.classList?.contains?.('launcher-idle');

  let rect = host.getBoundingClientRect ? host.getBoundingClientRect() : { left: 0, top: 0, width: 500, height: 500 };
  const refreshRect = () => {
    if (typeof host.getBoundingClientRect === 'function') rect = host.getBoundingClientRect();
  };
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(refreshRect) : null;
  ro?.observe?.(host);
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', refreshRect);

  /** 更新指定容器的配色（classic 切换浅/深色主题时原地同步，不重建 DOM）。 */
  function applyPaletteToContainer(container, styleId) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const style = STYLES[normalizeStyle(styleId)];
    const palette = resolvePalette(style);
    for (const node of container.querySelectorAll('[data-pal]')) {
      const key = node.getAttribute('data-pal');
      if (palette[key]) setAttr(node, 'stop-color', palette[key]);
    }
    for (const node of container.querySelectorAll('[data-pal-stroke]')) {
      const key = node.getAttribute('data-pal-stroke');
      if (palette[key]) setAttr(node, 'stroke', palette[key]);
    }
    const pillBg = eyeGradientCss(palette);
    for (const node of container.querySelectorAll('[data-pal-pill]')) {
      if (node.style && node.style.background !== pillBg) node.style.background = pillBg;
    }
    const blushBg = blushGradientCss(palette);
    for (const node of container.querySelectorAll('[data-pal-blush]')) {
      if (node.style && node.style.background !== blushBg) node.style.background = blushBg;
    }
  }

  let classicThumbEl = null;
  let thumbnailsHydrated = false;
  let pendingThumbGrid = null;
  let thumbIntersectionObs = null;
  let thumbMutationObs = null;

  function applyPalette(styleId) {
    applyPaletteToContainer(button, styleId);
    if (classicThumbEl) applyPaletteToContainer(classicThumbEl, DEFAULT_STYLE);
  }

  function disconnectThumbnailObservers() {
    thumbIntersectionObs?.disconnect?.();
    thumbIntersectionObs = null;
    thumbMutationObs?.disconnect?.();
    thumbMutationObs = null;
  }

  /** 判断外观页 #mascotStyleGrid 当前是否对用户可见（跳过 hidden 分区、未激活 .pane 及 display:none 祖先）。 */
  function isStyleGridVisible(grid) {
    if (!grid) return false;
    for (let cur = grid; cur; cur = cur.parentElement) {
      if (cur.hidden === true) return false;
      if (cur.hidden !== false && cur.hasAttribute?.('hidden')) return false;
      if (cur.classList?.contains?.('pane') && !cur.classList.contains('active')) return false;
      if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        } catch {}
      }
    }
    if (typeof getComputedStyle === 'function' && typeof grid.getBoundingClientRect === 'function') {
      const box = grid.getBoundingClientRect();
      if (box && box.width === 0 && box.height === 0) return false;
    }
    return true;
  }

  /** 将外观页 #mascotStyleGrid 的无眼 PNG 缩略图原地增强为零动画静态胶囊眼 SVG。 */
  function hydrateStyleThumbnails() {
    const grid = doc.querySelector?.('#mascotStyleGrid');
    if (!grid || typeof grid.querySelectorAll !== 'function') return false;
    let hydrated = 0;
    for (const card of grid.querySelectorAll('[data-mascot-option]')) {
      const id = card.getAttribute?.('data-mascot-option') || card.dataset?.mascotOption;
      if (!id || !Object.hasOwn(STYLES, id)) continue;
      const thumb = card.querySelector?.('.mascot-thumb');
      if (!thumb) continue;
      if (thumb.getAttribute?.('data-mascot-hydrated') === 'true') {
        if (id === DEFAULT_STYLE) classicThumbEl = thumb;
        hydrated += 1;
        continue;
      }
      thumb.innerHTML = buildStaticThumbSvg(STYLES[id]);
      setAttr(thumb, 'data-mascot-hydrated', 'true');
      if (id === DEFAULT_STYLE) classicThumbEl = thumb;
      hydrated += 1;
    }
    if (hydrated > 0) {
      thumbnailsHydrated = true;
      pendingThumbGrid = null;
      disconnectThumbnailObservers();
      // 仅在用户实际打开外观设置看到样式网格后，再空闲预解码其余款式立绘（避免首屏下载 8 套未用立绘与十几 MB GPU 位图）
      if (!warmTimer && typeof setTimeout === 'function') {
        warmTimer = setTimeout(() => {
          warmTimer = 0;
          warmOtherStyleAssets();
        }, 180);
      }
    }
    return hydrated > 0;
  }

  function maybeHydrateStyleThumbnails() {
    if (thumbnailsHydrated || failed) return false;
    const grid = pendingThumbGrid || doc.querySelector?.('#mascotStyleGrid');
    if (!grid) return false;
    if (isStyleGridVisible(grid)) return hydrateStyleThumbnails();
    return false;
  }

  /** 首屏若 #mascotStyleGrid 隐藏，延迟到外观页展开或滚动进入视口时再注入 9 套静态缩略图 SVG，避免首屏解码全部立绘。 */
  function setupLazyStyleThumbnails() {
    const grid = doc.querySelector?.('#mascotStyleGrid');
    if (!grid) return;
    if (isStyleGridVisible(grid)) {
      hydrateStyleThumbnails();
      return;
    }
    const canObserveIntersection = typeof IntersectionObserver === 'function';
    const canObserveMutation = typeof MutationObserver === 'function';
    if (!canObserveIntersection && !canObserveMutation) {
      hydrateStyleThumbnails();
      return;
    }
    pendingThumbGrid = grid;
    if (canObserveIntersection) {
      thumbIntersectionObs = new IntersectionObserver((entries) => {
        if (failed || thumbnailsHydrated) {
          disconnectThumbnailObservers();
          return;
        }
        if (Array.isArray(entries) && entries.some((entry) => entry?.isIntersecting || entry?.intersectionRatio > 0)) {
          hydrateStyleThumbnails();
        }
      }, { rootMargin: '120px 0px' });
      thumbIntersectionObs.observe(grid);
    }
    if (canObserveMutation) {
      thumbMutationObs = new MutationObserver(() => {
        maybeHydrateStyleThumbnails();
      });
      for (let cur = grid; cur && cur !== doc.body && cur !== root; cur = cur.parentElement) {
        thumbMutationObs.observe(cur, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
      }
    }
  }

  function clearLeavingStage() {
    if (leavingTimer && typeof clearTimeout === 'function') clearTimeout(leavingTimer);
    leavingTimer = 0;
    if (leavingStage) {
      leavingStage.remove?.();
      leavingStage = null;
    }
  }

  function warmOtherStyleAssets() {
    if (failed || isReduced() || typeof Image !== 'function') return;
    for (const id of STYLE_IDS) {
      if (id === renderedStyle || failedStyles.has(id)) continue;
      const st = STYLES[id];
      if (!st) continue;
      const files = st.kind === 'layered' ? st.files : [st.file];
      for (const file of files) {
        if (warmedImages.has(file)) continue;
        const img = new Image();
        img.decoding = 'async';
        img.src = new URL(file, assetRoot).href;
        img.decode?.().catch?.(() => {});
        warmedImages.set(file, img);
      }
    }
  }

  function teardownToStaticFallback() {
    if (failed) return;
    failed = true;
    if (warmTimer && typeof clearTimeout === 'function') clearTimeout(warmTimer);
    warmTimer = 0;
    warmedImages.clear();
    clearLeavingStage();
    sync();
    host.remove?.();
    ro?.disconnect?.();
    rootObs?.disconnect?.();
    bodyObs?.disconnect?.();
    disconnectThumbnailObservers();
    pendingThumbGrid = null;
    unsubReduce?.();
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('resize', refreshRect);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('blur', relax);
    }
    doc.removeEventListener?.('visibilitychange', onEnvironmentChange);
    root?.removeEventListener?.('pointerleave', relax);
    const fallback = doc.querySelector?.('.backdrop-character');
    if (fallback && fallback.style) fallback.style.display = 'block';
  }

  /** 探测当前样式图片：Krea 样式缺失时优雅降级到 classic；仅 classic 自身缺图时才退回静态插画。 */
  function probeStyleAssets(styleId) {
    if (failed || typeof Image !== 'function') return;
    const style = STYLES[styleId];
    if (!style) return;
    const scheme = readColorScheme();
    const probeKey = style.kind === 'layered' ? `${styleId}:${scheme}` : styleId;
    if (probedStyles.has(probeKey)) return;
    probedStyles.add(probeKey);
    const files = style.kind === 'layered'
      ? (scheme === 'dark' ? CLASSIC_DARK_FILES : CLASSIC_LIGHT_FILES)
      : [style.file];
    for (const file of files) {
      const probe = new Image();
      probe.onerror = () => {
        if (failed) return;
        failedStyles.add(styleId);
        if (styleId === DEFAULT_STYLE) {
          teardownToStaticFallback();
          return;
        }
        if (renderedStyle === styleId) {
          renderStyle(DEFAULT_STYLE, { animate: false, isFallback: true });
        }
      };
      probe.src = new URL(file, assetRoot).href;
    }
  }

  function resetPokeDynamics() {
    pokePressed = false;
    pokePressDir = 0;
    hasPendingPress = false;
    forcePokeSquash = forcePokeY = forcePokeTilt = forcePokeX = forcePokeEnergy = 0;
    for (const key of ['pokeSquash', 'pokeY', 'pokeTilt', 'pokeX', 'pokeEnergy']) {
      springs[key].value = 0;
      springs[key].velocity = 0;
    }
  }

  function renderStyle(styleId, { animate = false, isFallback = false } = {}) {
    const resolved = failedStyles.has(styleId) ? DEFAULT_STYLE : normalizeStyle(styleId);
    const style = STYLES[resolved];
    const shouldAnimate = Boolean(animate && active());
    const canGhost = shouldAnimate
      && typeof host.insertBefore === 'function'
      && typeof setTimeout === 'function'
      && button.firstElementChild;

    clearLeavingStage();
    if (canGhost) {
      const ghost = button.firstElementChild;
      for (const node of ghost.querySelectorAll?.('[data-part]') || []) {
        node.removeAttribute?.('data-part');
      }
      const computedOp = typeof getComputedStyle === 'function' ? getComputedStyle(ghost).opacity : '';
      if (computedOp && ghost.style?.setProperty) {
        ghost.style.setProperty('--stage-out-opacity', computedOp);
      }
      ghost.setAttribute?.('aria-hidden', 'true');
      ghost.classList?.add?.('mascot-stage-leaving');
      host.insertBefore(ghost, button);
      leavingStage = ghost;
      const cleanup = () => {
        if (leavingStage === ghost) clearLeavingStage();
        else ghost.remove?.();
      };
      ghost.addEventListener?.('animationend', cleanup, { once: true });
      leavingTimer = setTimeout(cleanup, 300);
    }

    activeConfig = style;
    renderedStyle = resolved;
    writeCache = Object.create(null);
    const myToken = ++switchToken;

    const built = buildStageMarkup(style);
    eyeGeoms = { left: built.leftGeom, right: built.rightGeom };
    button.innerHTML = built.markup;
    parts = Object.fromEntries(
      [...button.querySelectorAll('[data-part]')].map((el) => [el.dataset.part, el])
    );

    setAttr(host, 'data-mascot-style', requestedStyle);
    setAttr(host, 'data-mascot-rendered', renderedStyle);
    setAttr(host, 'data-mascot-kind', style.kind);
    if (isFallback || renderedStyle !== requestedStyle) setAttr(host, 'data-mascot-fallback', renderedStyle);
    else removeAttr(host, 'data-mascot-fallback');

    probeStyleAssets(resolved);

    // 切换样式时采用无缝交叉淡化 + 临界阻尼微浮入场，首帧即锁定初始 transform/opacity，杜绝首帧闪跳与先现眼后出图。
    if (shouldAnimate) {
      resetPokeDynamics();
      springs.switchOpacity.value = 0;
      springs.switchOpacity.velocity = 0;
      springs.switchScale.value = 0.968;
      springs.switchScale.velocity = 0;
      springs.switchLift.value = 18;
      springs.switchLift.velocity = 0;
      switchRevealReady = true;

      if (typeof setTimeout === 'function') {
        const layerCls = readColorScheme() === 'dark' ? '.mascot-dark-layer' : '.mascot-light-layer';
        const artImgs = style.kind === 'layered'
          ? [...button.querySelectorAll(`.mascot-art${layerCls}`)]
          : [...button.querySelectorAll('.mascot-art')];
        const pendingImgs = artImgs.filter((img) => !(img.complete && img.naturalWidth > 0));
        if (pendingImgs.length > 0) {
          switchRevealReady = false;
          const reveal = () => { if (myToken === switchToken) switchRevealReady = true; };
          Promise.all(pendingImgs.map((img) => (
            typeof img.decode === 'function'
              ? img.decode().catch(() => {})
              : new Promise((res) => {
                  img.addEventListener?.('load', res, { once: true });
                  img.addEventListener?.('error', res, { once: true });
                })
          ))).then(reveal);
          setTimeout(reveal, 140);
        }
      }

      // 首帧同步写入初始合成状态，避免在下次 rAF 前先以 scale(1)/opacity(1) 闪一帧。
      const initShiftX = x * (style.kind === 'layered' ? 6.0 : 6.2);
      const initShiftY = softClampShiftY(springs.lift.value + y * 1.4 + 18, -7.5, -11.5, 18, 22);
      const initAngle = springs.tilt.value + x * 2.0;
      writeOpacity(parts.head, 'headOp', '0');
      writeTransform(parts.head, 'head', `translate3d(${pct(initShiftX)},${pct(initShiftY)},0) rotate(${fmtDeg(initAngle)}deg) scale(0.968,0.968)`);
      writeTransform(parts.gaze, 'gaze', `translate3d(${pct(springs.gazeX.value * 20)},${pct(springs.gazeY.value * 13)},0)`);
      isNeutral = false;
    } else {
      switchRevealReady = true;
      springs.switchOpacity.value = 1;
      springs.switchOpacity.velocity = 0;
      springs.switchScale.value = 1;
      springs.switchScale.velocity = 0;
      springs.switchLift.value = 0;
      springs.switchLift.velocity = 0;
      neutral();
    }
  }

  function applyStyle(nextStyle, { animate = false } = {}) {
    const normalized = normalizeStyle(nextStyle);
    const targetRendered = failedStyles.has(normalized) ? DEFAULT_STYLE : normalized;
    const sameRequest = normalized === requestedStyle;
    const sameRendered = targetRendered === renderedStyle && Object.keys(parts).length > 0;
    requestedStyle = normalized;
    if (sameRequest && sameRendered) return requestedStyle;
    if (sameRendered) {
      setAttr(host, 'data-mascot-style', requestedStyle);
      if (renderedStyle !== requestedStyle) setAttr(host, 'data-mascot-fallback', renderedStyle);
      else removeAttr(host, 'data-mascot-fallback');
      return requestedStyle;
    }
    renderStyle(normalized, { animate, isFallback: targetRendered !== normalized });
    return requestedStyle;
  }

  function neutral() {
    // 清空积存的速度，恢复动画时从静止姿态进入，避免暂停前的摆动突然重放。
    for (const [key, channel] of Object.entries(springs)) {
      channel.value = defaults[key];
      channel.velocity = 0;
    }
    x = y = petGlow = 0;
    blinkStart = pointerAt = -10;
    pokePressed = false;
    pokePressDir = 0;
    hasPendingPress = false;
    forcePokeSquash = forcePokeY = forcePokeTilt = forcePokeX = forcePokeEnergy = 0;
    switchRevealReady = true;
    clearLeavingStage();
    glanceX = glanceY = 0;
    nextGlance = clock + 3.2;
    nextBlink = clock + 2.8;
    doubleBlinkAt = Infinity;
    writeCache = Object.create(null);

    for (const name of ['head', 'tuft', 'bow', 'ear', 'ear-left', 'gaze']) {
      const el = parts[name];
      if (!el?.style) continue;
      el.style.transform = '';
      el.style.opacity = '';
    }
    for (const side of ['left', 'right']) {
      const eyeEl = parts[`eye-${side}`];
      const droopEl = parts[`lid-droop-${side}`];
      const lidEl = parts[`lid-${side}`];
      if (eyeEl?.style) { eyeEl.style.transform = ''; eyeEl.style.opacity = ''; }
      if (droopEl?.style) { droopEl.style.transform = ''; droopEl.style.opacity = '0'; }
      if (lidEl?.style) { lidEl.style.transform = ''; lidEl.style.opacity = '0'; }
      if (parts[`lid-smile-${side}`]?.style) parts[`lid-smile-${side}`].style.opacity = '0';
      if (parts[`lid-sleep-${side}`]?.style) {
        parts[`lid-sleep-${side}`].style.opacity = '1';
        parts[`lid-sleep-${side}`].style.transform = '';
      }
      writeCache[`droopOp-${side}`] = '0';
      writeCache[`lidOp-${side}`] = '0';
      writeCache[`lidSmileOp-${side}`] = '0';
      writeCache[`lidSleepOp-${side}`] = '1';
    }
    const baseBlush = fmt(activeConfig.blushBase ?? 0);
    if (parts.blush?.style) parts.blush.style.opacity = baseBlush;
    writeCache.blushOp = baseBlush;
    isNeutral = true;
  }

  /**
   * 仅在窗口仍可见但进入 launcher-idle（失焦 5s / 90s 无输入）时原地定格（0 rAF）：
   * 保留当前姿态与闭眼状态，仅清零弹簧速度与残余力脉冲，彻底杜绝进入/退出空闲态时瞬间上下抽跳。
   */
  function freezePose() {
    for (const channel of Object.values(springs)) {
      channel.velocity = 0;
    }
    pokePressed = false;
    hasPendingPress = false;
    forcePokeSquash = forcePokeY = forcePokeTilt = forcePokeX = forcePokeEnergy = 0;
    blinkStart = -10;
    doubleBlinkAt = Infinity;
  }

  function relax() {
    targetX = 0;
    targetY = 0;
    pokePressed = false;
    hasPendingPress = false;
  }

  function sync() {
    const nowActive = active();
    lastActive = nowActive;
    stopFrames?.();
    stopFrames = null;
    last = 0;
    if (nowActive) {
      isNeutral = false;
      stopFrames = onFrame(tick);
    } else if (isReduced() || isHiddenPause()) {
      // 减少动态或不可见（设置页/隐藏/切去 dsh 标签）时重置静态中位，并回正自动待机情绪防止返回时下坠抽动
      if (!previewState && isHiddenPause() && state !== 'idle') {
        state = 'idle';
        stateAt = clock;
        stateUntil = clock + stateDuration('idle');
        setAttr(host, 'data-state', 'idle');
      }
      if (!isNeutral) neutral();
      relax();
    } else {
      // launcher-idle：画面可见，原地静默冻结（0 CPU / 0 跳位），唤醒后从原位无缝续接
      freezePose();
    }
  }

  function onEnvironmentChange() {
    if (failed) return;
    const nowActive = active();
    if (nowActive !== lastActive) sync();
  }

  function onRootMutation(records) {
    if (failed) return;
    const hasRecords = Array.isArray(records) && records.length > 0;
    const sawStyleAttr = !hasRecords || records.some((r) => r.attributeName === 'data-mascot-style');
    const sawSchemeAttr = !hasRecords || records.some((r) => r.attributeName === 'data-color-scheme');
    if (sawStyleAttr) {
      const nextDocStyle = readDocumentStyle();
      const docChanged = nextDocStyle !== lastDocumentStyle;
      lastDocumentStyle = nextDocStyle;
      if (hasRecords ? nextDocStyle !== requestedStyle : docChanged) {
        applyStyle(nextDocStyle, { animate: active() });
      }
    }
    if (sawSchemeAttr) {
      const nextScheme = readColorScheme();
      if (nextScheme !== lastColorScheme) {
        lastColorScheme = nextScheme;
        applyPalette(renderedStyle);
        if (renderedStyle === DEFAULT_STYLE) probeStyleAssets(DEFAULT_STYLE);
      }
    }
    const nowActive = active();
    if (nowActive !== lastActive) sync();
  }

  function onBodyMutation() {
    if (failed) return;
    if (pendingThumbGrid && !thumbnailsHydrated) maybeHydrateStyleThumbnails();
    const nowActive = active();
    if (nowActive !== lastActive) sync();
  }

  let unsubReduce = null;
  if (shared?.onReduceChange) {
    unsubReduce = shared.onReduceChange(onEnvironmentChange);
  } else if (reducedMedia?.addEventListener) {
    reducedMedia.addEventListener('change', onEnvironmentChange);
    unsubReduce = () => reducedMedia.removeEventListener('change', onEnvironmentChange);
  }
  doc.addEventListener?.('visibilitychange', onEnvironmentChange);

  const rootObs = typeof MutationObserver === 'function' ? new MutationObserver(onRootMutation) : null;
  rootObs?.observe?.(root, {
    attributes: true,
    attributeFilter: ['class', 'data-mascot-style', 'data-reduce-motion', 'data-color-scheme'],
  });
  const bodyObs = typeof MutationObserver === 'function' ? new MutationObserver(onBodyMutation) : null;
  bodyObs?.observe?.(doc.body, { attributes: true, attributeFilter: ['class'] });

  const onPointerMove = (event) => {
    if (!active() || event.pointerType === 'touch') return;
    pointerAt = clock;
    const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280;
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 800;
    targetX = clamp((event.clientX - rect.left - rect.width * 0.4) / (vw * 0.55), -1, 1);
    targetY = clamp((event.clientY - rect.top - rect.height * 0.62) / (vh * 0.55), -1, 1);
  };
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('blur', relax);
  }
  root?.addEventListener?.('pointerleave', relax);

  // 不对鼠标悬浮/滑过施加摸头抖动或强切好奇状态：启动项卡片叠在看板娘右上区域，
  // 悬浮抖动会在光标进出卡片时造成突兀晃动；仅保留全局视线温和追视、按压微软压感与显式点击软弹互动。
  const resolvePokeDir = (px, advanceSide = false) => {
    const raw = clamp((px - 0.42) * 2.1, -1, 1);
    if (Math.abs(raw) >= 0.22) return raw;
    if (advanceSide) pokeSide = -pokeSide;
    return pokeSide * 0.52;
  };

  button.addEventListener('pointerdown', (event) => {
    if (!active() || (event.button != null && event.button !== 0)) return;
    const px = rect.width > 0 && typeof event.clientX === 'number' ? (event.clientX - rect.left) / rect.width : 0.42;
    pokePressed = true;
    hasPendingPress = true;
    pokePressDir = resolvePokeDir(px, true);
    // 软糯按压：按下轻柔下陷，绝不与抬起回弹形成剧烈反向拉扯
    forcePokeSquash = clamp(forcePokeSquash * 0.25 - 6.0, -10, 10);
    forcePokeY = clamp(forcePokeY * 0.25 + 820, -1600, 1400);
    forcePokeTilt = clamp(forcePokeTilt * 0.35 + pokePressDir * 220, -600, 600);
  });

  const releasePokePress = () => { pokePressed = false; };
  const cancelPokePress = () => { pokePressed = false; hasPendingPress = false; };
  button.addEventListener('pointerup', releasePokePress);
  button.addEventListener('pointercancel', cancelPokePress);
  button.addEventListener('pointerleave', cancelPokePress);

  button.addEventListener('click', (event) => {
    if (!active()) return;
    pokePressed = false;
    const px = event.detail && rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.42;
    const py = event.detail && rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.4;
    const clickGap = clock - lastClickAt;
    // 连戳检测：0.55s 内连点进入 surprised，继续连点时平滑续期保持惊喜态，杜绝 happy/surprised 反复闪切！
    if (clickGap < 0.55) rapidClickCount += 1;
    else rapidClickCount = 1;
    lastClickAt = clock;

    const isWaking = !previewState && (state === 'sleeping' || state === 'drowsy');
    const isSurprised = !previewState && !isWaking && (rapidClickCount >= 2 || (state === 'surprised' && clickGap < 0.55));
    // 复用 pointerdown 已确定的方向，避免按下与抬起在同一次点击内左右打架
    const dir = hasPendingPress ? pokePressDir : resolvePokeDir(px, rapidClickCount <= 2);
    hasPendingPress = false;

    reactionTuft = py < 0.3 ? 1 : px > 0.73 ? 0.25 : 0.7;
    reactionBow = px > 0.73 ? 1 : py < 0.3 ? 0.25 : 0.6;
    reactionEar = px > 0.73 ? 0.9 : py < 0.3 ? 0.2 : 0.55;
    petGlow = Math.max(petGlow, 0.78);

    // 温润麻薯回弹：以轻柔弹性回位为主（绝不做大幅向上弹射），任意连点频率下每一拍幅度一致、无拍频失控。
    const rhythm = rapidClickCount === 1 ? 1.0
      : rapidClickCount === 2 ? 1.08
      : clamp(0.75 + clickGap * 0.35, 0.72, 0.92);
    const wakeScale = isWaking ? 0.85 : 1.0;
    const amp = rhythm * wakeScale;
    forcePokeSquash = clamp(forcePokeSquash * 0.20 + 7.2 * amp, -10, 11);
    forcePokeY = clamp(forcePokeY * 0.20 - 1020 * amp, -1800, 1400);
    forcePokeTilt = clamp(forcePokeTilt * 0.30 - dir * 480 * amp, -760, 760);
    forcePokeX = clamp(forcePokeX * 0.30 - dir * 460 * amp, -760, 760);
    forcePokeEnergy = clamp(forcePokeEnergy * 0.30 + 135 * amp, -90, 190);

    if (!previewState) {
      if (isWaking) {
        rapidClickCount = 0;
        setState('waking', 2.0);
      } else if (isSurprised) {
        if (state === 'surprised') stateUntil = clock + 1.45;
        else setState('surprised', 1.45);
      } else {
        if (state === 'happy') stateUntil = clock + 1.85;
        else setState('happy', 1.85);
      }
    }
  });

  const smoothstep = (t) => t * t * (3 - 2 * t);

  function tick(now) {
    if (!active()) {
      stopFrames?.();
      stopFrames = null;
      return;
    }
    const dt = last ? clamp((now - last) / 1000, 0, 0.035) : 1 / 60;
    last = now;
    clock += dt;

    // 柔和丝滑的光标体态跟随，消除阶梯感
    const ease = 1 - Math.exp(-dt * 4.8);
    x += (targetX - x) * ease;
    y += (targetY - y) * ease;

    if (!previewState && clock >= stateUntil) {
      sequence = (sequence + 1) % playlist.length;
      const nextMood = playlist[sequence];
      setState(nextMood, stateDuration(nextMood));
    }

    const age = clock - stateAt;
    // 舒缓静谧的呼吸律动（周期 ~5.5s，克制微幅起伏，在卡片边缘参照下也不显上下晃动）
    const breath = Math.sin(clock * 1.15);
    let tilt = Math.sin(clock * 0.58) * 0.65;
    let lift = breath * 1.4;
    let squash = 1 + breath * 0.0035;
    let leftXTarget = 1, leftYTarget = 1, rightXTarget = 1, rightYTarget = 1;
    let smileTarget = 0, winkTarget = 0, sleepLidTarget = 0;
    let lidDroopTarget = 0, lidTiltTarget = 0, blushMood = 0;

    // 无人交互时沉静自然地偶尔移目停留（3.0s ~ 5.8s 间隔，35% 柔和回看正前方，零神经质微颤）
    if (clock >= nextGlance) {
      if (Math.random() < 0.35) {
        glanceX = 0;
        glanceY = 0;
      } else {
        glanceX = (Math.random() - 0.5) * 0.48;
        glanceY = (Math.random() - 0.5) * 0.22;
      }
      nextGlance = clock + 3.0 + Math.random() * 2.8;
    }

    const attention = clamp(1 - (clock - pointerAt - 1.8) / 2.2, 0, 1);
    const idleMix = 1 - attention;
    let lookX = targetX * attention + glanceX * idleMix;
    let lookY = targetY * attention + glanceY * idleMix;

    // 温润克制的情绪编排：下巴始终紧贴屏幕左下角，情绪主要靠眼神/歪头/腮红传达，不做突兀上下抽跳
    let droopTarget = 0;
    switch (state) {
      case 'curious':
        tilt += 3.6; lift -= 1.6;
        leftXTarget = rightXTarget = 1.02;
        leftYTarget = rightYTarget = 1.07;
        droopTarget = -0.25; blushMood = 0.12;
        break;
      case 'thinking':
        tilt -= 3.2;
        leftXTarget = rightXTarget = 1.03;
        leftYTarget = rightYTarget = 0.82;
        lidDroopTarget = 0.68;
        lidTiltTarget = 2.6;
        lookX += 0.36; lookY -= 0.42;
        break;
      case 'playful': {
        tilt += Math.sin(age * 1.6) * 1.5;
        lift -= 1.2;
        leftXTarget = 1.02; leftYTarget = 1.07;
        const pCycle = previewState === 'playful' ? (age % 3.0) : age;
        winkTarget = (pCycle > 0.38 && pCycle < 2.15) ? 1 : 0;
        blushMood = 0.38;
        break;
      }
      case 'drowsy':
        tilt += 2.8; lift += 2.2;
        leftXTarget = rightXTarget = 1.06;
        leftYTarget = rightYTarget = 0.50;
        lidDroopTarget = 1.0;
        lidTiltTarget = 5.6;
        droopTarget = 0.45;
        break;
      case 'sleeping':
        tilt += 3.8; lift += 3.8;
        leftYTarget = rightYTarget = 0.04;
        squash += Math.sin(age * 1.3) * 0.005;
        lookX = lookY = 0; droopTarget = 1; sleepLidTarget = 1;
        break;
      case 'waking':
        lift -= 1.4 * Math.sin(Math.min(age / 2.0, 1) * Math.PI);
        leftYTarget = rightYTarget = 1.08;
        droopTarget = -0.45;
        break;
      case 'happy':
        smileTarget = 1; droopTarget = -0.22; blushMood = 0.58;
        lift -= 1.0;
        break;
      case 'surprised':
        tilt -= 1.0;
        lift -= 1.4;
        leftXTarget = rightXTarget = 1.10;
        leftYTarget = rightYTarget = 1.12;
        droopTarget = -0.55; blushMood = 0.50;
        break;
    }

    // 临界阻尼弹簧平滑过渡：柔和连贯、零突兀回弹
    const droop = spring('droop', droopTarget, dt, 62, 16.5);
    const mood = moods[state] || moods.idle;
    const energy = spring('energy', mood.energy, dt, 62, 16.5);
    tilt = spring('tilt', tilt, dt, 62, 16.5);
    lift = spring('lift', lift, dt, 68, 17.5);
    squash = spring('squash', squash, dt, 70, 18);

    const eyeStiff = state === 'surprised' ? 155 : 115;
    const eyeDamp = state === 'surprised' ? 19 : 22;
    const leftX = spring('leftX', leftXTarget, dt, eyeStiff, eyeDamp);
    const leftY = spring('leftY', leftYTarget, dt, eyeStiff, eyeDamp);
    const rightX = spring('rightX', rightXTarget, dt, eyeStiff, eyeDamp);
    const rightY = spring('rightY', rightYTarget, dt, eyeStiff, eyeDamp);

    const smile = clamp(spring('smile', smileTarget, dt, 115, 20.5), 0, 1);
    const wink = clamp(spring('wink', winkTarget, dt, 125, 21), 0, 1);
    const sleepLid = clamp(spring('sleepLid', sleepLidTarget, dt, 80, 18), 0, 1);
    const lidDroop = clamp(spring('lidDroop', lidDroopTarget, dt, 82, 18.5), 0, 1);
    const lidTilt = spring('lidTilt', lidTiltTarget, dt, 82, 18.5);
    const switchScale = spring('switchScale', switchRevealReady ? 1 : 0.968, dt, 78, 17.6);
    const switchLift = spring('switchLift', switchRevealReady ? 0 : 18, dt, 78, 17.6);
    const switchOpacity = clamp(spring('switchOpacity', switchRevealReady ? 1 : 0, dt, 128, 22.6), 0, 1);

    // C² 近临界阻尼软弹点击通道（ζ ≈ 0.85）：单次丝滑麻薯按压回位，连点无余振叠加与拍频抽动
    const pokeSteps = Math.max(1, Math.ceil(dt / 0.008));
    const pokeStep = dt / pokeSteps;
    const forceDecay = Math.exp(-pokeStep * 24);
    const pokeSqTarget = pokePressed ? -0.024 : 0;
    const pokeYTarget = pokePressed ? 3.2 : 0;
    const pokeTiltTarget = pokePressed ? pokePressDir * 1.3 : 0;
    const pokeXTarget = pokePressed ? pokePressDir * 2.0 : 0;
    for (let i = 0; i < pokeSteps; i++) {
      springs.pokeSquash.velocity += ((pokeSqTarget - springs.pokeSquash.value) * 135 - springs.pokeSquash.velocity * 20.0 + forcePokeSquash) * pokeStep;
      springs.pokeSquash.value += springs.pokeSquash.velocity * pokeStep;
      springs.pokeY.velocity += ((pokeYTarget - springs.pokeY.value) * 118 - springs.pokeY.velocity * 18.8 + forcePokeY) * pokeStep;
      springs.pokeY.value += springs.pokeY.velocity * pokeStep;
      springs.pokeTilt.velocity += ((pokeTiltTarget - springs.pokeTilt.value) * 90 - springs.pokeTilt.velocity * 15.8 + forcePokeTilt) * pokeStep;
      springs.pokeTilt.value += springs.pokeTilt.velocity * pokeStep;
      springs.pokeX.velocity += ((pokeXTarget - springs.pokeX.value) * 98 - springs.pokeX.velocity * 16.8 + forcePokeX) * pokeStep;
      springs.pokeX.value += springs.pokeX.velocity * pokeStep;
      springs.pokeEnergy.velocity += ((0 - springs.pokeEnergy.value) * 72 - springs.pokeEnergy.velocity * 14.5 + forcePokeEnergy) * pokeStep;
      springs.pokeEnergy.value += springs.pokeEnergy.velocity * pokeStep;
      forcePokeSquash *= forceDecay;
      forcePokeY *= forceDecay;
      forcePokeTilt *= forceDecay;
      forcePokeX *= forceDecay;
      forcePokeEnergy *= forceDecay;
    }
    if (Math.abs(forcePokeSquash) < 1e-4) forcePokeSquash = 0;
    if (Math.abs(forcePokeY) < 1e-2) forcePokeY = 0;
    if (Math.abs(forcePokeTilt) < 1e-3) forcePokeTilt = 0;
    if (Math.abs(forcePokeX) < 1e-2) forcePokeX = 0;
    if (Math.abs(forcePokeEnergy) < 1e-3) forcePokeEnergy = 0;
    const pokeSquash = springs.pokeSquash.value;
    const pokeY = springs.pokeY.value;
    const pokeTilt = springs.pokeTilt.value;
    const pokeX = springs.pokeX.value;
    const pokeEnergy = clamp(springs.pokeEnergy.value, -0.6, 1.4);

    petGlow *= Math.exp(-dt * 1.2);
    const baseBlush = activeConfig.blushBase ?? 0;
    const blushTarget = clamp(baseBlush + Math.max(blushMood, petGlow * 0.60), 0, 0.82);
    const blushOp = clamp(spring('blush', blushTarget, dt, 72, 17), 0, 0.85);

    const play = state === 'playful' ? Math.sin(age * 2.6) * Math.sin(Math.min(age / 3.8, 1) * Math.PI) : 0;
    const stretch = state === 'waking' ? Math.sin(Math.min(age / 2.2, 1) * Math.PI) : 0;

    // GPU 合成层驱动：全部位图通过 HTML CSS translate3d/rotate/scale 在合成线程运行，零 SVG 光栅重绘、零主线程 Layout！
    if (activeConfig.kind === 'layered') {
      const inertia = clamp(-(springs.tilt.velocity + springs.pokeTilt.velocity * 0.45) * 0.07, -2.5, 2.5);
      const tuftTarget = mood.tuft + x * 3.4 * energy + breath * 1.3 * energy - droop * 8
        + inertia + play * 3.2 + stretch * 2.5 + pokeEnergy * 7.2 * reactionTuft;
      const tuft = spring('tuft', clamp(tuftTarget, -12, 12), dt, 58, 15.5);
      const earTarget = mood.ear - x * 2.6 * energy + Math.sin(clock * 1.15 - 0.45) * 1.2 * energy
        + droop * 5.2 + inertia * 0.6 - play * 1.8 - stretch * 1.6
        + pokeEnergy * 4.8 * reactionEar;
      const ear = spring('ear', clamp(earTarget, -7.5, 9), dt, 50, 14.5);
      const bowTarget = mood.bow + ear * 0.35 + breath * 0.45 * energy - droop * 2.6
        + pokeEnergy * 3.8 * reactionBow;
      const bow = spring('bow', clamp(bowTarget, -6.5, 6.5), dt, 75, 17);

      const angle = tilt + x * 2.0 + pokeTilt;
      const shiftX = x * 6.0 + pokeX;
      const shiftY = softClampShiftY(lift + y * 1.4 + pokeY + switchLift, -8.0, -12.0, 18, 24);
      const totalSquash = clamp(squash + pokeSquash, 0.945, 1.05);
      const sx = switchScale / totalSquash;
      const sy = switchScale * totalSquash;

      writeTransform(parts.head, 'head', `translate3d(${pct(shiftX)},${pct(shiftY)},0) rotate(${fmtDeg(angle)}deg) scale(${fmtScale(sx)},${fmtScale(sy)})`);
      writeTransform(parts.tuft, 'tuft', `rotate(${fmtDeg(tuft)}deg)`);
      writeTransform(parts.ear, 'ear', `rotate(${fmtDeg(ear)}deg)`);
      writeTransform(parts['ear-left'], 'earLeft', `rotate(${fmtDeg(-ear)}deg)`);
      const earRadians = (ear * Math.PI) / 180;
      const bowDx = 28 * (Math.cos(earRadians) - 1);
      const bowDy = 28 * Math.sin(earRadians);
      writeTransform(parts.bow, 'bow', `translate3d(${pct(bowDx)},${pct(bowDy)},0) rotate(${fmtDeg(bow)}deg)`);
    } else {
      // Krea 无描边立绘：下巴始终稳稳贴地（软上限渐近 <= 11.5 单位，永不硬顶死也不露底边），柔润弹性微弹
      const angle = tilt + x * 2.0 + play * 1.0 + pokeTilt;
      const shiftX = x * 6.2 + play * 2.0 + pokeX;
      const shiftY = softClampShiftY(lift + y * 1.4 + pokeY + switchLift, -7.5, -11.5, 18, 22);
      const totalSquash = clamp(squash + pokeSquash, 0.945, 1.05);
      const sx = switchScale / totalSquash;
      const sy = switchScale * totalSquash;
      writeTransform(parts.head, 'head', `translate3d(${pct(shiftX)},${pct(shiftY)},0) rotate(${fmtDeg(angle)}deg) scale(${fmtScale(sx)},${fmtScale(sy)})`);
    }

    // 切换淡入透明度写入（到位后清空内联值保持与默认 opacity:1 完全一致）
    writeOpacity(parts.head, 'headOp', switchOpacity >= 0.995 ? '' : fmt(switchOpacity));

    // 腮红脏检查写入
    writeOpacity(parts.blush, 'blushOp', fmt(blushOp));

    // 临界阻尼视线追视 + 球面 3D 远眼水平透视压缩（纯 HTML GPU 层，0 Layout）
    const gazeStiff = state === 'drowsy' ? 48 : 108;
    const gazeDamp = state === 'drowsy' ? 15 : 21.5;
    const gazeNormX = clamp(spring('gazeX', clamp(lookX, -1, 1), dt, gazeStiff, gazeDamp), -1.05, 1.05);
    const gazeNormY = clamp(spring('gazeY', clamp(lookY, -1, 1), dt, gazeStiff, gazeDamp), -1.05, 1.05);
    writeTransform(parts.gaze, 'gaze', `translate3d(${pct(gazeNormX * 20)},${pct(gazeNormY * 13)},0)`);

    // 自然单/双眨眼调度（柔顺快闭缓睁，彻底移除眨眼后橡胶抖动）
    if (state !== 'sleeping' && (clock >= nextBlink || clock >= doubleBlinkAt)) {
      const second = clock >= doubleBlinkAt;
      blinkStart = clock;
      blinkDuration = state === 'drowsy' ? 0.50 : second ? 0.19 : 0.23;
      doubleBlinkAt = !second && state !== 'drowsy' && Math.random() < 0.16 ? clock + 0.34 : Infinity;
      nextBlink = clock + (state === 'drowsy' ? 2.2 : 3.2) + Math.random() * 3.8;
    }

    for (const side of ['left', 'right']) {
      const eye = side === 'left' ? activeConfig.leftEye : activeConfig.rightEye;
      const geom = eyeGeoms[side];
      if (!eye || !geom) continue;

      // 3D 球面透视：向右看时右眼自然微收窄、左眼微舒展，形成立体转头观感。
      const perspX = side === 'right'
        ? 1 - Math.max(0, gazeNormX) * 0.13 + Math.max(0, -gazeNormX) * 0.04
        : 1 - Math.max(0, -gazeNormX) * 0.13 + Math.max(0, gazeNormX) * 0.04;
      const perspY = 1 - Math.abs(gazeNormY) * 0.025;

      // 柔顺自然眨眼曲线（约 85ms 轻闭 + 20ms 轻合 + 125ms 缓睁）；俏皮态右眼温柔 wink
      const phase = (clock - blinkStart - (side === 'right' ? 0.010 : 0)) / blinkDuration;
      const blink = phase < 0 || phase >= 1 ? 1
        : phase < 0.36 ? 1 - smoothstep(phase / 0.36)
        : phase < 0.45 ? 0 : smoothstep((phase - 0.45) / 0.55);
      const sideWink = side === 'right' ? wink : 0;
      const baseSx = side === 'left' ? leftX : rightX;
      const baseSy = side === 'left' ? leftY : rightY;
      const open = baseSy * blink * (1 - smile) * (1 - sideWink);

      // 宽过渡丝滑融变：胶囊柔和收窄淡出与饱满笑眼弧柔和浮现平滑衔接，零闪跳、零双线
      const eyeShown = smoothstep(clamp((open - 0.14) / 0.34, 0, 1));
      const lidOp = smoothstep(clamp((0.46 - open) / 0.30, 0, 1));

      const blinkWiden = 1 + Math.max(0, 1 - Math.min(1, open)) * 0.05;
      const sx = baseSx * perspX * blinkWiden;
      const sy = Math.max(0.03, open * perspY);

      // 柔和压扁眯眼（犯困/思考）：保持纯圆角胶囊不露直角，外眼角轻柔微垂（左负右正 / \）并略微下沉贴合上眼皮重力
      const eyeTilt = side === 'left' ? -lidTilt : lidTilt;
      const eyeDropUnits = lidDroop * Math.max(0, 1 - sy) * geom.ry * 0.36;
      const eyeDropSocketPct = (eyeDropUnits / (geom.ry * 2)) * 100;

      writeOpacity(parts[`eye-${side}`], `eyeOp-${side}`, fmt(eyeShown));
      if (eyeShown > 0.002) {
        const hasSoftTilt = Math.abs(eyeTilt) > 0.04 || Math.abs(eyeDropSocketPct) > 0.05;
        const eyeTx = hasSoftTilt
          ? `translate3d(0,${fmt(eyeDropSocketPct)}%,0) rotate(${fmtDeg(eyeTilt)}deg) scale(${fmtScale(sx)},${fmtScale(sy)})`
          : `scale(${fmtScale(sx)},${fmtScale(sy)})`;
        writeTransform(parts[`eye-${side}`], `eyeTx-${side}`, eyeTx);
      }

      // 柔和上眼睑细弧：沿压扁后胶囊上缘紧贴随动，眨眼或入睡时随胶囊同步淡出避免双线重叠
      const droopEl = parts[`lid-droop-${side}`];
      const droopVis = lidDroop * eyeShown;
      const droopOpStr = droopVis <= 0.002 ? '0' : fmt(droopVis);
      writeOpacity(droopEl, `droopOp-${side}`, droopOpStr);
      if (droopVis > 0.002) {
        const eyeDropLidPct = (eyeDropUnits / geom.vbH) * 100;
        const localRimPct = ((-sy * geom.ry + geom.ry * 0.06) / geom.vbH) * 100;
        const droopAngle = eyeTilt * 1.18;
        writeTransform(
          droopEl,
          `droopTx-${side}`,
          `translate(-50%,-50%) translate3d(0,${fmt(eyeDropLidPct)}%,0) rotate(${fmtDeg(droopAngle)}deg) translate3d(0,${fmt(localRimPct)}%,0) scale(${fmtScale(sx)},1)`
        );
      }

      // 仅在闭眼/笑眼弧可见时更新预烘焙静态矢量容器的透明度与变换（全程 0 SVG 属性写入、0 Layout！）
      const lidOpStr = lidOp <= 0.002 ? '0' : fmt(lidOp);
      writeOpacity(parts[`lid-${side}`], `lidOp-${side}`, lidOpStr);
      if (lidOp > 0.002) {
        const joy = clamp(Math.max(smile, sideWink), 0, 1);
        const smileVis = smoothstep(clamp((joy - 0.15) / 0.55, 0, 1));
        const sleepVis = 1 - smileVis;
        writeOpacity(parts[`lid-smile-${side}`], `lidSmileOp-${side}`, smileVis <= 0.002 ? '0' : fmt(smileVis));
        writeOpacity(parts[`lid-sleep-${side}`], `lidSleepOp-${side}`, sleepVis <= 0.002 ? '0' : fmt(sleepVis));
        if (sleepVis > 0.002) {
          // 普通眨眼时低平柔弧（scaleY 0.48），睡眠时舒展为安详 ∪ 弧（scaleY 1.0）
          const sleepCurveY = 0.48 + sleepLid * 0.52;
          writeTransform(parts[`lid-sleep-${side}`], `lidSleepTx-${side}`, `scale(1,${fmt(sleepCurveY)})`);
        }

        const lidRot = sideWink > 0.15 ? -4.0 * sideWink : 0;
        const lidTx = Math.abs(lidRot) > 0.05
          ? `translate(-50%,-50%) rotate(${fmt(lidRot)}deg) scale(${fmt(perspX)},1)`
          : `translate(-50%,-50%) scale(${fmt(perspX)},1)`;
        writeTransform(parts[`lid-${side}`], `lidTx-${side}`, lidTx);
      }
    }
  }

  // 初始挂载当前样式、按需延迟增强外观页静态缩略图并同步动画状态；其余款式立绘仅在外观页可见后再预解码
  setAttr(host, 'data-state', state);
  renderStyle(requestedStyle, { animate: false });
  setupLazyStyleThumbnails();
  sync();

  // 对外暴露只读样式清单与即时热切换辅助（零重载、与 html[data-mascot-style] 双向兼容且不回写 html 属性）
  globalThis.launcherMascot = Object.freeze({
    styles: STYLE_IDS,
    configs: FROZEN_CONFIGS,
    getStyle: () => requestedStyle,
    getRenderedStyle: () => renderedStyle,
    setStyle: (next) => applyStyle(next, { animate: active() }),
    hydrateThumbnails: () => hydrateStyleThumbnails(),
  });
})();
