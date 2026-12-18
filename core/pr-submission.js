export const PR_CONFIRMATION_VERSION = '2026-12-17';

export const PR_CONFIRMATION_ITEMS = Object.freeze([
  {
    id: 'public',
    title: 'PR 内容会立即公开',
    detail: '提交到 GitHub 公开投稿仓库后，ZIP、条目 JSON、README 和投稿说明对所有人可见；不要放入邮箱、验证码、内部备注、个人数据或任何密钥。',
  },
  {
    id: 'files',
    title: '只写本次确认的文件',
    detail: '仅写入 plugin-store/packages/<插件ID>-<版本>.zip、同名条目 JSON、包内 README 和公开投稿说明，不写入本地插件数据、其他投稿或本地路径。',
  },
  {
    id: 'identity',
    title: '以 GitHub 账号和提交 SHA 收件',
    detail: '维护者按仓库平台账号与 PR head SHA 登记发布者，不信任提交者在条目 JSON 里自填的 publisherId、署名或邮箱；首次投稿先登记并返回发布者标识。',
  },
  {
    id: 'authority',
    title: '确认拥有分发授权',
    detail: '确认该包由本人制作或已获得作者许可，可公开分发，并同意进入人工审核、修订留痕和违规下架流程。',
  },
  {
    id: 'no-fake-write',
    title: '本地客户端不伪造写入成功',
    detail: '未配置真实仓库凭据或尚未手动提交 PR 时，客户端只生成待提交文件和确认记录，不会声称 PR 已创建或审核已通过。',
  },
  {
    id: 'withdraw-update',
    title: '更新、撤回与关闭按 PR 状态同步',
    detail: '后续修订、关闭或撤回由维护者在同步 PR 时按仓库、PR 编号与 head SHA 固化；敏感资料不得通过公开 PR 传递。',
  },
]);

export function buildPrGuide() {
  return [
    '# Archisles 社区插件 GitHub PR 投稿指南',
    '',
    `协议版本：${PR_CONFIRMATION_VERSION}`,
    '',
    'GitHub PR 是公开投稿入口，适合愿意公开展示包和讨论的开发者。普通用户也可以走客户端内的页面投稿，不需要 GitHub 账号。两条入口都必须经过平台人工审核。',
    '',
    '## PR 放什么',
    '',
    '- `plugin-store/packages/<插件ID>-<版本>.zip`：与本地确认快照一致的插件包，不含用户数据、隐藏文件、数据库、私钥或 `node_modules`。',
    '- `plugin-store/packages/<插件ID>-<版本>.json`：同名条目 JSON，字段与现有 `check:submission` 规则一致。',
    '- 包内 `README.md`：使用说明、权限用途和试用步骤。',
    '- 公开投稿说明：说明用途、更新日志和需要审核关注的变更。',
    '',
    '## PR 不要放什么',
    '',
    'PR 内容会立即公开。邮箱、验证码、内部备注、真实用户记录、账号、Token、私钥、日志、本地绝对路径和任何不愿公开的资料都不得写入 PR。',
    '',
    '## 写入前确认协议',
    '',
    ...PR_CONFIRMATION_ITEMS.flatMap((item, index) => [`${index + 1}. **${item.title}**：${item.detail}`]),
    '',
    '在客户端完成确认后，只会生成本地待提交文件夹：包含上述公开文件、`SUBMISSION.md`（公开投稿说明）与 `confirmation.json`（确认记录，不含私密材料）。客户端不会自动打开 PR，也不会在没有真实仓库凭据时声称写入成功。请自行检查文件后再通过 GitHub 提交 PR。',
    '',
    '## 收件与归属',
    '',
    '- 维护者按仓库、PR 编号和 head SHA 去重并固化材料，不信任提交者自填的署名或 `publisherId`。',
    '- 首次投稿先登记并返回发布者标识；已有页面投稿身份时，经双向验证后可绑定到同一发布者。',
    '- 同一插件 ID 只能属于一个发布者；同一版本不能指向不同包内容；更新须基于已通过并上架的版本填写更新日志。',
    '- PR 的后续提交、关闭和撤回会按新 head SHA 或关闭状态同步；审核中的批准以当前 SHA 为准，旧批准不能沿用。',
    '',
    '## 审核与发布',
    '',
    'PR 只负责公开材料和讨论，不代表审核通过。维护者审核插件只能读取固定 SHA 的收件材料并提交人工决定，不能签发商店索引；通过后仍需独立发行复核与发布，发布成功前不会提供正式分享入口。',
  ].join('\n');
}

export function buildPrSubmissionNote({ pluginId, version, releaseNotes = '', publicNote = '', guide }) {
  return [
    `# 插件投稿 · ${pluginId} v${version}`,
    '',
    '来源：GitHub PR（公开投稿）',
    '',
    '## 公开说明',
    '',
    publicNote.trim() || '（未填写）',
    '',
    '## 更新日志',
    '',
    releaseNotes.trim() || '（首次提交）',
    '',
    '## 写入确认',
    '',
    `确认协议版本：${PR_CONFIRMATION_VERSION}`,
    '提交者确认：拥有分发授权；PR 内不含邮箱、验证码、内部备注、用户数据或密钥；以 GitHub 账号与 PR head SHA 收件，不依赖自填 publisherId。',
    '',
    '## 完整指南',
    '',
    guide,
    '',
  ].join('\n');
}