export function controlKey(node) {
  const owner = node.closest('[data-record-id], [data-view-key], [data-entry-id]');
  return JSON.stringify([
    owner?.dataset.recordId ?? owner?.dataset.viewKey ?? owner?.dataset.entryId,
    node.tagName,
    node.id || node.dataset.focusKey || node.getAttribute('aria-label') || node.getAttribute('name') || node.textContent?.trim(),
  ]);
}

const controls = 'button, input, select, textarea, a[href], summary, [tabindex]';
export function restoreControl(root, key, options) {
  if (!key) return false;
  const target = [...root.querySelectorAll(controls)].find((node) => !node.disabled && controlKey(node) === key);
  target?.focus(options);
  return !!target && document.activeElement === target;
}

export function captureView(root, { retainPasswords = true } = {}) {
  const focused = document.activeElement;
  const focusKey = root.contains(focused) && focused !== root ? controlKey(focused) : null;
  const selection = focusKey && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
  const scrollTop = root.scrollTop;
  const details = new Map([...root.querySelectorAll('details')].map((node) => [controlKey(node.querySelector('summary') || node), node.open]));
  const draftSelector = retainPasswords ? '[data-draft]' : '[data-draft]:not([type=password])';
  const drafts = new Map([...root.querySelectorAll(draftSelector)].map((node) => [controlKey(node), node.value]));
  const focusedTop = focusKey ? focused.getBoundingClientRect().top : null;
  const owner = focusKey && focused.closest('[data-record-id], [data-entry-id]');
  const recordId = owner?.dataset.recordId ?? owner?.dataset.entryId;
  return { focusKey, selection, scrollTop, details, drafts, focusedTop, recordId };
}

export function restoreView(root, view, { retainScroll = true, anchorFocus = false } = {}) {
  const { focusKey, selection, scrollTop, details, drafts, focusedTop } = view;
  for (const detailsNode of root.querySelectorAll('details')) {
    const key = controlKey(detailsNode.querySelector('summary') || detailsNode);
    if (details.has(key)) detailsNode.open = details.get(key);
  }
  for (const draft of root.querySelectorAll('[data-draft]')) {
    const key = controlKey(draft);
    if (drafts.has(key)) draft.value = drafts.get(key);
  }
  if (retainScroll) root.scrollTop = scrollTop;
  const restored = restoreControl(root, focusKey, { preventScroll: true });
  if (restored && selection) document.activeElement.setSelectionRange?.(...selection);
  if (restored && retainScroll && anchorFocus && focusedTop !== null) {
    root.scrollTop += document.activeElement.getBoundingClientRect().top - focusedTop;
  }
  return restored;
}

export function retainView(root, replace, options) {
  const view = captureView(root);
  replace();
  restoreView(root, view, options);
}

export function createRefreshQueue(update) {
  let scheduled = null;
  let tail = Promise.resolve();
  return () => {
    if (!scheduled) {
      // 合并同一批通知。更新期间到达的请求排到下一轮，不能延长本轮调用方的等待。
      scheduled = tail.then(() => new Promise((resolve) => setTimeout(resolve, 16))).then(() => {
        scheduled = null;
        return update();
      });
      tail = scheduled.catch(() => {});
    }
    return scheduled;
  };
}
