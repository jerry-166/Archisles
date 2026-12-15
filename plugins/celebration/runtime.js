import { readFile, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { BUILTIN_META } from './builtins.js';

const levels = ['item', 'full', 'module', 'both'];
const editableParameters = new Set(['duration', 'asset_id']);
const schemaTypes = new Set(['text', 'textarea', 'number', 'color', 'select', 'boolean']);

function objectLiteralAfter(code, exportName) {
  const match = new RegExp(`export\\s+const\\s+${exportName}\\s*=`).exec(code);
  if (!match) return null;
  const start = code.indexOf('{', match.index + match[0].length);
  if (start < 0) return null;
  let depth = 0, quote = '', escaped = false, lineComment = false, blockComment = false;
  for (let index = start; index < code.length; index++) {
    const char = code[index], next = code[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === quote) quote = '';
      continue;
    }
    if (char === '/' && next === '/') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return code.slice(start, index + 1);
  }
  return null;
}

/** 只执行 meta 里的对象字面量，不执行效果播放函数；允许注释，不允许函数/外部引用。 */
function metaOf(code) {
  const literal = objectLiteralAfter(code, 'meta');
  if (!literal) return {};
  try {
    const value = runInNewContext(`(${literal})`, Object.create(null), { timeout: 50, contextCodeGeneration: { strings: false, wasm: false } });
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function paramSchemaOf(meta) {
  const source = meta?.params;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const schema = {};
  for (const [key, raw] of Object.entries(source).slice(0, 16)) {
    if (!/^[a-z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    const spec = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : { type: typeof raw === 'number' ? 'number' : typeof raw === 'boolean' ? 'boolean' : 'text', default: raw };
    const type = String(spec.type || 'text');
    if (!schemaTypes.has(type)) continue;
    const row = { type };
    row.label = String(spec.label || key).trim().slice(0, 40) || key;
    const help = String(spec.help || spec.comment || spec.description || spec.note || '').trim().slice(0, 200);
    if (help) row.help = help;
    if (type === 'number') {
      for (const [name, max] of [['min', 1e6], ['max', 1e6], ['step', 1e4]]) {
        if (Number.isFinite(spec[name]) && Math.abs(spec[name]) <= max) row[name] = spec[name];
      }
      if (Number.isFinite(spec.default)) row.default = spec.default;
    } else if (type === 'boolean') {
      if (typeof spec.default === 'boolean') row.default = spec.default;
    } else if (type === 'select') {
      const options = Array.isArray(spec.options) ? spec.options.slice(0, 24).map((item) => typeof item === 'object' && item !== null ? { value: String(item.value ?? ''), label: String(item.label ?? item.value ?? '').slice(0, 40) } : { value: String(item), label: String(item).slice(0, 40) }).filter((item) => item.value && item.value.length <= 80) : [];
      if (!options.length) continue;
      row.options = options;
      const preferred = spec.default !== undefined && options.some((item) => item.value === String(spec.default)) ? String(spec.default) : options[0].value;
      row.default = preferred;
    } else {
      if (spec.default !== undefined) row.default = String(spec.default).slice(0, 500);
      if (type === 'textarea' && Number.isFinite(spec.rows)) row.rows = Math.max(2, Math.min(6, Math.round(spec.rows)));
      if (spec.placeholder !== undefined) row.placeholder = String(spec.placeholder).slice(0, 80);
    }
    schema[key] = row;
  }
  return schema;
}

const defaultsOf = (schema) => Object.fromEntries(Object.entries(schema).filter(([, spec]) => spec && Object.prototype.hasOwnProperty.call(spec, 'default')).map(([key, spec]) => [key, spec.default]));
const nameOf = (value) => { if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) throw new Error('效果名称应为 1—120 字'); return value.trim(); };
function paramsOf(value = {}, data) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 8192) throw new Error('参数应为不超过 8KB 的 JSON 对象');
  if (value.duration !== undefined && (!Number.isFinite(value.duration) || value.duration < 200 || value.duration > 6000)) throw new Error('duration 应为 200—6000 毫秒');
  if (value.asset_id && !data.assets.some((asset) => asset.id === value.asset_id)) throw new Error('图片素材不存在');
  return structuredClone(value);
}
export async function createPlugin(ctx) {
  const crane = await readFile(new URL('../../assets/mascot-crane-256.png', import.meta.url));
  await ctx.initialize({ version: 1, revision: 0, installed: true, allow_code_plugins: false,
    selected: { item: 'builtin.a1', full: 'builtin.a3', module: 'builtin.b2' },
    effects: BUILTIN_META.map((meta) => ({ id: `builtin.${meta.key.toLowerCase()}`, name: meta.name, level: meta.level, kind: 'builtin', origin: 'builtin', enabled: true, params: meta.key === 'B2' ? { asset_id: 'asset_builtin_crane' } : {} })),
    assets: [{ id: 'asset_builtin_crane', name: '小纸鹤（内置）', mime: 'image/png', data: crane.toString('base64'), builtin: true }], codes: {},
  });
  if (ctx.read().version !== 1) throw new Error('庆祝数据版本不受支持，请使用兼容客户端');
  // 只有成就卡（B2）会渲染贴纸；旧版本把 asset_id 写进了 B3，导致素材被“幽灵引用”，
  // 明明没有任何效果显示它，却永远删不掉。启动时清掉这些无效参数。
  const supportsAsset = (effect) => String(effect.template_key || (effect.id.startsWith('builtin.') ? effect.id.split('.')[1].toUpperCase() : '')) === 'B2';
  if (ctx.read().effects.some((effect) => effect.params?.asset_id && !supportsAsset(effect))) {
    await ctx.mutate((data, effects) => {
      for (const effect of data.effects) {
        if (effect.params?.asset_id && !supportsAsset(effect)) {
          const { asset_id, ...rest } = effect.params;
          effect.params = rest;
        }
      }
      data.revision++;
      effects.emit('celebration.changed', {});
    });
  }
  // 旧版导入的本地代码只存了 params，没有 param_schema；启动时从源码补一次，
  // 让 0.3.2 之前导入的效果也能直接看到声明式表单，而不是回退到 JSON。
  const legacyFileEffects = ctx.read().effects.filter((effect) => effect.kind === 'file'
    && !effect.param_schema && typeof ctx.read().codes?.[effect.id] === 'string');
  if (legacyFileEffects.length) {
    await ctx.mutate((data, effects) => {
      for (const effect of data.effects) {
        if (effect.kind !== 'file' || effect.param_schema || typeof data.codes?.[effect.id] !== 'string') continue;
        const schema = paramSchemaOf(metaOf(data.codes[effect.id]));
        if (!Object.keys(schema).length) continue;
        effect.param_schema = schema;
        effect.params = { ...defaultsOf(schema), ...effect.params };
      }
      data.revision++;
      effects.emit('celebration.changed', {});
    });
  }
  const get = (data, id) => { const row = data.effects.find((effect) => effect.id === id); if (!row) throw new Error('效果不存在'); return row; };
  const clearSelection = (data, id) => { for (const level of ['item', 'full', 'module']) if (data.selected[level] === id) data.selected[level] = ''; };
  const mutate = (fn) => ctx.mutate((data, effects) => { const result = fn(data, effects); data.revision++; effects.emit('celebration.changed', {}); return result; });
  const unique = (data, name, id) => { if (data.effects.some((row) => row.name === name && row.id !== id)) throw new Error('效果名称已存在'); };
  async function pick(input, extensions, limit) {
    const file = input.path || await ctx.services.pickFile?.(extensions); if (!file) return null;
    if (!extensions.includes(path.extname(file).slice(1).toLowerCase()) || (await stat(file)).size > limit) throw new Error(`文件类型不支持或超过 ${limit / 1024}KB`);
    return { file, bytes: await readFile(file) };
  }
  return {
    commands: {
      'celebration.settings': (input) => mutate((data) => {
        for (const [key, value] of Object.entries(input)) {
          if (['installed', 'allow_code_plugins'].includes(key)) { if (typeof value !== 'boolean') throw new Error('开关应为布尔值'); data[key] = value; }
          else if (key.startsWith('selected_') && ['item', 'full', 'module'].includes(key.slice(9))) {
            const level = key.slice(9);
            if (value) { const effect = get(data, value); if (!effect.enabled || ![level, 'both'].includes(effect.level) || effect.kind === 'file' && !data.allow_code_plugins) throw new Error('效果已停用、层级不匹配或本地代码未启用'); }
            data.selected[level] = value;
          } else throw new Error('未知庆祝设置');
        }
        if (!data.allow_code_plugins) for (const effect of data.effects.filter((effect) => effect.kind === 'file')) clearSelection(data, effect.id);
      }),
      'effect.create': (input) => mutate((data) => {
        const name = nameOf(input.name); unique(data, name);
        const template = BUILTIN_META.find((meta) => meta.key === input.template_key); if (!template) throw new Error('模板不存在');
        const level = input.level || template.level; if (!levels.includes(level)) throw new Error('效果层级无效');
        const row = { id: `user.${randomUUID()}`, name, kind: 'template', origin: 'user', enabled: true, template_key: template.key, level, params: paramsOf(input.params, data) };
        data.effects.push(row); return row;
      }),
      'effect.update': (input) => mutate((data) => {
        const effect = get(data, input.id);
        if (input.name !== undefined) { const name = nameOf(input.name); unique(data, name, effect.id); effect.name = name; }
        if (input.level !== undefined) {
          if (!levels.includes(input.level)) throw new Error('触发层级无效');
          effect.level = input.level;
          for (const level of levels.slice(0, 3)) {
            if (data.selected[level] === effect.id && ![level, 'both'].includes(effect.level)) delete data.selected[level];
          }
        }
        if (input.params !== undefined) effect.params = paramsOf(input.params, data);
        if (input.parameterEdits !== undefined) {
          const edits = input.parameterEdits;
          if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new Error('效果参数无效');
          const params = { ...effect.params };
          for (const [key, value] of Object.entries(edits)) {
            if (!editableParameters.has(key)) throw new Error('该参数由效果本身管理');
            if (value === null) delete params[key];
            else params[key] = value;
          }
          effect.params = paramsOf(params, data);
        }
        if (input.enabled !== undefined) { if (typeof input.enabled !== 'boolean') throw new Error('开关应为布尔值'); effect.enabled = input.enabled; if (!effect.enabled) clearSelection(data, effect.id); }
        return effect;
      }),
      'effect.delete': (input) => mutate((data) => { const effect = get(data, input.id); if (effect.origin === 'builtin') throw new Error('内置效果可停用，不可删除'); clearSelection(data, effect.id); data.effects = data.effects.filter((e) => e.id !== effect.id); delete data.codes[effect.id]; }),
      async 'effect.import'(input) {
        if (!ctx.read().allow_code_plugins) throw new Error('请先明确启用可信本地代码');
        const chosen = await pick(input, ['mjs'], 128 * 1024); if (!chosen) return { cancelled: true };
        const code = chosen.bytes.toString('utf8');
        if (!/export\s+default\b/.test(code) || !/export\s+const\s+meta\s*=/.test(code)) throw new Error('代码需导出 meta 与 default 播放函数');
        const meta = metaOf(code);
        const level = levels.includes(meta.level) ? meta.level : /level\s*:\s*['"](item|full|module|both)['"]/.exec(code)?.[1] || 'module';
        const name = nameOf(input.name || (typeof meta.name === 'string' ? meta.name : '') || /name\s*:\s*['"]([^'"]+)['"]/.exec(code)?.[1] || path.basename(chosen.file));
        const paramSchema = paramSchemaOf(meta);
        const id = `file.${createHash('sha256').update(code).digest('hex').slice(0, 24)}`;
        return mutate((data) => {
          if (!data.allow_code_plugins) throw new Error('请先明确启用可信本地代码');
          if (data.codes[id]) {
            const existing = get(data, id);
            existing.param_schema = paramSchema;
            existing.params = { ...defaultsOf(paramSchema), ...existing.params };
            return existing;
          }
          unique(data, name);
          let params = {};
          try { params = paramsOf(defaultsOf(paramSchema), data); } catch {}
          const row = { id, name, kind: 'file', origin: 'user', enabled: true, level, params, param_schema: paramSchema };
          data.codes[id] = code; data.effects.push(row); return row;
        });
      },
      async 'effect.replaceCode'(input) {
        if (!ctx.read().allow_code_plugins) throw new Error('请先明确启用可信本地代码');
        const effect = get(ctx.read(), input.id);
        if (effect.kind !== 'file') throw new Error('只有本地代码效果可以更新代码');
        const chosen = await pick(input, ['mjs'], 128 * 1024); if (!chosen) return { cancelled: true };
        const code = chosen.bytes.toString('utf8');
        if (!/export\s+default\b/.test(code) || !/export\s+const\s+meta\s*=/.test(code)) throw new Error('代码需导出 meta 与 default 播放函数');
        const paramSchema = paramSchemaOf(metaOf(code));
        return mutate((data) => {
          const target = get(data, effect.id);
          data.codes[target.id] = code;
          target.param_schema = paramSchema;
          target.params = { ...defaultsOf(paramSchema), ...target.params };
          return target;
        });
      },
      'effect.code'(input) {
        const data = ctx.read();
        if (!data.allow_code_plugins || typeof input.id !== 'string' || get(data, input.id).kind !== 'file' ||
            !data.codes[input.id]) throw new Error('本地代码未启用或不存在');
        const code = data.codes[input.id];
        if (!input.forFrame) return code;
        const effect = get(data, input.id);
        if (!effect.enabled || !data.installed) throw new Error('效果或庆祝反馈未启用');
        if (!levels.slice(0, 3).includes(input.level) || ![input.level, 'both'].includes(effect.level)) {
          throw new Error('效果与演示场景不匹配');
        }
        const assets = Object.fromEntries(data.assets.map(a => [a.id, `data:${a.mime};base64,${a.data}`]));
        return { code, assets };
      },
      'effect.preview': (input) => ctx.mutate((data, effects) => {
        const effect = get(data, input.id);
        if (!effect.enabled || !data.installed || effect.kind === 'file' && !data.allow_code_plugins) throw new Error('效果或庆祝反馈未启用');
        const level = input.level ?? (effect.level === 'both' ? 'full' : effect.level);
        if (!levels.slice(0, 3).includes(level) || ![level, 'both'].includes(effect.level)) throw new Error('效果与演示场景不匹配');
        effects.emit('celebration.preview', { id: effect.id, level });
      }),
      async 'asset.import'(input) {
        const chosen = await pick(input, ['png', 'webp'], 512 * 1024); if (!chosen) return { cancelled: true };
        const bytes = chosen.bytes;
        const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const webp = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
        if (!png && !webp) throw new Error('图片文件内容无效');
        const id = `asset_${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`;
        return mutate((data) => {
          const existing = data.assets.find((asset) => asset.id === id); if (existing) return existing;
          const row = { id, name: nameOf(input.name || path.basename(chosen.file)), mime: png ? 'image/png' : 'image/webp', data: bytes.toString('base64') };
          data.assets.push(row); return row;
        });
      },
      'asset.delete': (input) => mutate((data) => {
        const asset = data.assets.find((a) => a.id === input.id); if (!asset) throw new Error('素材不存在');
        if (asset.builtin) throw new Error('内置素材不可删除');
        if (data.effects.some((effect) => effect.params?.asset_id === asset.id)) throw new Error('素材仍被效果引用');
        data.assets = data.assets.filter((a) => a.id !== asset.id);
      }),
    },
    snapshot() { const { codes, ...state } = ctx.read(); return { ...state, templates: BUILTIN_META }; },
    dispose() {},
  };
}

