// 内置 6 种庆祝效果。统一契约：(ctx, payload) => cleanup
// 一切 DOM 只挂 ctx.root（一次性 overlay），不改业务组件 DOM、不依赖组件重渲染。
// ctx = { root, level, reducedMotion, assetUrl(assetId) }
// payload = { level, at, todo, item?, anchor?, params }

const COLORS = ['#2eaadc', '#eb5757', '#0f7b6c', '#dfab01'];
const GREEN = '#0f7b6c';
const TEXT = '#37352f';

const mk = (tag, css) => {
  const el = document.createElement(tag);
  el.style.cssText = css;
  return el;
};

// L0 参数：设置页可填 {"duration": 1200} 覆盖默认时长（200-6000ms）
const dur = (payload, fallback) => {
  const n = Number(payload.params?.duration);
  return Number.isFinite(n) && n >= 200 && n <= 6000 ? n : fallback;
};

// 触发锚点：优先用触发元素的 rect，否则屏幕中下方
const anchorOf = (payload) => {
  const a = payload.anchor;
  if (a && typeof a.left === 'number') {
    return { x: a.left + a.width / 2, y: a.top + a.height / 2 };
  }
  return { x: window.innerWidth / 2, y: window.innerHeight * 0.62 };
};

const cleanupFor = (root, nodes, timers = [], raf = 0) => () => {
  timers.forEach(clearTimeout);
  if (raf) cancelAnimationFrame(raf);
  nodes.forEach((n) => { try { n.remove(); } catch { /* 已移除 */ } });
  if (!root.children.length) { /* overlay 由 runtime 复用，不在这里删 */ }
};

// ---------- A1 ✓ 描边 + 划过 + 一句夸 ----------
function a1(ctx, payload) {
  const { x, y } = anchorOf(payload);
  const nodes = [], timers = [];
  const badge = mk('div',
    `position:absolute;left:${x}px;top:${y}px;transform:translate(-50%,-50%);
     width:34px;height:34px;border-radius:50%;background:#e6f4f0;color:${GREEN};
     display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:600;
     border:1px solid #bcdcd4`);
  badge.textContent = '✓';
  ctx.root.appendChild(badge); nodes.push(badge);
  if (!ctx.reducedMotion) {
    badge.animate([{ transform: 'translate(-50%,-50%) scale(.5)', opacity: 0 },
      { transform: 'translate(-50%,-50%) scale(1.1)', opacity: 1, offset: .55 },
      { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
      { duration: 360, easing: 'cubic-bezier(.2,.8,.3,1)' });
  }
  const cheer = mk('div',
    `position:absolute;left:${x + 30}px;top:${y - 8}px;font-size:12px;font-weight:500;
     color:${GREEN};background:#fff;border:1px solid #bcdcd4;border-radius:4px;padding:2px 8px`);
  cheer.textContent = '漂亮 ✦';
  ctx.root.appendChild(cheer); nodes.push(cheer);
  cheer.animate([
    { opacity: 0 }, { opacity: 1, offset: .18 }, { opacity: 1, offset: .7 }, { opacity: 0 },
  ], { duration: ctx.reducedMotion ? 1100 : dur(payload, 1400), easing: 'ease-out' });
  timers.push(setTimeout(() => badge.remove(), dur(payload, 1500)));
  return cleanupFor(ctx.root, nodes, timers);
}

// ---------- A2 星屑迸点 ----------
function a2(ctx, payload) {
  const { x, y } = anchorOf(payload);
  const nodes = [], timers = [];
  if (ctx.reducedMotion) return a1(ctx, payload);
  for (let i = 0; i < 12; i++) {
    const d = mk('i',
      `position:absolute;left:${x}px;top:${y}px;width:7px;height:7px;border-radius:2px;
       background:${COLORS[i % 4]}`);
    if (i % 3 === 0) d.style.borderRadius = '50%';
    ctx.root.appendChild(d); nodes.push(d);
    const ang = (i / 12) * Math.PI * 2 + Math.random() * .4;
    const dist = 26 + Math.random() * 30;
    d.animate([
      { transform: 'translate(-50%,-50%) scale(.3) rotate(0deg)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(ang) * dist}px),calc(-50% + ${Math.sin(ang) * dist}px)) scale(1) rotate(120deg)`, opacity: 1, offset: .5 },
      { transform: `translate(calc(-50% + ${Math.cos(ang) * dist * 1.4}px),calc(-50% + ${Math.sin(ang) * dist * 1.4 + 10}px)) scale(.15) rotate(240deg)`, opacity: 0 },
    ], { duration: 700 + Math.random() * 280, easing: 'cubic-bezier(.15,.7,.3,1)' });
  }
  timers.push(setTimeout(() => nodes.forEach((n) => n.remove()), dur(payload, 1100)));
  return cleanupFor(ctx.root, nodes, timers);
}

// ---------- A3 进度填满 + 数字跳 ----------
function a3(ctx, payload) {
  const { x, y } = anchorOf(payload);
  const nodes = [], timers = [];
  const total = payload.todo?.itemCount || 0;
  const completed = payload.todo?.completedItemCount ?? total;
  const box = mk('div',
    `position:absolute;left:${x}px;top:${y + 18}px;transform:translate(-50%,0);
     width:132px;background:#fff;border:1px solid #e9e9e7;border-radius:6px;padding:8px 10px;
     box-shadow:0 1px 3px rgba(15,15,15,.06)`);
  const label = mk('div', `font-size:12px;font-weight:500;color:${TEXT};text-align:right;margin-bottom:5px`);
  label.textContent = total > 0 ? `${completed}/${total} · 事项已完成` : '事项已完成';
  const track = mk('div', 'height:3px;background:#f0efed;border-radius:2px;overflow:hidden');
  const bar = mk('i', `display:block;height:100%;width:0;background:${GREEN}`);
  track.appendChild(bar); box.append(label, track);
  ctx.root.appendChild(box); nodes.push(box);
  if (!ctx.reducedMotion) {
    bar.animate([{ width: '0%' }, { width: '100%' }],
      { duration: 820, easing: 'cubic-bezier(.2,.8,.3,1)', fill: 'forwards' });
  } else {
    bar.style.width = '100%';
  }
  box.animate([{ opacity: 0 }, { opacity: 1, offset: .15 }, { opacity: 1, offset: .75 }, { opacity: 0 }],
    { duration: dur(payload, 1600), easing: 'ease-out' });
  timers.push(setTimeout(() => box.remove(), dur(payload, 1700)));
  return cleanupFor(ctx.root, nodes, timers);
}

// ---------- B1 彩纸雨 ----------
function b1(ctx, payload) {
  if (ctx.reducedMotion) return a1(ctx, payload);
  const root = ctx.root;
  const cv = mk('canvas', 'position:absolute;inset:0');
  const w = window.innerWidth, h = window.innerHeight, dpr = window.devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  cv.style.width = w + 'px'; cv.style.height = h + 'px';
  root.appendChild(cv);
  const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const parts = Array.from({ length: 64 }, () => ({
    x: Math.random() * w, y: -Math.random() * h * 1.1,
    vx: (Math.random() - .5) * 1.4, vy: 1.3 + Math.random() * 2.3,
    pw: 3 + Math.random() * 4, ph: 5 + Math.random() * 6,
    rot: Math.random() * 6, vr: (Math.random() - .5) * .28,
    c: COLORS[Math.floor(Math.random() * 4)], circle: Math.random() > .72,
  }));
  const t0 = performance.now();
  let raf = 0, stopped = false;
  const frame = (t) => {
    if (stopped) return;
    g.clearRect(0, 0, w, h);
    for (const p of parts) {
      p.x += p.vx; p.y += p.vy; p.vy += .032; p.rot += p.vr;
      g.save(); g.translate(p.x, p.y); g.rotate(p.rot); g.fillStyle = p.c;
      if (p.circle) { g.beginPath(); g.arc(0, 0, p.pw / 2, 0, Math.PI * 2); g.fill(); }
      else g.fillRect(-p.pw / 2, -p.ph / 2, p.pw, p.ph);
      g.restore();
    }
    if (t - t0 < dur(payload, 2400)) raf = requestAnimationFrame(frame);
    else cv.remove();
  };
  raf = requestAnimationFrame(frame);
  const kicker = mk('div',
    `position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);
     font-size:19px;font-weight:500;color:${GREEN};white-space:nowrap`);
  kicker.textContent = payload.achievement?.title || '模块完成 ✦';
  root.appendChild(kicker);
  kicker.animate([{ opacity: 0 }, { opacity: 1, offset: .2 }, { opacity: 1, offset: .72 }, { opacity: 0 }],
    { duration: dur(payload, 1900), easing: 'ease-out' });
  const timer = setTimeout(() => kicker.remove(), dur(payload, 2000));
  const cleanup = cleanupFor(root, [cv, kicker], [timer]);
  return () => { stopped = true; cancelAnimationFrame(raf); cleanup(); };
}

// ---------- B2 成就卡 + 贴纸 ----------
function b2(ctx, payload) {
  const nodes = [], timers = [];
  const card = mk('div',
    `position:absolute;left:50%;bottom:64px;transform:translateX(-50%);
     display:flex;align-items:center;gap:11px;max-width:calc(100% - 32px);
     background:#fff;border:1px solid #dcdbd8;border-radius:6px;padding:9px 13px;
     box-shadow:0 2px 8px rgba(15,15,15,.07)`);
  const badge = mk('div',
    `width:28px;height:28px;flex:none;border-radius:50%;background:#e6f4f0;color:${GREEN};
     display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:600`);
  badge.textContent = '✓';
  const txt = mk('div', 'min-width:0');
  const title = mk('div', `font-size:12.5px;font-weight:500;color:${TEXT};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`);
  title.textContent = payload.achievement?.title || payload.todo?.name || '完成一件事';
  const sub = mk('div', 'font-size:11px;color:#9b9a97;margin-top:1px');
  const cnt = payload.todo?.itemCount;
  sub.textContent = payload.achievement?.reason || `完成于 ${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}${cnt ? ` · 共 ${cnt} 条记录` : ''}`;
  txt.append(title, sub); card.append(badge, txt);

  const assetId = payload.params?.asset_id || 'asset_builtin_crane';
  const url = ctx.assetUrl(assetId);
  if (url) {
    const img = mk('img', 'width:40px;height:40px;flex:none;object-fit:contain');
    img.src = url; img.alt = '';
    img.onerror = () => img.remove();
    card.appendChild(img); nodes.push(img);
  }
  ctx.root.appendChild(card); nodes.push(card);
  if (!ctx.reducedMotion) {
    card.animate([
      { opacity: 0, transform: 'translate(-50%,10px)' },
      { opacity: 1, transform: 'translate(-50%,0)', offset: .14 },
      { opacity: 1, transform: 'translate(-50%,0)', offset: .76 },
      { opacity: 0, transform: 'translate(-50%,-6px)' },
    ], { duration: dur(payload, 1900), easing: 'cubic-bezier(.2,.8,.3,1)' });
  } else {
    card.animate([{ opacity: 1 }, { opacity: 1, offset: .8 }, { opacity: 0 }], { duration: dur(payload, 1600) });
  }
  timers.push(setTimeout(() => card.remove(), dur(payload, 2000)));
  return cleanupFor(ctx.root, nodes, timers);
}

// ---------- B3 里程碑横幅 ----------
function b3(ctx, payload) {
  const nodes = [], timers = [];
  const tint = mk('div', 'position:absolute;inset:0;background:rgba(15,123,108,.055)');
  ctx.root.appendChild(tint); nodes.push(tint);
  const banner = mk('div',
    `position:absolute;left:0;right:0;top:0;height:30px;background:${GREEN};color:#fff;
     display:flex;align-items:center;justify-content:center;gap:8px;font-size:12.5px;font-weight:500`);
  banner.textContent = `模块达成 · ${payload.todo?.name || '完成一件事'}`;
  ctx.root.appendChild(banner); nodes.push(banner);
  if (!ctx.reducedMotion) {
    banner.animate([
      { transform: 'translateY(-100%)' },
      { transform: 'translateY(0)', offset: .16 },
      { transform: 'translateY(0)', offset: .8 },
      { transform: 'translateY(-100%)' },
    ], { duration: dur(payload, 2400), easing: 'cubic-bezier(.2,.8,.3,1)' });
  }
  tint.animate([{ opacity: 0 }, { opacity: 1, offset: .2 }, { opacity: 1, offset: .72 }, { opacity: 0 }],
    { duration: dur(payload, 2400) });
  timers.push(setTimeout(() => { banner.remove(); tint.remove(); }, dur(payload, 2500)));
  return cleanupFor(ctx.root, nodes, timers);
}

export const BUILTIN = { a1, a2, a3, b1, b2, b3 };
export const BUILTIN_META = [
  { key: 'A1', name: '✓ 描边 + 一句夸', level: 'item' },
  { key: 'A2', name: '星屑迸点', level: 'item' },
  { key: 'A3', name: '进度填满', level: 'full' },
  { key: 'B1', name: '彩纸雨', level: 'module' },
  { key: 'B2', name: '成就卡', level: 'module' },
  { key: 'B3', name: '里程碑横幅', level: 'module' },
];
