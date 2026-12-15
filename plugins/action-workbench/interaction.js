import { button, h, input } from '../../shared/ui.js';

export function inlineText(context, { id, value, label, className, onSave, multiline = false }) {
  const key = `edit:${id}`;
  const opening = () => {
    context.uiState.inline = { key, value };
    Promise.resolve(context.refresh()).then(() => {
      if (!context.isCurrent()) return;
      const editor = document.querySelector(`[data-inline-editor="${CSS.escape(key)}"]`);
      editor?.focus({ preventScroll: true });
      editor?.setSelectionRange(value.length, value.length);
    });
  };
  const draft = context.uiState.inline;
  if (draft?.key !== key) return button(value, opening, { className, title: label, 'data-focus-key': key });
  const attrs = { className: 'control inline-editor', 'aria-label': label, 'data-draft': true, 'data-inline-editor': key, 'data-focus-key': key, maxlength: multiline ? 2000 : 200 };
  const editor = multiline ? h('textarea', { ...attrs, rows: 1 }, draft.value) : input('inline', draft.value, attrs);
  const adjust = () => {
    if (multiline) {
      editor.style.height = 'auto';
      editor.style.height = `${editor.scrollHeight + 2}px`;
    } else {
      editor.style.width = `min(100%, ${Math.max(8, Array.from(editor.value).length + 3)}ch)`;
    }
  };
  editor.addEventListener('input', () => { draft.value = editor.value; adjust(); });
  requestAnimationFrame(() => { if (editor.isConnected) adjust(); });
  const finish = () => {
    if (context.uiState.inline === draft) context.uiState.inline = null;
    return context.refresh();
  };
  editor.addEventListener('keydown', async (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); if (!draft.pending) await finish(); }
    if (event.key !== 'Enter' || multiline && event.shiftKey) return;
    event.preventDefault();
    if (draft.pending || !editor.value.trim()) return;
    if (editor.value.trim() === value) { await finish(); return; }
    draft.pending = true;
    try { await onSave(editor.value); await finish(); }
    catch (error) { context.toast(error.message, true); }
    finally { draft.pending = false; }
  });
  return editor;
}

export function bindTodoOrder(root, context) {
  let gesture, dragged, landing;
  const clear = () => {
    dragged?.classList.remove('todo-dragging');
    root.querySelectorAll('.todo-drop-before, .todo-drop-after, .todo-drop-target').forEach((node) =>
      node.classList.remove('todo-drop-before', 'todo-drop-after', 'todo-drop-target'));
    document.body.classList.remove('todo-sorting');
    gesture = dragged = landing = null;
  };
  root.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('.todo-drag-handle');
    if (!handle || !event.isPrimary || event.button !== 0) return;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, card: handle.closest('[data-record-id]') };
    handle.setPointerCapture(event.pointerId);
  });
  root.addEventListener('pointermove', (event) => {
    if (!gesture || event.pointerId !== gesture.id) return;
    if (!dragged) {
      if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return;
      dragged = gesture.card;
      dragged.classList.add('todo-dragging');
      document.body.classList.add('todo-sorting');
    }
    event.preventDefault();
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const group = target?.closest('[data-priority-group]') || target?.closest('[data-priority-section]')?.querySelector('[data-priority-group]');
    root.querySelectorAll('.todo-drop-before, .todo-drop-after, .todo-drop-target').forEach((node) =>
      node.classList.remove('todo-drop-before', 'todo-drop-after', 'todo-drop-target'));
    landing = null;
    if (!group || !root.contains(group)) return;
    const cards = [...group.querySelectorAll(':scope > [data-record-id]')].filter((card) => card !== dragged);
    const next = cards.find((card) => event.clientY < card.getBoundingClientRect().top + card.offsetHeight / 2);
    const anchor = next || cards.at(-1);
    landing = { id: dragged.dataset.recordId, priority: group.dataset.priorityGroup, anchorId: anchor?.dataset.recordId, placement: next ? 'before' : 'after' };
    group.classList.add('todo-drop-target');
    anchor?.classList.add(next ? 'todo-drop-before' : 'todo-drop-after');
  });
  root.addEventListener('pointerup', async (event) => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const target = landing;
    clear();
    if (!target) return;
    event.preventDefault();
    try {
      const result = await context.run('todo.reorder', target);
      context.toast(`已移到 ${result.priority} 第 ${result.position} 项`);
    } catch (error) { context.toast(error.message, true); }
  });
  root.addEventListener('pointercancel', clear);
  root.addEventListener('lostpointercapture', clear);
  return clear;
}

export function layoutNotes(wall) {
  const cards = [...wall.querySelectorAll('.note-card')];
  if (!cards.length) return () => {};
  let width = -1;
  function arrange() {
    const available = wall.clientWidth;
    if (!available || available === width) return;
    width = available;
    const active = document.activeElement;
    const count = available >= 560 ? 3 : available >= 390 ? 2 : 1;
    const columns = Array.from({ length: count }, () => h('div', { className: 'wall-col' }));
    wall.style.setProperty('--wall-cols', count);
    wall.replaceChildren(...columns);
    for (const card of cards) {
      const shortest = columns.reduce((left, right) => left.offsetHeight <= right.offsetHeight ? left : right);
      shortest.append(card);
    }
    if (cards.some((card) => card.contains(active))) active.focus({ preventScroll: true });
  }
  const observer = new ResizeObserver(arrange);
  observer.observe(wall);
  return () => observer.disconnect();
}
