import { h, button, input, select, field, pageHeader, empty, dialogForm, confirmDelete, guarded, localDateTime, pathField, searchForm, pageSlice, pageControls } from '../../shared/ui.js';
import { materialOrganization } from './organization-ui.js';
import { icon } from '../../renderer/v030/icons.js';
import { protoButton, showPopover } from '../../renderer/v030/shell-parts.js';
import '../../node_modules/markdown-it/dist/markdown-it.js';

const kinds = [['interview', '面经与学习'], ['review', '个人复盘'], ['other', '其他资料']];
const markdown = globalThis.markdownit({ html: false, linkify: false, breaks: false });
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index], escape = markdown.utils.escapeHtml;
  return `<img data-relative="${escape(token.attrGet('src') || '')}" alt="${escape(token.content)}">`;
};

export function mount(root, context) {
  const { data, uiState, run, query } = context;
  const act = (fn) => guarded(context, fn);
  const organization = materialOrganization(context, kinds);
  let disposed = false;
  const editRoot = (row = {}) => dialogForm({ title: row.id ? '管理关联目录' : '关联资料目录',
    initialFocus: row.id ? 'title' : 'empty',
    description: '选择本地目录或填写完整路径。文件名正则留空就用默认的「公司-岗位-轮次-用途」。',
    content: h('div', { className: 'form-stack' }, pathField(context, '目录路径', 'directory', row.path), field('显示名称', input('name', row.name || '', { maxlength: 120 })),
      field('资料类别', select('kind', row.kind || 'interview', kinds)), field('外部阅读方式', select('opener', row.opener || 'system', [['system', '系统默认应用'], ['obsidian', 'Obsidian']])),
      field('扫描子目录', select('recursive', String(row.recursive !== 0), [['true', '是'], ['false', '否']])),
      field('文件名正则（选填）', input('pattern', row.name_pattern || '', { maxlength: 500, placeholder: '^(?<company>[^-]+)-(?<role>[^-]+)-(?<round>[^-]+)-(?<purpose>.+)$' }))),
    onSave: (values) => run(row.id ? 'root.update' : 'root.add', { ...values, id: row.id, recursive: values.recursive === 'true' }),
  });
  const record = (material, type, backdate = false) => {
    if (!backdate) return act(async () => { await run('material.record', { id: material.id, type, request_id: crypto.randomUUID() }); context.toast(type === 'review' ? '本次复盘已记录' : '本次学习已记录'); })();
    return dialogForm({ title: `${backdate ? '补记' : '记录'}${type === 'review' ? '复盘' : '学习'}：${material.title}`,
    description: '浏览和打开文件不会计为学过。同一资料可记录多次学习，累计篇数只计一次。',
    content: h('div', { className: 'form-stack' }, backdate && field('实际发生时间', input('at', localDateTime(), { type: 'datetime-local', required: true, max: localDateTime() })), field('体会（选填）', h('textarea', { name: 'note', rows: 4, maxlength: 2000 }))),
    onSave: (values) => run('material.record', { id: material.id, type, note: values.note, ...(backdate ? { at: new Date(values.at).toISOString() } : {}), request_id: crypto.randomUUID() }), submitLabel: '记录',
    });
  };
  const history = act(async (material) => {
    const intent = uiState.intent = (uiState.intent || 0) + 1;
    const loadPage = (page) => query('material.history', { id: material.id, page, limit: 12 });
    const first = await loadPage(0);
    if (!context.isCurrent() || intent !== uiState.intent) return;
    const feedback = h('p', { className: 'form-error', role: 'alert' });
    const content = h('div', { className: 'form-stack' });
    function render(result) {
      const records = result.rows.map((r) => h('article', { className: 'settings-card' }, h('strong', {}, r.type === 'review' ? '复盘' : '学习'),
        h('span', { className: 'muted tiny' }, ` · ${new Date(r.at).toLocaleString('zh-CN')}`), r.note && h('p', { className: 'pre-wrap' }, r.note)));
      const controls = pageControls(result, async (page) => {
        feedback.textContent = '';
        try {
          const next = await loadPage(page);
          if (content.isConnected) {
            render(next);
            content.scrollIntoView({ block: 'start' });
            content.querySelector('[data-focus-key="page-result"]')?.focus({ preventScroll: true });
          }
        } catch (error) { feedback.textContent = error.message; }
      }, '学习记录分页');
      content.replaceChildren(...(records.length ? records : [h('p', {}, '还没有学习或复盘记录')]), feedback);
      if (controls) content.append(controls);
    }
    render(first);
    dialogForm({ title: `${material.title} · 学习记录`, content });
  });
  const viewport = () => document.querySelector('#main-content');
  const read = act(async (material) => {
    const intent = uiState.intent = (uiState.intent || 0) + 1;
    if (!uiState.reader) uiState.listScroll = viewport()?.scrollTop || 0;
    await run('material.read', { id: material.id }, (content, current) => {
      if (current && intent === uiState.intent) uiState.reader = content;
    });
    if (!context.isCurrent() || intent !== uiState.intent) return;
    document.querySelector('.markdown-reader h2')?.focus({ preventScroll: true });
    document.querySelector('.markdown-reader')?.scrollIntoView({ block: 'start' });
  });
  const backToList = async (id) => {
    uiState.intent++;
    uiState.reader = null;
    if (uiState.sourceReaderId === id) {
      Object.assign(uiState, { search: '', kind: '', learned: '', company: '', locateMaterial: id, sourceReaderId: null });
    }
    await context.refresh();
    if (!context.isCurrent()) return;
    const list = viewport();
    list.scrollTop = uiState.listScroll || 0;
    const row = [...list.querySelectorAll('[data-record-id]')].find((node) => node.dataset.recordId === id);
    row?.querySelector('[data-focus-key="read-material"]')?.focus({ preventScroll: true });
  };
  root.append(pageHeader('学习资料', '学习资料', '在自己的资料里积累下一步，浏览不等于学过',
    h('div', { className: 'toolbar-actions' }, button('关联目录', () => editRoot(), { className: 'primary' }),
      protoButton('公司匹配', matches), protoButton('目录管理', directories))));
  const drop = h('div', { className: 'directory-drop muted tiny', onDragover: (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }, onDrop: act((event) => {
    event.preventDefault();
    if (event.dataTransfer.files.length !== 1) throw new Error('每次请拖入一个资料目录');
    const directory = context.pathForFile?.(event.dataTransfer.files[0]);
    if (!directory) throw new Error('未取得本地目录路径，请使用目录选择器');
    editRoot({ path: directory });
  }) }, '也可把本地目录拖到这里，确认后关联');
  function directories() {
    const panel = h('div', { className: 'form-stack' });
    function paint(page) {
      const result = pageSlice(data.roots, page, 8);
      uiState.directoryPage = result.page;
      panel.replaceChildren(drop, protoButton('新增目录', () => { close(); editRoot(); }, 'small'),
        ...result.rows.map((row) => h('div', { className: 'settings-card', 'data-view-key': row.id },
          h('strong', {}, row.name), h('p', { className: 'path-text muted tiny' }, row.path),
          h('p', { className: 'muted tiny' }, row.name_pattern ? '文件名正则：自定义' : '文件名正则：默认 公司-岗位-轮次-用途'),
          row.error && h('p', { role: 'alert' }, row.error),
          h('div', { className: 'toolbar-actions' }, button('重新扫描', act(async () => {
            const outcome = await run('root.scan', { id: row.id });
            close();
            context.toast(`发现 ${outcome.found} 篇资料${outcome.warnings.length ? `；${outcome.warnings.join('；')}` : ''}`);
          })), button('修改或重绑路径', () => { close(); editRoot(row); }),
          button('取消关联', () => { close(); confirmDelete('取消目录关联', '保留原文件及学习记录，重新关联后可继续使用。', () => run('root.remove', { id: row.id })); })))));
      const controls = pageControls(result, paint, '目录分页');
      if (controls) panel.append(controls);
    }
    const close = dialogForm({ title: '目录管理', variant: 'reading', content: panel });
    paint(uiState.directoryPage);
  }
  function matches() { organization.matchPanel(uiState); }
  if (context.recordId && context.locate) {
    const target = data.materials.find((m) => m.id === context.recordId);
    uiState.reader = null;
    if (target && !target.missing) {
      uiState.sourceReaderId = target.id;
      queueMicrotask(() => read(target));
    }
    else root.append(h('p', { className: 'warning-banner' }, '来源资料已缺失或目录已取消关联，历史记录仍保留。'));
  }
  if (uiState.reader) {
    const reader = uiState.reader;
    const current = data.materials.find((m) => m.id === reader.id);
    if (!current || current.missing) { uiState.reader = null; root.append(h('p', { role: 'alert' }, '资料已缺失，请重新扫描或重绑目录。')); }
    else {
      root.append(h('div', { className: 'toolbar-actions' }, button('返回资料列表', () => backToList(reader.id)), button('重新读取', () => read(current)), button('外部打开', act(() => run('material.open', { id: reader.id }))), button('记为学过', () => record(current, 'study')), current.kind === 'review' && button('完成复盘', () => record(current, 'review')), button('历史记录', () => history(current))));
      const article = h('article', { className: 'settings-card markdown-reader', 'data-testid': 'material-reader' }, h('h2', { tabindex: '-1' }, reader.title));
      if (/\.txt$/i.test(reader.rel_path)) article.append(h('pre', { className: 'pre-wrap' }, reader.content));
      else {
        const body = h('div', {});
        body.innerHTML = markdown.render(reader.content);
        for (const anchor of body.querySelectorAll('a')) anchor.addEventListener('click', (event) => {
          event.preventDefault(); const url = anchor.getAttribute('href');
          if (/^https?:\/\//i.test(url)) act(() => query('material.link', { url }))();
        });
        for (const image of body.querySelectorAll('img')) {
          query('material.resource', { id: reader.id, relative: image.dataset.relative }).then((resource) => { if (!disposed && image.isConnected) image.src = `data:${resource.mime};base64,${resource.base64}`; }).catch(() => { image.replaceWith(h('span', { className: 'muted tiny' }, `[图片不可用：${image.alt}]`)); });
        }
        for (const li of body.querySelectorAll('li')) {
          const text = li.firstElementChild?.tagName === 'P' ? li.firstElementChild.firstChild : li.firstChild;
          const match = text?.nodeType === Node.TEXT_NODE && /^\[([ xX])\] /.exec(text.textContent);
          if (match) { text.textContent = text.textContent.slice(4); text.before(h('input', { type: 'checkbox', disabled: true, checked: match[1] !== ' ', 'aria-label': '原文任务状态' })); }
        }
        article.append(body);
      }
      root.append(h('div', { className: 'material-reading-layout' }, article,
        h('aside', { className: 'card card-pad form-stack' }, h('h3', {}, '学习记录'),
          h('p', { className: 'tiny muted' }, `已学习 ${current.sessions} 次 · 复盘 ${current.reviews} 次`),
          organization.companyNote(current), protoButton('记录学习', () => record(current, 'study'), 'small'),
          protoButton('查看学习历史', () => history(current), 'small'))));
      return () => { disposed = true; };
    }
  }
  function filter(key, value) {
    uiState[key] = value;
    uiState.page = 0;
    context.refresh();
  }
  const search = searchForm('搜索学习资料', uiState.search || '', '搜索标题、路径或公司', (value) => filter('search', value));
  const companies = new Map(data.companies.map((company) => [company.id, company.name]));
  for (const { company } of data.materials) if (company && !companies.has(company.id)) companies.set(company.id, company.name);
  root.append(h('div', { className: 'filter-card' }, h('div', { className: 'filter-row' }, search,
    select('kind', uiState.kind || '', [['', '全部类别'], ...kinds], { 'aria-label': '资料类别筛选', onChange: (event) => filter('kind', event.target.value) }),
    select('learned', uiState.learned || '', [['', '全部学习状态'], ['yes', '已学过'], ['no', '未学过'], ['missing', '已缺失']], { 'aria-label': '学习状态', onChange: (event) => filter('learned', event.target.value) }),
    (companies.size > 0 || uiState.company) && select('company', uiState.company || '', [['', '全部关联公司'], ...companies], { 'aria-label': '公司筛选', onChange: (event) => filter('company', event.target.value) }),
    protoButton('清空筛选', () => { search.querySelector('input').value = ''; Object.assign(uiState, { search: '', kind: '', company: '', learned: '', page: 0 }); context.refresh(); }, 'small ghost'))));
  const term = (uiState.search || '').toLowerCase();
  const rows = data.materials.filter((m) => {
    if (uiState.kind && m.kind !== uiState.kind || uiState.company && m.company?.id !== uiState.company) return false;
    if (!`${m.title} ${m.rel_path} ${m.company?.name || ''}`.toLowerCase().includes(term)) return false;
    if (uiState.learned === 'missing') return !!m.missing;
    if (uiState.learned === 'yes') return m.sessions > 0;
    if (uiState.learned === 'no') return !m.sessions;
    return true;
  });
  const result = pageSlice(rows, uiState.page, 20, uiState.locateMaterial);
  uiState.page = result.page;
  uiState.locateMaterial = null;
  root.append(h('h2', { id: 'material-results', tabindex: '-1' }, `资料 · ${result.total} 篇`));
  if (!result.total) root.append(data.materials.length
    ? empty('没有符合筛选条件的资料', '可调整关键词、公司、类别或学习状态。')
    : empty('还没有可浏览的资料', data.roots.length ? '可重新扫描目录，检查是否有 Markdown 或 TXT 文件。' : '先关联自己的面经、学习笔记或复盘目录。'));
  function materialRow(material) {
    const menu = protoButton(icon('more'), () => {
      const action = (label, run) => button(label, () => { close(); return run(); });
      const close = showPopover(menu, [
        action('资料设置', () => organization.organize(material)), action('公司关联', () => organization.chooseCompany(material)),
        action('补记', () => record(material, material.kind === 'review' ? 'review' : 'study', true)), action('历史记录', () => history(material)),
        action('外部打开', act(() => run('material.open', { id: material.id }))),
      ]);
    }, 'ghost small icon-only', { 'aria-label': '资料更多操作' });
    return h('article', { className: 'list-row', 'data-record-id': material.id }, h('span', { className: 'material-icon' }, icon('file')),
      h('div', { className: 'row-main' }, h('h2', { className: 'row-title' }, material.title),
    h('p', { className: 'tiny muted path-text' }, `${material.root_name} / ${material.rel_path} · ${kinds.find(([k]) => k === material.kind)?.[1]} · 学习 ${material.sessions} 次 · 复盘 ${material.reviews} 次${material.missing ? ' · 文件缺失' : ''}`),
    organization.companyNote(material)),
    h('div', { className: 'toolbar-actions' }, button('阅读', () => read(material), { disabled: !!material.missing, 'data-focus-key': 'read-material' }),
      button('记为学过', () => record(material, 'study')), material.kind === 'review' && button('完成复盘', () => record(material, 'review')), menu));
  }
  if (result.total) {
    root.append(h('div', { className: 'list-card' }, result.rows.map((material) => materialRow(material))));
  }
  const controls = pageControls(result, async (page) => {
    uiState.page = page;
    await context.refresh();
    if (context.isCurrent()) document.querySelector('#material-results')?.focus();
  }, '资料分页');
  if (controls) root.append(controls);
  return () => { disposed = true; };
}
