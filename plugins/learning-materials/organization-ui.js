import { h, button, input, select, field, dialogForm, confirmDelete, guarded } from '../../shared/ui.js';
import { protoButton } from '../../renderer/v030/shell-parts.js';

export function materialOrganization(context, kinds) {
  const { data, run } = context;
  const act = (fn) => guarded(context, fn);
  const candidateCompanies = data.companies.map((row) => [row.id, row.name]);
  const aliases = () => data.companyAliases || [];

  function companyChoices(company, candidates = []) {
    const options = [];
    const seen = new Set();
    const push = (id, label) => { if (seen.has(String(id))) return; seen.add(String(id)); options.push([String(id), label]); };
    if (company && !company.available) push(company.id, `${company.name}（当前不可用）`);
    for (const row of candidates) push(row.id, `${row.name}（可能是）`);
    for (const [id, name] of candidateCompanies) push(id, name);
    return options;
  }

  function chooseCompany(material) {
    const naming = material.naming;
    const hint = material.companyNameHint;
    const candidates = material.companyCandidates || [];
    const suggestions = material.companySuggestions || [];
    const initial = material.company?.id || (suggestions.length === 1 ? suggestions[0].id : '') || (candidates.length === 1 ? candidates[0].id : '');
    const saveAlias = !!hint && !material.company;
    dialogForm({ title: `公司关联：${material.title}`,
      description: '选择公司档案里的公司；也能把文件名里的写法记成别名，之后同名文件自动关联。',
      content: h('div', { className: 'form-stack' },
        naming
          ? h('p', { className: 'muted tiny' }, `文件名解析：${naming.company} · ${naming.role} · ${naming.round} · ${naming.purpose}`)
          : h('p', { className: 'muted tiny' }, '文件名不符合「公司-岗位-轮次-用途」，只能手动选择公司。'),
        hint && !material.company && h('p', { className: 'muted tiny' }, candidates.length
          ? `「${hint}」没有唯一对应，档案里接近的是：${candidates.map((row) => row.name).join('、')}。`
          : `档案里没有「${hint}」。可以先选一家公司；也可以先在公司档案里建好这家公司再关联。`),
        !candidateCompanies.length && h('p', { className: 'muted' }, '目前没有可选公司。公司档案可用后，会在这里列出；已有的关联仍可解除。'),
        field('关联公司', select('companyId', initial, [['', '暂不关联'], ...companyChoices(material.company, candidates)])),
        saveAlias && field(`把「${hint}」记为别名（之后自动关联）`, h('input', { type: 'checkbox', name: 'saveAlias', value: 'yes', checked: true })),
        material.company && h('p', { className: 'muted tiny' }, `当前关联：${material.company.name}${sourceLabel(material)}`)),
      onSave: async ({ companyId, saveAlias: withAlias }) => {
        if (companyId === (material.company?.id || '')) return undefined;
        if (!companyId) {
          await run('material.company', { id: material.id, companyId: null });
          context.toast('已解除关联，之后自动关联会跳过这篇');
          return undefined;
        }
        if (withAlias === 'yes' && hint) {
          const result = await run('material.company.bulk', { text: hint, companyId, createAlias: true });
          context.toast(`已关联 ${result.linked} 篇，并记下别名「${result.alias?.alias || hint}」`);
          return undefined;
        }
        await run('material.company', { id: material.id, companyId });
        return undefined;
      },
    });
  }

  function sourceLabel(material) {
    if (material.companySource === 'auto') return '（按文件名自动关联）';
    if (material.companySource === 'auto-partial') return '（按包含关系自动关联，建议核对）';
    return '';
  }

  const organize = act(async (material) => {
    dialogForm({ title: `资料设置：${material.title}`,
      content: h('div', { className: 'form-stack' },
        field('资料类别', select('kind', material.kind, kinds)),
        h('p', { className: 'muted tiny' }, '每篇资料独立统计学习与复盘；公司归属请用「公司关联」。')),
      submitLabel: '保存分类', onSave: (values) => run('material.update', { id: material.id, kind: values.kind }),
    });
  });

  function companyNote(material) {
    if (material.company) {
      const text = `关联公司：${material.company.name}${material.company.available ? '' : ' · 公司当前不可用'}${sourceLabel(material)}`;
      return h('p', { className: 'muted tiny' }, text);
    }
    if (material.companyNameHint) {
      const near = material.companyCandidates?.length ? `，接近：${material.companyCandidates.map((row) => row.name).join('、')}` : '';
      return h('p', { className: 'muted tiny' }, `文件名公司「${material.companyNameHint}」未对上档案${near}`);
    }
    if (material.companySuggestions.length) return h('p', { className: 'muted tiny' }, `建议关联：${material.companySuggestions.map((row) => row.name).join('、')}`);
    return null;
  }

  function editAlias(alias = {}, done) {
    const candidates = companyChoices(alias.company);
    dialogForm({ title: '添加公司别名',
      description: '填写文件名里可能出现的公司写法，指向公司档案里的一家公司；以后同名文件自动关联。',
      content: h('div', { className: 'form-stack' },
        field('别名（文件名里的写法）', input('alias', alias.alias || '', { required: true, maxlength: 60 })),
        field('公司', select('companyId', alias.company?.id || '', [['', '请选择公司'], ...candidates], { required: true }))),
      onSave: async (values) => { await run('company.alias.save', { ...values, id: alias.id }); done?.(); },
    });
  }

  /** 公司匹配总览：自动关联、未匹配分组、别名维护。 */
  function matchPanel(uiState) {
    const panel = h('div', { className: 'form-stack' });
    const close = dialogForm({ title: '公司匹配', variant: 'reading', content: panel });
    const refreshPanel = () => { close(); context.refresh(); };
    function paint() {
      const linked = data.materials.filter((m) => m.company);
      const auto = linked.filter((m) => String(m.companySource || '').startsWith('auto'));
      const review = linked.filter((m) => m.companySource === 'auto-partial');
      const unmatched = data.materials.filter((m) => !m.company && m.companyNameHint);
      const groups = new Map();
      for (const material of unmatched) {
        if (!groups.has(material.companyNameHint)) groups.set(material.companyNameHint, []);
        groups.get(material.companyNameHint).push(material);
      }
      panel.replaceChildren(
        h('p', { className: 'muted tiny' }, `共 ${data.materials.length} 篇；已关联 ${linked.length} 篇，其中按文件名自动 ${auto.length} 篇。`),
        h('div', { className: 'toolbar-actions' },
          button('按文件名自动关联', act(async () => {
            const result = await run('material.company.auto');
            close();
            context.toast(`已自动关联 ${result.linked} 篇${result.unmatched.length ? `；还有 ${result.unmatched.length} 篇没对上公司` : ''}`);
          }), { className: 'primary', disabled: !candidateCompanies.length }),
          protoButton('扫描目录', act(async () => {
            const ids = data.roots.filter((root) => root.active).map((root) => root.id);
            for (const rootId of ids) await run('root.scan', { id: rootId });
            close();
            context.toast(`已重新扫描 ${ids.length} 个目录`);
          }), 'small')),
        h('h3', {}, `待处理 · ${unmatched.length} 篇`),
        unmatched.length ? [...groups].map(([text, list]) => h('div', { className: 'settings-card', 'data-view-key': `hint-${text}` },
          h('p', { className: 'path-text' }, `「${text}」· ${list.length} 篇`),
          h('p', { className: 'muted tiny' }, list.slice(0, 3).map((row) => row.title).join('、') + (list.length > 3 ? ' 等' : '')),
          h('div', { className: 'toolbar-actions' }, button('关联到…', () => linkText(text, list.length)),
            button('先跳过', act(async () => { for (const row of list) await run('material.company.ignore', { id: row.id }); close(); context.toast(`已跳过 ${list.length} 篇，之后自动关联不再处理`); })))))
          : h('p', {}, '没有待处理的文件名公司。'),
        review.length > 0 && h('details', { className: 'settings-card' },
          h('summary', {}, `待核对 · ${review.length} 篇（按包含关系自动关联）`),
          h('p', { className: 'muted tiny' }, '这些是文件名公司和档案公司只有包含关系时链上的，确认或改选一下更稳。'),
          review.map((material) => h('div', { className: 'settings-card', 'data-view-key': material.id },
            h('p', { className: 'path-text' }, `${material.title} → ${material.company.name}`),
            h('div', { className: 'toolbar-actions' },
              // 确认后不关弹窗：就地把它移出「待核对」，接着处理下一条。
              button('确认', act(async () => {
                await run('material.company', { id: material.id, companyId: material.company.id });
                material.companySource = 'manual';
                context.toast('已确认关联');
                paint();
              })),
              button('改选或解除', () => { close(); chooseCompany(material); }))))),
        aliasSection(),
      );
    }
    function linkText(text, count) {
      dialogForm({ title: `把「${text}」关联到公司`,
        description: `会给这 ${count} 篇资料建立关联，并把「${text}」记为别名，之后同名文件自动关联。`,
        content: h('div', { className: 'form-stack' }, field('公司', select('companyId', '', [['', '请选择公司'], ...candidateCompanies], { required: true }))),
        onSave: async ({ companyId }) => {
          const result = await run('material.company.bulk', { text, companyId, createAlias: true });
          close();
          context.toast(`已关联 ${result.linked} 篇，并记下别名「${result.alias?.alias || text}」`);
        },
      });
    }
    function aliasSection() {
      const list = aliases();
      return h('details', { className: 'settings-card', open: true },
        h('summary', {}, `公司别名 · ${list.length}`),
        h('p', { className: 'muted tiny' }, '别名让文件名里的写法（例如「蚂蚁集团」）对上档案公司（例如「蚂蚁科技集团股份有限公司」）。'),
        list.length ? list.map((alias) => h('div', { className: 'settings-card', 'data-view-key': alias.id },
          h('p', { className: 'path-text' }, `${alias.alias} → ${alias.company.name}${alias.company.available ? '' : ' · 公司当前不可用'}`),
          h('div', { className: 'toolbar-actions' },
            button('修改', () => { close(); editAlias(alias, refreshPanel); }),
            button('移除', () => { close(); confirmDelete('移除公司别名', '移除后同名文件不再自动关联到这家公司，已建立的关联保留。', async () => { await run('company.alias.remove', { id: alias.id }); }); }))))
          : h('p', {}, '还没有别名。'),
        button('添加别名', () => { close(); editAlias({}, refreshPanel); }, { disabled: !candidateCompanies.length }));
    }
    paint();
  }

  return { chooseCompany, organize, matchPanel, companyNote };
}
