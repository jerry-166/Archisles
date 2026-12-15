import { controlKey, restoreControl } from './view-state.js';

export function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) continue;
    if (key.startsWith('aria-')) { node.setAttribute(key, String(value)); continue; }
    if (value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'className') node.className = value;
    else if (key === 'checked' || key === 'disabled' || key === 'selected') node[key] = !!value;
    else if (key === 'value') node.value = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
export function button(label, onClick, attrs = {}) {
  const node = h('button', { type: 'button', ...attrs, onClick: (event) => {
    if (node.disabled || node.getAttribute('aria-busy') === 'true') return;
    const result = onClick?.(event);
    if (!result || typeof result.then !== 'function') return;
    node.setAttribute('aria-busy', 'true');
    node.setAttribute('aria-disabled', 'true');
    const settled = () => { node.removeAttribute('aria-busy'); node.removeAttribute('aria-disabled'); };
    result.then(settled, settled);
  } }, label);
  return node;
}
let fieldCount = 0;
export function field(label, control) {
  const title = h('span', {}, label);
  if (!control.hasAttribute('aria-label') && !control.hasAttribute('aria-labelledby')) {
    title.id = `field-title-${++fieldCount}`;
    control.setAttribute('aria-labelledby', title.id);
  }
  return h('label', { className: 'field' }, h('span', {}, title,
    control.required && h('span', { className: 'field-required', 'aria-hidden': 'true' }, '必填')), control);
}
export const input = (name, value = '', attrs = {}) => h('input', { name, value, ...attrs });
export const select = (name, value, choices, attrs = {}) => h('select', { name, ...attrs }, ...choices.map(([key, label]) => h('option', { value: key, selected: key === value }, label)));
export const guarded = (context, fn) => async (...args) => { try { return await fn(...args); } catch (error) { context.toast(error.message, true); } };
export function pathField(context, label, kind, value = '') {
  const isDirectory = kind === 'directory';
  const path = input('path', value, { required: true });
  const feedback = h('p', { className: 'form-error', role: 'alert' });
  const browse = button(isDirectory ? '选择目录' : '选择文件', async () => {
    feedback.textContent = '';
    try {
      const selected = await context.pickPath(kind, path.value);
      if (selected && path.isConnected) path.value = selected;
    } catch (error) { feedback.textContent = error.message; }
    if (path.isConnected) path.focus({ preventScroll: true });
  });
  return h('div', { className: 'path-field' }, field(label, path), browse, feedback);
}
export function searchForm(label, value, placeholder, onSearch) {
  const query = input('search', value, { 'data-draft': true, type: 'search', placeholder, 'aria-label': label });
  return h('form', { className: 'toolbar-actions search-form', onSubmit: (event) => {
    event.preventDefault();
    onSearch(query.value.trim());
  } }, query, h('button', { type: 'submit' }, '搜索'));
}
export function localDateTime(value = new Date().toISOString()) {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
export const localDate = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};
export const dateLabel = (value) => new Date(`${value}T12:00:00`).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
export function prioritySelect(name = 'priority', value = 'P1') {
  return h('select', { name, 'aria-label': '优先级' }, ...[['P0', 'P0 · 优先处理'], ['P1', 'P1 · 重要事项'], ['P2', 'P2 · 持续推进']].map(([key, label]) => h('option', { value: key, selected: key === value }, label)));
}
export function pageHeader(eyebrow, title, description, action) {
  return h('header', { className: 'page-header app-page-head' }, h('div', {}, h('div', { className: 'eyebrow' }, eyebrow),
    h('h1', { className: 'app-page-title', tabindex: '-1' }, title), description && h('p', { className: 'muted app-page-sub' }, description)), action);
}
export function empty(title, description, action) {
  return h('div', { className: 'empty-state' }, h('div', { className: 'empty-symbol', 'aria-hidden': 'true' }, '◇'), h('h2', {}, title), h('p', { className: 'muted' }, description), action);
}
export function pageSlice(rows, page = 0, limit = 20, targetId) {
  const target = targetId == null ? -1 : rows.findIndex((row) => String(row.id) === String(targetId));
  const total = rows.length;
  const count = Math.max(1, Math.ceil(total / limit));
  page = Math.max(0, Math.min(count - 1, target < 0 ? page : Math.floor(target / limit)));
  return { rows: rows.slice(page * limit, (page + 1) * limit), page, total, count };
}
export function pageControls({ page, count, total }, onPage, label = '结果分页') {
  if (count < 2) return null;
  return h('div', { className: 'toolbar-actions pagination', role: 'navigation', 'aria-label': label, 'data-view-key': label },
    button('上一页', () => onPage(page - 1), { disabled: page === 0 }),
    h('span', { className: 'tiny muted', 'aria-live': 'polite', tabindex: '-1', 'data-focus-key': 'page-result' }, `共 ${total} 条 · 第 ${page + 1} / ${count} 页`),
    button('下一页', () => onPage(page + 1), { disabled: page + 1 === count }));
}
let validationCount = 0;
export function bindFieldValidation(form) {
  form.addEventListener('invalid', ({ target }) => {
    const label = target.closest('.field');
    if (!label) return;
    let feedback = label.querySelector('.field-error');
    if (!feedback) {
      const errorId = `field-error-${++validationCount}`;
      feedback = h('span', { className: 'field-error form-error', id: errorId });
      label.append(feedback);
      const describedBy = target.getAttribute('aria-describedby');
      target.setAttribute('aria-describedby', [describedBy, errorId].filter(Boolean).join(' '));
    }
    target.setAttribute('aria-invalid', 'true');
    feedback.textContent = target.validationMessage;
  }, true);
  form.addEventListener('input', ({ target }) => {
    const feedback = target.closest('.field')?.querySelector('.field-error');
    if (feedback && target.validity?.valid) {
      feedback.textContent = '';
      target.removeAttribute('aria-invalid');
    }
  });
}
let dialogCount = 0;
export function dialogForm({ title, description, content, onSave, onSaved, submitLabel = '保存', danger = false, initialFocus = 'title', variant }) {
  const previous = document.activeElement;
  const previousKey = previous && controlKey(previous);
  const previousMain = previous?.closest('main');
  const error = h('p', { className: 'form-error', role: 'alert', tabindex: '-1' });
  const id = `dialog-title-${++dialogCount}`;
  const heading = h('h2', { id, tabindex: '-1' }, title);
  const dialog = h('dialog', { className: variant === 'reading' ? 'workbench-dialog reading-dialog' : 'workbench-dialog', 'aria-labelledby': id });
  const headingArea = h('header', { className: 'dialog-heading' }, heading,
    description && h('p', { className: 'muted dialog-description' }, description));
  const body = h('div', { className: 'dialog-body', tabindex: '0', 'aria-label': onSave ? '表单内容' : '阅读内容' }, content);
  let pending = false;
  const close = () => {
    if (pending) return;
    dialog.close(); dialog.remove();
    if (previous?.isConnected && !previous.disabled) previous.focus({ preventScroll: true });
    else if (!previousMain?.isConnected || !restoreControl(previousMain, previousKey, { preventScroll: true })) document.querySelector('main h1')?.focus({ preventScroll: true });
  };
  const submit = onSave ? h('button', { type: 'submit', className: danger ? 'danger' : 'primary' }, submitLabel) : null;
  const cancel = button(onSave ? '取消' : '关闭', close);
  const form = h('form', { className: 'dialog-layout', onSubmit: async (event) => {
    event.preventDefault();
    if (!onSave || pending || !form.reportValidity()) return;
    pending = true; submit.disabled = true; cancel.disabled = true; error.textContent = '';
    submit.setAttribute('aria-busy', 'true');
    try {
      await onSave(Object.fromEntries(new FormData(form)));
    } catch (e) {
      error.textContent = e.message;
      pending = false; submit.disabled = false; cancel.disabled = false;
      submit.removeAttribute('aria-busy');
      error.focus();
      return;
    }
    pending = false;
    close();
    onSaved?.();
  } }, headingArea, body, h('footer', { className: 'dialog-footer' }, error, h('div', { className: 'dialog-actions' }, cancel, submit)));
  bindFieldValidation(form);
  dialog.append(form);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  const target = initialFocus === 'empty'
    ? [...form.querySelectorAll('input:not([type]), input[type=text], input[type=email], textarea')].find((node) => !node.value && !node.disabled) || heading
    : heading;
  target.autofocus = true;
  document.body.append(dialog); dialog.showModal();
  target.focus({ preventScroll: true });
  return close;
}
export function confirmDelete(title, description, onSave) {
  return dialogForm({ title, description, content: null, onSave, submitLabel: '确认删除', danger: true });
}
