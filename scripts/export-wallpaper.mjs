import { mkdir, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.resolve(root, 'release/wallpaper/DSH-X');
await rm(path.join(output, 'assets/mascot'), { recursive: true, force: true });
await mkdir(path.join(output, 'assets/mascot'), { recursive: true });

for (const name of ['terminal.css', 'wallpaper.js', 'ambient.js', 'spectrum.js', 'intro.js', 'project.json', 'preview.jpg']) {
  await copyFile(path.join(root, 'wallpaper', name), path.join(output, name));
}
// 导出独立壁纸包自带完整 assets/，剥离源码目录直开用的 onerror 回退属性，保持纯静态标签。
const indexHtml = (await readFile(path.join(root, 'wallpaper/index.html'), 'utf8'))
  .replace(/\s+onerror="[^"]*"/g, '');
await writeFile(path.join(output, 'index.html'), indexHtml);

await copyFile(path.join(root, 'src/public/background-character.png'), path.join(output, 'assets/background-character.png'));
// 壁纸动效仅由 Wallpaper Engine 自身开关控制，剥离导出副本中的系统 prefers-reduced-motion 禁用块。
const mascotCss = (await readFile(path.join(root, 'src/public/mascot.css'), 'utf8'))
  .replace(/\r?\n?@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\}\s*\}/g, '');
await writeFile(path.join(output, 'assets/mascot.css'), mascotCss);

await copyFile(path.join(root, 'LICENSE'), path.join(output, 'LICENSE'));
// 三款 SVG 看板娘不在仓库许可范围内，独立壁纸包也需附带第三方声明。
await copyFile(path.join(root, 'THIRD-PARTY-NOTICES.md'), path.join(output, 'THIRD-PARTY-NOTICES.md'));

// 看板娘脚本会预加载整个注册表，壁纸选择器未列出的 SVG 也要一起复制。
for (const name of [
  'head-v8.webp', 'tuft-v8.webp', 'bow-v8.webp', 'ear-v8.webp',
  'head-v9.webp', 'tuft-v9.webp', 'bow-v9.webp', 'ear-v9.webp',
  'style-big-fish.webp', 'style-whale.webp', 'style-sakura-cat.webp', 'style-kitsune.webp', 'style-cyber-fish.webp',
  'style-amber-daisy.svg', 'style-star-cat.svg', 'style-snow-dragon.svg',
]) {
  await copyFile(path.join(root, 'src/public/mascot', name), path.join(output, 'assets/mascot', name));
}

// 适配导出的看板娘脚本副本以服从 Wallpaper Engine FPS 设置（使用启动器完整 9 款注册表，原文件保持不动）。
let mascot = await readFile(path.join(root, 'src/public/mascot.js'), 'utf8');
const mascotTickRe = /const dt = last \? (?:Math\.min\(\(now - last\) \/ 1000, 0?\.035\)|clamp\(\(now - last\) \/ 1000, 0, 0?\.035\)) : 1 \/ 60;/;
if (!mascotTickRe.test(mascot)) throw new Error('看板娘动画结构已变化，请更新壁纸 FPS 适配。');
mascot = mascot.replace(
  mascotTickRe,
  `const targetFps = Number(window.wallpaperFPS) || 0;
    if (targetFps > 0 && last) {
      const minInterval = targetFps >= 58 ? 1000 / targetFps - 3.5 : 1000 / targetFps - 2.2;
      if (now - last < minInterval) { frame = requestAnimationFrame(tick); return; }
    }
    const dt = last ? clamp((now - last) / 1000, 0, 0.05) : 1 / (targetFps || 60);`
);
await writeFile(path.join(output, 'assets/mascot.js'), mascot);

// 适配导出的 WebGL 水面副本：
// 1. 服从 Wallpaper Engine FPS；
// 2. 6 套主题 × 昼夜双模式全走 720ms GPU 平滑色彩与月光带插值；
// 3. 联动系统音频低频能量（uAudio）给焦散波光叠加细腻呼吸高光。
let water = await readFile(path.join(root, 'src/public/water.js'), 'utf8');
const adaptWater = (from, to) => {
  if (!water.includes(from)) throw new Error(`水面结构已变化，缺少片段：${from}`);
  water = water.replace(from, to);
};

adaptWater('uniform float night;', 'uniform float night;\n    uniform float uAudio;');
adaptWater(
  'if(night>.5){',
  `float moonPath=exp(-pow((uv.x-.64+uv.y*.08+sin(uv.y*8.+time*.12)*.018)/(.14+uv.y*.16),2.));
      float glint=pow(clamp(a*.65+b*.35,0.,1.),2.2);
      float sparkle=pow(glint,2.)*(.6+.4*sin(q.x*8.+q.y*6.+time*.9));
      vec3 baseGrad=mix(uDeep,uMid,clamp(.25+uv.y*.5,0.,1.));
      vec3 darkWater=mix(baseGrad,uTop,.22+uv.y*.22+swell*.18);
      darkWater+=uFoam*(.16+uAudio*.10)*light*(.24+moonPath*.76);
      darkWater+=uFoam*(.36+uAudio*.18)*glint*moonPath*.85;
      darkWater+=uFoam*(.22+uAudio*.14)*sparkle*moonPath;
      darkWater+=uFoam*.16*rings;
      darkWater=mix(darkWater,uMid,calm*.18);
      if(false){`
);
adaptWater(
  'gl_FragColor=vec4(color,1.);',
  `color+=uFoam*light*uAudio*.14;
      gl_FragColor=vec4(mix(color,darkWater,clamp(night,0.,1.)),1.);`
);
adaptWater(
  "['resolution','time','night','uTop','uMid','uDeep','uFoam','uActiveRipples','ripples[0]']",
  "['resolution','time','night','uAudio','uTop','uMid','uDeep','uFoam','uActiveRipples','ripples[0]']"
);
adaptWater(
  'let frame=0,last=0,time=0,slot=0,lastRipple=-1,lost=false;',
  `let frame=0,last=0,time=0,slot=0,lastRipple=-1,lost=false;
  let nightMix=document.documentElement.dataset.colorScheme==='dark'?1:0;
  let themeFrom=nightMix,themeTarget=nightMix,themeAt=performance.now();
  const curPal={top:[0.86,0.93,0.98],mid:[0.77,0.87,0.96],deep:[0.68,0.80,0.91],foam:[0.95,0.98,1.0]};
  const fromPal={top:[0.86,0.93,0.98],mid:[0.77,0.87,0.96],deep:[0.68,0.80,0.91],foam:[0.95,0.98,1.0]};
  let palAt=performance.now(),palInit=false;`
);
adaptWater(
  '    palette.foam = read(\'--water-foam\', dark ? [0.55, 0.74, 1.0] : [0.95, 0.98, 1.0]);\n  }',
  `    palette.foam = read('--water-foam', dark ? [0.55, 0.74, 1.0] : [0.95, 0.98, 1.0]);
    if (!palInit) {
      palInit = true;
      for (const k of ['top','mid','deep','foam']) { curPal[k] = [...palette[k]]; fromPal[k] = [...palette[k]]; }
    } else {
      for (const k of ['top','mid','deep','foam']) fromPal[k] = [...curPal[k]];
      palAt = performance.now();
    }
  }`.replaceAll('\n', water.includes('\r\n') ? '\r\n' : '\n')
);
adaptWater(
  `    gl.uniform1f(uniforms.night,document.documentElement.dataset.colorScheme==='dark'?1:0);
    gl.uniform3fv(uniforms.uTop,palette.top);
    gl.uniform3fv(uniforms.uMid,palette.mid);
    gl.uniform3fv(uniforms.uDeep,palette.deep);
    gl.uniform3fv(uniforms.uFoam,palette.foam);`.replaceAll('\n', water.includes('\r\n') ? '\r\n' : '\n'),
  `    const target=document.documentElement.dataset.colorScheme==='dark'?1:0;
    const nowMs=performance.now();
    if(target!==themeTarget){themeFrom=nightMix;themeTarget=target;themeAt=nowMs;}
    if(!active()){
      nightMix=themeTarget;
      for(const k of ['top','mid','deep','foam']) curPal[k]=[...palette[k]];
    } else {
      const pN=Math.min(1,(nowMs-themeAt)/720);
      const eN=pN*pN*(3-2*pN);
      nightMix=themeFrom+(themeTarget-themeFrom)*eN;
      const pC=Math.min(1,(nowMs-palAt)/720);
      const eC=pC*pC*(3-2*pC);
      for(const k of ['top','mid','deep','foam']){
        for(let i=0;i<3;i++) curPal[k][i]=fromPal[k][i]+(palette[k][i]-fromPal[k][i])*eC;
      }
    }
    gl.uniform1f(uniforms.night,nightMix);
    gl.uniform1f(uniforms.uAudio,Math.max(0,Math.min(1,Number(window.wallpaperAudioEnergy)||0)));
    gl.uniform3fv(uniforms.uTop,curPal.top);
    gl.uniform3fv(uniforms.uMid,curPal.mid);
    gl.uniform3fv(uniforms.uDeep,curPal.deep);
    gl.uniform3fv(uniforms.uFoam,curPal.foam);`
);
adaptWater('1000/24', '1000/Math.min(window.wallpaperFPS>0?window.wallpaperFPS:30,30)-2.5');
await writeFile(path.join(output, 'assets/water.js'), water);

await writeFile(path.join(output, '使用说明.txt'), `DSH-X · 桌面终端 v2（6 主题 × 6 看板娘 × 4 字体）

导入 Wallpaper Engine：
1. 解压 ZIP 到独立文件夹。
2. 打开 Wallpaper Engine 壁纸编辑器，将本文件夹中的 index.html 拖到“创建壁纸”。
3. 保存并应用。在壁纸属性中调整昼夜模式、色彩主题、看板娘角色、排版字体、光尘粒子、时间与频谱。

亮点功能：
- 3 种画面模式随心切（标准终端：完整字标与遥测信息 / 精简模式：仅留纯净时钟、无字频谱与看板娘 / 纯粹模式：彻底零文字，只留水面光尘与看板娘），Wallpaper Engine 属性与右下角「定制 · STUDIO」均支持一键切换。
- 6 套色彩主题 × 明暗双模式（深海蓝 / 琥珀暖纸 / 松林苔绿 / 星云紫韵 / 浅樱暮霞 / 极简石墨），WebGL 水面、月光带、氛围微粒与终端 UI 均支持 720ms 液态平滑过渡。
- 6 款活体互动看板娘（原版分层骨骼经典大肥鱼 / 萌耳大肥鱼 / 深海星鲸 / 樱花白猫 / 翠林茶狐 / 星夜机娘鱼），支持 3D 眼动追视、自然眨眼、C² 软弹点击笑眼、连戳惊喜与无缝交叉淡化切换，鼠标悬浮零抖动。
- 4 套排版字体（精密终端 / 书卷衬线 / 圆润亲和 / 极客等宽），即时重塑巨幅字标与时钟气质。
- 主题专属氛围粒子与指针轻视差（樱花花瓣、深海光泡、松林萤火、暖纸光尘、星云微星、极简光点）。
- 4 层天文观测星环（外环 60 秒实时游标 + 音频呼吸能量环）+ 逐位翻转时钟 + 峰值保持 32 段音乐频谱。
- 右下角「定制 · STUDIO」可直接在桌面上快速试换主题、看板娘与字体；右上角一键切换昼夜。
- 完全离线运行、零网络请求；宿主暂停、隐藏或减弱动画时自动停帧（0 CPU/GPU）。

重新导出：node scripts/export-wallpaper.mjs
来源：https://github.com/yyh-001/DSH-X
`);
console.log(output);
