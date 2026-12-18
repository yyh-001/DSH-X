(() => {
  const canvas = document.querySelector('.water-surface');
  if (!canvas) return;
  let gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' });
  if (!gl) { canvas.hidden = true; return; }
  let loseExt = gl.getExtension?.('WEBGL_lose_context') || null;
  const vertex = `attribute vec2 position; void main(){gl_Position=vec4(position,0.,1.);}`;
  const fragment = `
    precision mediump float;
    uniform vec2 resolution;
    uniform float time;
    uniform float night;
    uniform vec3 uTop;
    uniform vec3 uMid;
    uniform vec3 uDeep;
    uniform vec3 uFoam;
    uniform float uActiveRipples;
    uniform vec3 ripples[6];
    vec2 hash(vec2 p) {
      return fract(sin(vec2(dot(p,vec2(127.1,311.7)),dot(p,vec2(269.5,183.3))))*43758.5453);
    }
    float caustic(vec2 p,float t) {
      vec2 cell=floor(p), f=fract(p);
      float first=8.,second=8.;
      for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++) {
        vec2 n=vec2(float(i),float(j));
        vec2 h=hash(cell+n);
        vec2 point=.5+.34*sin(6.2831*h+t*.32);
        vec2 d=n+point-f;
        float distance=dot(d,d);
        if(distance<first){second=first;first=distance;}
        else if(distance<second){second=distance;}
      }
      return exp(-max(0.,sqrt(second)-sqrt(first))*22.);
    }
    void main(){
      vec2 uv=gl_FragCoord.xy/resolution;
      vec2 p=gl_FragCoord.xy/min(resolution.x,resolution.y);
      vec2 warped=p;
      float rings=0.;
      if(uActiveRipples>.5){
        for(int i=0;i<6;i++){
          float age=time-ripples[i].z;
          if(age<0.||age>=3.5)continue;
          vec2 delta=p-ripples[i].xy;
          float d=length(delta);
          float radius=age*.12;
          float envelope=exp(-pow((d-radius)*27.,2.))*(1.-age/3.5);
          float wave=sin((d-radius)*100.);
          warped+=delta/max(d,.001)*wave*envelope*.009;
          rings+=wave*envelope*.055;
        }
      }
      vec2 q=warped*4.3;
      q+=vec2(sin(p.y*5.+time*.17),cos(p.x*4.-time*.13))*.34;
      float a=caustic(q,time);
      float b=caustic(q*1.14+vec2(.6,.9),time+2.);
      float light=pow(a*.65+b*.35,1.6);
      float swell=sin(p.x*3.+p.y*2.+time*.18)*.5+.5;
      float calm=exp(-dot((uv-vec2(.5,.52))*vec2(2.,3.),(uv-vec2(.5,.52))*vec2(2.,3.)));
      if(night>.5){
        // 深色水面从当前主题的 --water-deep / --water-mid / --water-top / --water-foam 派生，
        // 焦散压低一档，把亮点留给月光带，六套暗色主题各有和谐夜色氛围。
        float moonPath=exp(-pow((uv.x-.64+uv.y*.08+sin(uv.y*8.+time*.12)*.018)/(.14+uv.y*.16),2.));
        float glint=pow(clamp(a*.65+b*.35,0.,1.),2.2);
        float sparkle=pow(glint,2.)*(.6+.4*sin(q.x*8.+q.y*6.+time*.9));
        vec3 baseGrad=mix(uDeep,uMid,clamp(.25+uv.y*.5,0.,1.));
        vec3 darkWater=mix(baseGrad,uTop,.22+uv.y*.22+swell*.18);
        darkWater+=uFoam*.15*light*(.22+moonPath*.78);
        darkWater+=uFoam*.34*glint*moonPath*.85;
        darkWater+=uFoam*.20*sparkle*moonPath;
        darkWater+=uFoam*.14*rings;
        darkWater=mix(darkWater,uMid,calm*.20);
        gl_FragColor=vec4(darkWater,1.);
        return;
      }
      vec3 base=mix(uDeep,uMid,clamp(.35+uv.y*.38,0.,1.));
      vec3 color=mix(base,uTop,.30+uv.y*.26+swell*.16);
      color=mix(color,uFoam,clamp(light*.22,0.,1.));
      color+=uFoam*rings*.55;
      // 中央控件区背后保留柔和静水区，避免文字与涟漪争抢视线。
      color=mix(color,uFoam,calm*.36);
      gl_FragColor=vec4(color,1.);
    }`;
  function compile(context, type, source) {
    const shader = context.createShader(type);
    context.shaderSource(shader, source); context.compileShader(shader);
    if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) { console.warn('Water shader:', context.getShaderInfoLog(shader)); context.deleteShader(shader); return null; }
    return shader;
  }
  const UNIFORM_NAMES = ['resolution','time','night','uTop','uMid','uDeep','uFoam','uActiveRipples','ripples[0]'];
  let program = null, buffer = null, uniforms = null;
  function initResources() {
    if (!gl || gl.isContextLost?.()) return false;
    const vs = compile(gl, gl.VERTEX_SHADER, vertex);
    const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return false;
    }
    const nextProgram = gl.createProgram();
    gl.attachShader(nextProgram, vs); gl.attachShader(nextProgram, fs); gl.linkProgram(nextProgram);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(nextProgram, gl.LINK_STATUS)) {
      gl.deleteProgram(nextProgram);
      return false;
    }
    gl.useProgram(nextProgram);
    const nextBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, nextBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(nextProgram, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    program = nextProgram;
    buffer = nextBuffer;
    uniforms = Object.fromEntries(UNIFORM_NAMES.map(n => [n, gl.getUniformLocation(nextProgram, n)]));
    return true;
  }
  if (!initResources()) { canvas.hidden = true; return; }
  const ripples=new Float32Array(18);for(let i=0;i<6;i++)ripples[i*3+2]=-20;
  const shared=globalThis.launcherMotion;
  const reduced=shared?null:matchMedia('(prefers-reduced-motion: reduce)');
  // 和看板娘共用 motion.js 的 60fps 帧时钟，同一拍改完只交一帧；没有它时（单独嵌入）退回自己按 24fps 节流的 rAF。
  const onFrame=shared?.onFrame||(fn=>{let id=requestAnimationFrame(function loop(t){fn(t);if(id)id=requestAnimationFrame(loop);});return()=>{cancelAnimationFrame(id);id=0;};});
  const minStep=shared?.onFrame?0:1000/24;
  const IDLE_RELEASE_MS = Number.isFinite(Number(globalThis.__WATER_IDLE_RELEASE_MS__))
    ? Math.max(0, Number(globalThis.__WATER_IDLE_RELEASE_MS__))
    : 30000;
  let stopFrames=null,last=0,time=0,slot=0,lastRipple=-1,lost=false,releasedByIdle=false,releaseTimer=null;
  const palette={
    top:[0.86,0.93,0.98],
    mid:[0.77,0.87,0.96],
    deep:[0.68,0.80,0.91],
    foam:[0.95,0.98,1.0],
  };
  /** 把 CSS 令牌里的 #rgb / #rrggbb / rgb() 转成归一化 vec3，解析失败时回退安全值。 */
  function parseCssColor(raw, fallback) {
    const text = String(raw || '').trim();
    if (!text) return fallback;
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
    if (hex) {
      const h = hex[1];
      const v = h.length === 3
        ? [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]
        : [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      return [v[0] / 255, v[1] / 255, v[2] / 255];
    }
    const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i.exec(text);
    if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255];
    return fallback;
  }
  function readPalette() {
    const dark = document.documentElement.dataset.colorScheme === 'dark';
    const styles = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
    const read = (name, fallback) => parseCssColor(styles?.getPropertyValue?.(name), fallback);
    palette.top = read('--water-top', dark ? [0.09, 0.17, 0.28] : [0.86, 0.93, 0.98]);
    palette.mid = read('--water-mid', dark ? [0.06, 0.12, 0.22] : [0.77, 0.87, 0.96]);
    palette.deep = read('--water-deep', dark ? [0.04, 0.07, 0.14] : [0.68, 0.80, 0.91]);
    palette.foam = read('--water-foam', dark ? [0.55, 0.74, 1.0] : [0.95, 0.98, 1.0]);
  }
  // 设置/子页采用半透明毛玻璃外壳，水面在页面四周和玻璃背后仍可见，因此不再因 subpage-open 冻结；
  // 仅在真正被遮挡/不可见（隐藏背景、内部 DSH 标签覆盖、窗口最小化、失焦空闲或减少动态）时停循环。
  const isHiddenForContext=()=>document.hidden
    ||document.documentElement.classList.contains('background-hidden')
    ||document.documentElement.classList.contains('internal-dsh-active');
  const isObscured=()=>lost||isHiddenForContext();
  const active=()=>!isObscured()
    &&(shared?.reduced?!shared.reduced():(!reduced.matches&&!document.documentElement.classList.contains('reduce-motion')&&document.documentElement.dataset.reduceMotion!=='true'))
    &&!document.documentElement.classList.contains('launcher-idle');
  function clearReleaseTimer(){
    if(releaseTimer!==null){if(typeof clearTimeout==='function')clearTimeout(releaseTimer);releaseTimer=null;}
  }
  function releaseContext(){
    releaseTimer=null;
    if(!isHiddenForContext()||lost||releasedByIdle||!gl)return;
    releasedByIdle=true;
    stopFrames?.();stopFrames=null;last=0;
    if(!gl.isContextLost?.()){
      if(buffer)gl.deleteBuffer(buffer);
      if(program)gl.deleteProgram(program);
    }
    program=null;buffer=null;uniforms=null;
    canvas.hidden=true;
    if(!loseExt)loseExt=gl.getExtension?.('WEBGL_lose_context')||null;
    if(loseExt?.loseContext){
      loseExt.loseContext();
    }else{
      lost=true;
      gl=null;
    }
  }
  function scheduleContextRelease(){
    if(releaseTimer!==null||lost||releasedByIdle||typeof setTimeout!=='function')return;
    releaseTimer=setTimeout(releaseContext,IDLE_RELEASE_MS);
  }
  function restoreContext(){
    if(!releasedByIdle&&!lost)return;
    if(loseExt?.restoreContext){
      loseExt.restoreContext();
      return;
    }
    if(!gl){
      gl=canvas.getContext('webgl',{alpha:false,antialias:false,depth:false,powerPreference:'low-power'});
      loseExt=gl?.getExtension?.('WEBGL_lose_context')||null;
    }
    if(!gl||!initResources()){canvas.hidden=true;return;}
    lost=false;releasedByIdle=false;canvas.hidden=false;
    sizeCanvas();draw();
    if(active())stopFrames=onFrame(tick);
  }
  function draw(){
    if(!gl||lost||!program||!uniforms||gl.isContextLost?.())return;
    let activeRipples=0;
    for(let i=0;i<6;i++){
      const age=time-ripples[i*3+2];
      if(age>=0&&age<3.5)activeRipples+=1;
    }
    gl.uniform2f(uniforms.resolution,canvas.width,canvas.height);
    gl.uniform1f(uniforms.time,time);
    gl.uniform1f(uniforms.night,document.documentElement.dataset.colorScheme==='dark'?1:0);
    gl.uniform3fv(uniforms.uTop,palette.top);
    gl.uniform3fv(uniforms.uMid,palette.mid);
    gl.uniform3fv(uniforms.uDeep,palette.deep);
    gl.uniform3fv(uniforms.uFoam,palette.foam);
    gl.uniform1f(uniforms.uActiveRipples,activeRipples);
    if(activeRipples>0)gl.uniform3fv(uniforms['ripples[0]'],ripples);
    gl.drawArrays(gl.TRIANGLES,0,6);
  }
  function sizeCanvas(){
    const scale=Math.min(1,560/Math.max(innerWidth,innerHeight));
    canvas.width=Math.max(1,Math.round(innerWidth*scale));canvas.height=Math.max(1,Math.round(innerHeight*scale));
    if(gl&&!lost&&!gl.isContextLost?.())gl.viewport(0,0,canvas.width,canvas.height);
  }
  function resize(){
    sizeCanvas();
    if(!isObscured())draw();
  }
  function tick(now){
    if(!active()){stopFrames?.();stopFrames=null;return;}
    if(!last)last=now;
    if(now-last>=minStep&&now>last){time+=Math.min((now-last)/1000,.1);last=now;draw();}
  }
  function sync(){
    readPalette();
    stopFrames?.();stopFrames=null;last=0;
    if(isHiddenForContext()){
      scheduleContextRelease();
      return;
    }
    clearReleaseTimer();
    if(releasedByIdle||(lost&&loseExt?.restoreContext)){
      restoreContext();
      return;
    }
    if(!isObscured())draw();
    if(active())stopFrames=onFrame(tick);
  }
  const onPointerDown = e => {
    if(!active()||e.button!==0||time-lastRipple<.08||e.target?.closest?.('button,a,input,select,textarea,.card,.shell,nav'))return;
    const size=Math.min(innerWidth,innerHeight);
    ripples[slot*3]=e.clientX/size;ripples[slot*3+1]=(innerHeight-e.clientY)/size;ripples[slot*3+2]=time;
    slot=(slot+1)%6;lastRipple=time;
  };
  window.addEventListener('pointerdown',onPointerDown,{passive:true});
  const obs = new MutationObserver(sync);
  obs.observe(document.documentElement,{attributes:true,attributeFilter:['class','data-color-scheme','data-theme','data-theme-preset']});
  document.addEventListener('visibilitychange',sync);
  let unsubReduce = null;
  if(shared?.onReduceChange) unsubReduce = shared.onReduceChange(sync);
  else if(reduced?.addEventListener) {
    reduced.addEventListener('change',sync);
    unsubReduce = () => reduced.removeEventListener?.('change',sync);
  }
  window.addEventListener('resize',resize);
  // 供主题/明暗切换回调在 View Transitions 截帧前同步重绘水面，保证背景与界面同一帧切换配色。
  window.syncWaterBackdrop = sync;
  canvas.addEventListener('webglcontextlost',(event)=>{
    clearReleaseTimer();
    lost=true;canvas.hidden=true;
    stopFrames?.();stopFrames=null;last=0;
    program=null;buffer=null;uniforms=null;
    if(releasedByIdle){
      event?.preventDefault?.();
      return;
    }
    if(window.syncWaterBackdrop===sync) delete window.syncWaterBackdrop;
    obs.disconnect();
    unsubReduce?.();
    window.removeEventListener('pointerdown',onPointerDown);
    window.removeEventListener('resize',resize);
    document.removeEventListener('visibilitychange',sync);
  });
  canvas.addEventListener('webglcontextrestored',()=>{
    lost=false;releasedByIdle=false;
    if(!gl)gl=canvas.getContext('webgl',{alpha:false,antialias:false,depth:false,powerPreference:'low-power'});
    if(!gl||!initResources()){canvas.hidden=true;return;}
    canvas.hidden=false;
    readPalette();sizeCanvas();
    if(!isObscured())draw();
    if(active())stopFrames=onFrame(tick);
  });
  sizeCanvas();sync();
})();
