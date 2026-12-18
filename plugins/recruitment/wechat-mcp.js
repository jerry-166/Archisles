/**
 * WeChatDataAnalysis 本地 MCP 客户端：纯 Node fetch 发 JSON-RPC `tools/call`。
 *
 * 本机 MCP 消息协议：
 *   POST http://127.0.0.1:10392/mcp，Authorization: Bearer <token>
 *   返回优先读 result.structuredContent，其次 result.content[0].text。
 *
 * 这里只允许连本机地址（127.0.0.1 / localhost / ::1），不做远程下发，也不自动拉起应用。
 */
export const DEFAULT_WECHAT_MCP_URL = 'http://127.0.0.1:10392/mcp';
export const WECHAT_PAGE_SIZE = 50;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class WechatMcpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WechatMcpError';
    this.code = code;
  }
}

export function createWechatClient({ url = DEFAULT_WECHAT_MCP_URL, token = '', fetchImpl = globalThis.fetch, timeoutMs = 15000, account = '' } = {}) {
  if (typeof fetchImpl !== 'function') throw new WechatMcpError('config', '当前环境不支持网络请求');
  let endpoint;
  try { endpoint = new URL(String(url || DEFAULT_WECHAT_MCP_URL)); }
  catch { throw new WechatMcpError('config', 'MCP 地址格式不正确'); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || !LOOPBACK.has(endpoint.hostname)) {
    throw new WechatMcpError('config', '只允许连接本机的 WeChatDataAnalysis 服务（127.0.0.1）');
  }
  let sequence = 0;

  async function call(name, args = {}) {
    if (!token) throw new WechatMcpError('unauthorized', '还没有填写 WeChatDataAnalysis 的 MCP Token');
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    let response;
    try {
      response = await fetchImpl(endpoint.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: ++sequence, method: 'tools/call',
          params: { name, arguments: account && args.account === undefined ? { ...args, account } : args },
        }),
        signal,
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new WechatMcpError('timeout', 'WeChatDataAnalysis 服务没有响应（超时）');
      throw new WechatMcpError('unreachable', `连不上 WeChatDataAnalysis 服务（${endpoint.host}），请确认应用已打开并开启了 MCP 服务`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new WechatMcpError('unauthorized', 'MCP Token 不正确，请在 WeChatDataAnalysis 设置里复制最新 Token 后重新填写');
    }
    if (!response.ok) throw new WechatMcpError('http', `WeChatDataAnalysis MCP 返回 HTTP ${response.status}`);
    let payload;
    try { payload = await response.json(); }
    catch { throw new WechatMcpError('parse', 'WeChatDataAnalysis 返回的不是有效 JSON'); }
    if (payload?.error) throw new WechatMcpError('mcp', payload.error.message || String(payload.error));
    const result = payload?.result || {};
    if (result.structuredContent != null) return result.structuredContent;
    const content = Array.isArray(result.content) ? result.content : [];
    if (content[0]?.text) {
      try { return JSON.parse(content[0].text); } catch { return { raw_text: content[0].text }; }
    }
    return result;
  }

  /** 只报「已连接 / 未连接 + 原因」，不猜 WDA 是否安装；原因分：连不上、Token 错、库没就绪、微信没登录。 */
  async function status() {
    try {
      const info = await call('wechat.core.get_status');
      const accounts = Array.isArray(info.accounts) ? info.accounts : [];
      const dbReady = !!info.dbReady;
      if (!dbReady) {
        return { connected: false, code: 'db_not_ready', url: endpoint.href, accounts,
          message: 'MCP 已连上，但微信数据库还没就绪：请先在 WeChatDataAnalysis 里完成解密与索引构建。' };
      }
      if (!accounts.length && !info.defaultAccount) {
        return { connected: false, code: 'not_logged_in', url: endpoint.href, accounts: [],
          message: '没有读到微信账号：请确认微信桌面版已登录，并在 WeChatDataAnalysis 里刷新后重新检测。' };
      }
      return {
        connected: true, code: 'connected', url: endpoint.href, dbReady,
        accounts, defaultAccount: info.defaultAccount || accounts[0] || '',
        toolCount: Number(info.toolCount) || 0, source: info.defaultSource || '',
        message: `已连接 · ${info.defaultSource || '数据就绪'} · ${accounts.length || 1} 个账号`,
      };
    } catch (error) {
      const code = error instanceof WechatMcpError ? error.code : 'unknown';
      return { connected: false, code, url: endpoint.href, accounts: [], message: error.message || '检测失败' };
    }
  }

  async function sessions(limit = 200) {
    const result = await call('wechat.chat.list_sessions', { limit: Math.min(Math.max(1, Number(limit) || 200), 500) });
    const list = Array.isArray(result.sessions) ? result.sessions : [];
    return { sessions: list, total: Number(result.total) || list.length };
  }

  async function messages(username, { limit = WECHAT_PAGE_SIZE, offset = 0 } = {}) {
    const result = await call('wechat.chat.get_messages', {
      username, limit: Math.min(Math.max(1, Number(limit) || WECHAT_PAGE_SIZE), WECHAT_PAGE_SIZE),
      offset: Math.max(0, Number(offset) || 0),
    });
    return {
      messages: Array.isArray(result.messages) ? result.messages : [],
      total: Number(result.total) || 0, hasMore: !!result.hasMore,
    };
  }

  return { call, status, sessions, messages, url: endpoint.href };
}