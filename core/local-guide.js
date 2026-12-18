import { readFileSync } from 'node:fs';
import path from 'node:path';

export const LOCAL_GUIDE_VERSION = '2026-12-16.1';
export const LOCAL_GUIDE_TITLE = 'Archisles 插件开发说明 · 本地自用版';

const SAMPLE_FILES = ['manifest.json', 'runtime.js', 'ui/index.html', 'ui/app.js', 'ui/style.css', 'README.md'];

function sampleText(root) {
  const base = path.join(root, 'samples', 'reading-counter');
  return SAMPLE_FILES.map((name) => {
    let body = '';
    try { body = readFileSync(path.join(base, name), 'utf8').trim(); } catch { body = '（示例文件缺失）'; }
    return `--- ${name} ---\n${body}`;
  }).join('\n\n');
}

export const EXAMPLE_IDEA = '我想做一个读书计数器，点一次加一本，能撤销上一次操作，关掉再打开还能记住。';
export const EXAMPLE_CHECK = [
  '点两次「加一本」，再点一次「撤销上一次」，页面应显示 1 本',
  '关闭页面后重新打开，仍应显示 1 本',
  '全程不联网，记录只保存在这台设备上',
];
export const SUPPLEMENT_REQUEST = '请把上述插件整理成可以直接下载的完整 ZIP，包含 manifest.json、runtime.js、ui/index.html、ui/app.js 和所有运行需要的文件（例如 style.css、README.md）。不要只给代码片段，也不要要求我安装 Node.js、运行命令或配置环境；请提供可下载的 .zip 文件，或明确告诉我怎样在你的工具里下载它。';

export function buildLocalGuide({ root, appVersion = '' } = {}) {
  const versionLine = appVersion ? `（客户端 ${appVersion}）` : '';
  const guide = [
    `${LOCAL_GUIDE_TITLE}${versionLine}`,
    `文档版本：${LOCAL_GUIDE_VERSION} · 契约：apiVersion 2`,
    '',
    '你是 Archisles 插件开发者。请根据用户的需求制作一个静态插件成品，用户会把它导入 Archisles 客户端在本机使用，不需要上传到商店。',
    '',
    '一、交付要求',
    '1. 交付一个完整文件夹，或一个可以直接下载的 ZIP；ZIP 或文件夹顶层必须直接包含 manifest.json。',
    '2. 必须包含全部运行文件：manifest.json、runtime.js（后台逻辑）、ui/index.html（页面）、ui/app.js（页面脚本），以及可选的 ui/style.css、README.md。不要只给代码片段。',
    '3. 成品必须能直接导入运行。不要要求用户安装 Node.js、运行 npm、执行构建命令或安装依赖；不要包含 package.json、node_modules、数据库、私钥、.env、隐藏文件、.git、__MACOSX 或系统文件。',
    '4. 资源全部使用相对路径。页面 HTML 不能写内联 <script> 或 onclick 等内联事件，脚本必须放在单独的 .js 文件里，用 <script type="module" src="./app.js"></script> 引入。',
    '5. 插件不能联网（不能使用 fetch、XMLHttpRequest、WebSocket 或外链资源），不能读写本地文件，不能调用 Node/Electron API，只能通过宿主接口读写自己的数据。',
    '6. 不要收集真实个人数据；示例和默认内容使用合成数据。',
    '',
    '二、manifest.json 契约（apiVersion 必须为 2）',
    '- id：小写字母、数字和连字符，字母开头，最多 64 个字符，且不能使用官方保留 ID（action-workbench、mail-workflow、recruitment、learning-materials、growth-archive、celebration）或 focus-counter；也不能写 signature、keyId、publisherId 字段。',
    '- name：最多 60 个字符；version：三段数字，如 1.0.0；runtime：后台入口文件相对路径；dataVersion：可选正整数。',
    '- pages：至少一项，格式 { "id": "home", "title": "页面标题", "placement": "nav"（或 sub / settings）, "entry": "ui/index.html", "order": 80 }；entry 必须是实际存在的 .html 文件；placement 为 nav 的页面最多 5 项。',
    '- commands：页面可通过 command.query 调用的后台命令名数组（如 ["reading.add", "reading.undo"]）。',
    '- permissions：只能是以下集合的子集：storage.self（保存自己的数据，最多 5 MiB）、ui.toast（显示一条简短提示）、ui.confirm（请求确认一次操作）、ui.setActions（在插件页顶部添加操作按钮，最多 3 个）、ui.setBadge（在左侧导航显示数字角标）。',
    '- grants 与 exports 必须为空（不写或写 [] 与 {}）；本地插件不允许跨插件读取、调用或导出。',
    '- 推荐同时提供 author、description、README.md，以及 purposes 对象逐项解释权限用途；缺少这些发行资料仍可本地自用，但提交审核前必须补齐。',
    '- 可选 config：{ "autoRefresh": { "type": "boolean", "default": true, "label": "说明" } }。',
    '',
    '三、后台 runtime.js 接口',
    'const api = window.pluginRuntime;',
    'api.start(async (command, payload) => { ... return 结果; });',
    '可以在后台 await api.call(method, params)：storage.read {key}、storage.mutate {key,value}（或 storage.set）、storage.get {key}、storage.remove {key}、storage.list {after}、log.write {message}。',
    '不要调用其他方法；不能访问网络、文件系统、process 或 require。',
    '',
    '四、页面 ui/app.js 协议',
    '1. 页面加载后向父窗口发送 { v: 1, t: "ready", nonce }（nonce 从 location 查询参数读取）。',
    '2. 监听 message，收到 { v: 1, t: "init", nonce, page, locale, colorScheme } 后记录 instanceId。',
    '3. 调用宿主：parent.postMessage({ v: 1, t: "call", id: "1", instanceId, method, params }, "*")，按 id 等待 { v: 1, t: "result", id, ok, data } 或 { ok: false, error: { code, message } }。',
    '4. 可用方法：storage.get / storage.set / storage.remove / storage.list；command.query { command, payload }；ui.toast { message }（不超过 200 字）；ui.confirm { message }；ui.describe { subtitle }；ui.setActions { actions: [{ id, label, kind }] }；ui.setBadge { value }（非负整数）；config.get。',
    '5. 会收到宿主事件 { v: 1, t: "event", name, data }，例如 theme.changed（data.colorScheme）和 actions.clicked（data.id）。',
    '',
    '五、完整示例：读书计数器（可照此结构实现用户需求）',
    sampleText(root),
    '',
    '六、交付前自检',
    ...EXAMPLE_CHECK.map((line, index) => `${index + 1}. ${line}`),
    '交付时请附上三步试用方法，并确认文件夹或 ZIP 中包含上述全部运行文件。',
  ].join('\n');
  return {
    docVersion: LOCAL_GUIDE_VERSION,
    protocol: 2,
    title: LOCAL_GUIDE_TITLE,
    guide,
    supplement: SUPPLEMENT_REQUEST,
    exampleIdea: EXAMPLE_IDEA,
    exampleCheck: EXAMPLE_CHECK,
  };
}