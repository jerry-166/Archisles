import { BUILTIN } from './builtins.js';
import { createEffectQueue } from './queue.js';

export function createCelebrationRuntime({ fetchState, assetUrl }) {
  let state = null, registry = new Map(), overlay = null, generation = 0;
  const errors = [];
  function clearOverlay() {
    if (!overlay) return;
    for (const animation of overlay.getAnimations?.({ subtree: true }) || []) animation.cancel();
    overlay.replaceChildren();
  }
  function ensureOverlay() {
    if (overlay?.isConnected) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'celebration-overlay';
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-live', 'polite');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;pointer-events:none;overflow:hidden';
    document.body.appendChild(overlay);
    return overlay;
  }
  const queue = createEffectQueue({
    onError: (e) => { errors.push(String(e.message)); clearOverlay(); },
    play: ({ entry, level, payload }) => {
      clearOverlay();
      const ctx = { root: ensureOverlay(), level, assetUrl,
        reducedMotion: !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches };
      let cleanup;
      try { cleanup = entry.play(ctx, { level, at: new Date().toISOString(), ...payload, params: entry.params || {} }); }
      catch (e) { clearOverlay(); throw e; }
      return () => { try { if (typeof cleanup === 'function') cleanup(); } finally { clearOverlay(); } };
    },
  });
  async function loadFile(id) {
    if (!window.workbench?.effectFrame) throw new Error('当前宿主不支持隔离播放');
    return (ctx, payload) => {
      const created = window.workbench.effectFrame({ id, level: ctx.level, reducedMotion: ctx.reducedMotion, payload });
      created.catch(e => errors.push(String(e.message)));
      return () => { void created.then(({ token }) => window.workbench.releaseEffectFrame(token)).catch(() => {}); };
    };
  }
  async function refresh() {
    const revision = ++generation;
    const nextState = await fetchState();
    if (revision !== generation) return state;
    const next = new Map();
    errors.length = 0;
    if (nextState.installed) {
      for (const effect of nextState.effects) {
        if (!effect.enabled) continue;
        try {
          const key = String(effect.kind === 'builtin' ? effect.id.replace(/^builtin\./, '') : effect.template_key || 'B2').toLowerCase();
          const play = effect.kind === 'file'
            ? nextState.allow_code_plugins ? await loadFile(effect.id) : null
            : BUILTIN[key];
          if (play) next.set(effect.id, { play, params: effect.params });
        } catch (e) { errors.push(`${effect.name}: ${e.message}`); }
        if (revision !== generation) return state;
      }
    }
    if (revision !== generation) return state;
    queue.clear(); registry = next; state = nextState;
    if (!state.installed && overlay) { overlay.remove(); overlay = null; }
    return state;
  }
  function enqueue(id, level, payload, priority = false, key) {
    if (!state?.installed) return false;
    const entry = registry.get(id);
    if (!entry) return false;
    const configured = Number(entry.params?.duration);
    const duration = (configured >= 200 && configured <= 6000 ? configured : 2600) + 100;
    return queue.enqueue({ entry, level, payload, priority, key, duration });
  }
  return {
    refresh, state: () => state, errors: () => [...errors],
    emit(level, payload = {}) { return enqueue(state?.selected?.[level], level, payload); },
    achievement(payload) {
      // 内置默认卡由成就通知承担；自定义时长或贴纸后仍播放自定义效果。
      if (state?.selected?.module === 'builtin.b2'
        && !Object.keys(registry.get('builtin.b2')?.params || {}).length) return false;
      return enqueue(state?.selected?.module, 'module', { achievement: payload,
        todo: { name: payload.title } }, true, `achievement:${payload.key}`);
    },
    preview(id, level, payload = {}) { queue.clear(); return enqueue(id, level, payload); },
    dispose() {
      generation++; queue.clear(); registry.clear(); state = null;
      if (overlay) { overlay.remove(); overlay = null; }
    },
  };
}
