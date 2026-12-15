import { h, button, input, select, field, pageHeader, dialogForm, confirmDelete, guarded, pathField, pageSlice, pageControls } from '../../shared/ui.js';
import { BUILTIN_META } from './builtins.js';
import { createCelebrationRuntime } from './engine.js';
const scenarios = [
  { level: 'item', name: '子行动完成', example: '例如，勾掉「写好面试自我介绍」。' },
  { level: 'full', name: '整个 Top Todo 完成', example: '例如，完成「准备技术面试」这条重点事项。' },
  { level: 'module', name: '成长时刻', example: '例如，完成第 5 个重点事项后达成一个成就。' },
];
const levels = [...scenarios.map(({ level, name }) => [level, name]), ['both', '全部场景']];
const types = { builtin: '内置效果', template: '模板效果', file: '本地代码' };
const assetUrl = (asset) => asset ? `data:${asset.mime};base64,${asset.data}` : '';

export function mount(root, context) {
  const { data, run, uiState } = context;
  const act = (fn) => guarded(context, fn);
  const settings = (patch) => run('celebration.settings', patch);
  const preview = (id, level) => act(() => run('effect.preview', { id, ...(level && { level }) }));
  const available = (effect) => effect.enabled && (effect.kind !== 'file' || data.allow_code_plugins);
  const toggle = (name, label) => h('label', { className: 'setting-toggle' },
    h('input', { type: 'checkbox', checked: data[name], onChange: act((event) => settings({ [name]: event.target.checked })) }), label);

  function edit(effect) {
    const code = effect?.kind === 'file';
    const key = effect?.template_key || (effect?.kind === 'builtin' ? effect.id.split('.')[1].toUpperCase() : 'B2');
    const parameters = h('div', { className: 'form-stack' });
    const params = effect?.params || {};
    const level = select('level', 'module', levels);
    function showParameters(templateKey) {
      parameters.replaceChildren(field('持续时间（毫秒）',
        input('duration', params.duration ?? '', { type: 'number', min: 200, max: 6000, step: 'any', placeholder: '使用模板默认时长' })),
      h('p', { className: 'muted tiny' }, '选填。可填写 200 至 6000 毫秒；留空使用模板默认时长。'));
      if (templateKey === 'B2') parameters.append(field('贴纸素材', select('asset_id', params.asset_id || '',
        [['', '使用默认贴纸'], ...data.assets.map((asset) => [asset.id, asset.name])])));
    }
    const template = select('template_key', key, BUILTIN_META.map((meta) => [meta.key, meta.name]), {
      onChange: (event) => {
        const selected = BUILTIN_META.find((meta) => meta.key === event.target.value);
        level.value = selected.level;
        showParameters(selected.key);
      },
    });
    if (!code) showParameters(key);
    return dialogForm({
      title: effect ? '编辑庆祝效果' : '从模板创建效果',
      initialFocus: effect ? 'title' : 'empty',
      submitLabel: effect ? '保存' : '创建效果',
      content: h('div', { className: 'form-stack' },
        field('名称', input('name', effect?.name || '', { required: true, maxlength: 120 })),
        !effect && field('模板', template), !effect && field('触发场景', level), !code && parameters,
        code && h('p', { className: 'muted tiny' }, '这个效果由导入的本地代码定义。可以修改在列表里显示的名称。')),
      onSave: (values) => {
        const edits = {};
        if ('duration' in values) edits.duration = values.duration ? Number(values.duration) : null;
        if ('asset_id' in values) edits.asset_id = values.asset_id || null;
        const { name } = values;
        if (effect) return run('effect.update', { id: effect.id, name, ...(code ? {} : { parameterEdits: edits }) });
        const params = Object.fromEntries(Object.entries(edits).filter(([, value]) => value !== null));
        return run('effect.create', { name, params, template_key: values.template_key, level: values.level });
      },
    });
  }

  const importFile = (type) => dialogForm({
    title: type === 'effect' ? '导入可信本地效果' : '导入 PNG / WebP 素材',
    description: type === 'effect' ? '选择已信任的 .mjs 文件，导入后可先预览再绑定。' : '支持 512 KB 以内的 PNG 和 WebP 图片。',
    content: h('div', { className: 'form-stack' }, pathField(context, '文件路径', type),
      field('名称（选填）', input('name', '', { maxlength: 120 }))),
    onSave: async (values) => {
      const result = await run(`${type}.import`, values);
      if (!result?.cancelled) context.toast(type === 'effect' ? '效果已导入，可预览或绑定到可用场景' : '素材已导入，可用于成就卡');
    },
    submitLabel: '导入',
  });
  const effectCard = (effect) => h('article', { className: 'settings-card', 'data-view-key': effect.id },
    h('h3', {}, effect.name),
    h('p', { className: 'muted tiny' }, [types[effect.kind], levels.find(([key]) => key === effect.level)?.[1],
      effect.enabled ? '已启用' : '已停用'].filter(Boolean).join(' · ')),
    h('div', { className: 'toolbar-actions' },
      button('预览', preview(effect.id), { disabled: !available(effect) || !data.installed }),
      button('编辑参数', () => edit(effect)),
      button(effect.enabled ? '停用效果' : '启用效果', act(() => run('effect.update', { id: effect.id, enabled: !effect.enabled }))),
      effect.origin !== 'builtin' && button('删除效果', () => confirmDelete('删除效果', '删除后，该效果也会从已绑定的场景移除。',
        () => run('effect.delete', { id: effect.id })))));
  const renderPaged = (key, label, rows, limit, className, renderCard) => {
    const result = pageSlice(rows, uiState[key], limit);
    uiState[key] = result.page;
    return [
      h('div', { className }, ...result.rows.map(renderCard)),
      pageControls(result, (index) => { uiState[key] = index; return context.refresh(); }, label),
    ];
  };

  root.append(pageHeader('庆祝反馈', '庆祝效果', '给完成的事一点回应，不让设置盖过工作本身'));
  const sceneCards = scenarios.map(({ level, name, example }) => {
    const effects = data.effects.filter((effect) => available(effect) && [level, 'both'].includes(effect.level));
    const selected = effects.find((effect) => effect.id === data.selected[level]);
    const demo = selected || effects.find((effect) => effect.kind === 'builtin');
    return h('div', { className: 'list-row celebration-scene', 'data-view-key': `celebration:${level}` },
      h('div', { className: 'row-main' }, h('h3', {}, name), h('p', { className: 'muted tiny' }, example)),
      select(`selected_${level}`, selected?.id || '',
        [['', '不播放'], ...effects.map(({ id, name }) => [id, name])],
        { className: 'control', 'aria-label': `${name}使用的效果`, onChange: act((event) => settings({ [`selected_${level}`]: event.target.value })) }),
      button(`演示${name}`, preview(demo?.id, level), { disabled: !demo || !data.installed }));
  });
  const regularEffects = data.effects.filter((effect) => effect.kind !== 'file');
  const localEffects = data.effects.filter((effect) => effect.kind === 'file');
  const usedAssets = new Set(data.effects.map((effect) => effect.params?.asset_id).filter(Boolean));
  const tab = uiState.libraryTab || 'effects';
  root.append(h('section', { className: 'card celebration-bindings' },
    h('header', { className: 'card-head' }, h('h3', {}, '场景绑定'), toggle('installed', '播放庆祝效果')), sceneCards),
    h('div', { className: 'tabs', role: 'group', 'aria-label': '庆祝管理' }, [['effects', '效果库'], ['assets', '图片素材'], ['local', '高级本地效果']].map(([id, label]) =>
      button(label, () => { uiState.libraryTab = id; return context.refresh(); }, { className: `tab ${tab === id ? 'active' : ''}`, 'aria-pressed': tab === id }))),
    tab === 'effects' ? h('section', { className: 'celebration-section', 'aria-label': '效果库' },
      h('div', { className: 'settings-heading' }, h('h2', {}, '效果库'), button('从模板创建', () => edit())),
      ...renderPaged('effectsPage', '庆祝效果', regularEffects, 12, 'celebration-effect-grid', effectCard))
    : tab === 'assets' ? h('section', { className: 'celebration-section', 'aria-label': '图片素材' },
      h('div', { className: 'settings-heading' }, h('h2', {}, '图片素材'), button('导入图片素材', () => importFile('asset'))),
      ...renderPaged('assetsPage', '图片素材', data.assets, 16, 'celebration-asset-grid', (asset) => {
        const inUse = usedAssets.has(asset.id);
        return h('article', { className: 'settings-card celebration-asset', 'data-view-key': asset.id },
          h('img', { src: assetUrl(asset), width: '64', height: '64', alt: '' }), h('h3', {}, asset.name),
          !asset.builtin && h('div', { className: 'toolbar-actions' }, button('删除素材', () => confirmDelete(
            '删除图片素材', `删除「${asset.name}」？`, () => run('asset.delete', { id: asset.id }),
          ), { disabled: inUse }), inUse && h('span', { className: 'muted tiny' }, '效果正在使用此素材')));
      }))
    : h('section', { className: 'settings-card celebration-advanced' },
      toggle('allow_code_plugins', '启用可信本地效果代码'),
      h('p', { className: 'muted tiny' }, '仅导入你完全信任的 .mjs 文件。它可以访问应用页面和业务操作。开启后选择文件，先预览，再从对应的场景选择所导入的效果。'),
      h('div', { className: 'toolbar-actions' }, button('导入本地效果', () => importFile('effect'), { disabled: !data.allow_code_plugins })),
      ...renderPaged('localEffectsPage', '本地效果', localEffects, 12, 'celebration-effect-grid', effectCard)));
  return () => {};
}
export function mountBackground(context) {
  let data = context.data, cursor = context.events.at(-1)?.sequence || 0, revision = -1;
  const runtime = createCelebrationRuntime({ fetchState: async () => data, fetchCode: (id) => context.query('effect.code', { id }), assetUrl: (id) => assetUrl(data.assets.find((asset) => asset.id === id)) });
  return {
    async update(next) {
      data = next.data;
      if (revision !== data.revision) { revision = data.revision; await runtime.refresh(); const errors = runtime.errors(); if (errors.length) context.toast(`效果加载失败：${errors.join('；')}`, true); }
      for (const event of next.events.filter((event) => event.sequence > cursor)) {
        cursor = event.sequence;
        const payload = event.payload;
        if (event.type === 'item.completed') runtime.emit('item', { item: { content: payload.title }, todo: { name: payload.title } });
        if (event.type === 'todo.completed') runtime.emit('full', { todo: {
          id: payload.id, name: payload.title, itemCount: payload.itemCount, completedItemCount: payload.completedItemCount,
        } });
        if (event.type === 'growth.unlocked') runtime.achievement(payload);
        if (event.type === 'celebration.preview') {
          const errorCount = runtime.errors().length;
          const played = runtime.preview(payload.id, payload.level, {
            item: { content: '写好面试自我介绍' },
            todo: { name: '准备技术面试', itemCount: 3 },
            ...(payload.level === 'module' && { achievement: { title: '预览成长时刻', reason: '预览结束后可以继续配置效果' } }),
          });
          const errors = runtime.errors();
          if (errors.length > errorCount) context.toast(`效果预览失败：${errors.at(-1)}`, true);
          else if (!played) context.toast('无法预览此效果，请检查是否启用，或重新导入有效的本地代码。', true);
        }
      }
    },
    dispose: () => runtime.dispose(),
  };
}
