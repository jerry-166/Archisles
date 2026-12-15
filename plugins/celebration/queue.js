export function createEffectQueue({ play, schedule = setTimeout, cancel = clearTimeout, onError = () => {} }) {
  let pending = [], active = null, timer = null;
  const seen = new Set();
  function finish() {
    if (timer !== null) cancel(timer);
    timer = null;
    const cleanup = active;
    active = null;
    if (cleanup) { try { cleanup(); } catch (e) { onError(e); } }
  }
  function next() {
    if (active || !pending.length) return;
    const entry = pending.shift();
    try {
      active = play(entry) || (() => {});
      timer = schedule(() => { finish(); next(); }, entry.duration);
    } catch (e) { active = null; onError(e); next(); }
  }
  function enqueue(entry) {
    if (entry.key && seen.has(entry.key)) return false;
    if (entry.key) {
      seen.add(entry.key);
      if (seen.size > 1000) seen.delete(seen.values().next().value);
    }
    // 普通高频反馈合并，成就逐条保留。
    if (!entry.priority) pending = pending.filter((p) => p.priority);
    if (entry.priority) {
      const index = pending.findIndex((p) => !p.priority);
      if (index < 0) pending.push(entry); else pending.splice(index, 0, entry);
    } else pending.push(entry);
    next();
    return true;
  }
  return { enqueue, clear() { pending = []; finish(); }, size: () => pending.length + Number(!!active) };
}
