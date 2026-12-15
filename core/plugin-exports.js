import { parseGrant } from './contract.js';
import { checkMessage, fault } from './community-storage.js';
import { sha256 } from './plugin-trust.js';

const forbidden = () => fault('FORBIDDEN', '查询未获授权或来源已变更');
const definition = { kind: 'query', command: 'companies.publicSummary', fields: ['id', 'name'],
  description: '公司摘要，不含邮件正文、联系人与投递记录' };

// 仅适配旧版插件已提供的公开公司目录，绝不向插件提供数据库连接或全量快照。
export function companyProvider(entry) {
  if (!entry?.active || entry.status !== 'enabled' || entry.origin !== 'builtin') return null;
  const read = entry.instance?.providers?.['career.companies'];
  if (typeof read !== 'function') return null;
  return {
    id: 'mail-workflow', publisherId: 'official', version: entry.manifest.version, enabled: true,
    sha256: sha256(JSON.stringify([entry.manifest.version, definition])), epoch: entry.epoch,
    manifest: { exports: { 'company.summary': definition } },
    query(command) {
      if (command !== definition.command) throw forbidden();
      return read().map(({ id, name }) => ({ id: 'mail-workflow/company/' + String(id), name }));
    },
  };
}

function project(value, fields) {
  const row = (item) => {
    if (!item || Array.isArray(item) || typeof item !== 'object') throw fault('BAD_REQUEST', '导出行格式无效');
    const out = {};
    for (const key of fields) {
      if (!Object.hasOwn(item, key)) continue;
      const v = item[key];
      if (v === null || typeof v === 'boolean' || typeof v === 'string' || Number.isFinite(v)) out[key] = v;
    }
    return out;
  };
  const data = Array.isArray(value) ? value.map(row) : row(value);
  checkMessage(data);
  return data;
}

export function createExportGateway({ ledger, lookup, timeout = 10000 }) {
  return async function query(caller, method, params, chain = [caller.id]) {
    const request = method + ':' + params?.providerId + '/' + params?.export;
    const grant = parseGrant(request);
    let timer;
    let outcome = 'FORBIDDEN';
    try {
      if (!grant || !caller.manifest.grants?.includes(request) || chain.at(-1) !== caller.id) throw forbidden();
      const provider = lookup(grant.providerId);
      const fields = ledger.authorize(caller, request, provider, false);
      if (chain.includes(grant.providerId)) throw fault('CALL_CYCLE', '插件之间发生循环调用');
      if (chain.length >= 4) throw fault('CALL_DEPTH', '超过四层调用上限');
      const target = provider.manifest.exports[grant.exportName];
      const input = structuredClone(params.payload ?? {});
      checkMessage(input);
      const data = await Promise.race([
        Promise.resolve().then(() => provider.query(target.command, input, [...chain, provider.id])),
        new Promise((_, reject) => { timer = setTimeout(() => reject(fault('TIMEOUT', '外部查询超时')), timeout); }),
      ]);
      const latest = lookup(provider.id);
      if (!latest || latest.epoch !== provider.epoch || latest.sha256 !== provider.sha256) throw forbidden();
      const current = ledger.authorize(caller, request, latest, false);
      const result = project(data, fields.filter(key => current.includes(key)));
      outcome = 'ALLOWED';
      return result;
    } catch (error) {
      outcome = ['CALL_CYCLE', 'CALL_DEPTH', 'TIMEOUT', 'FORBIDDEN', 'PAYLOAD_TOO_LARGE', 'BAD_REQUEST'].includes(error.code) ? error.code : 'FAILED';
      if (outcome === 'FAILED') throw fault('BAD_REQUEST', '来源插件查询失败');
      throw error;
    } finally {
      clearTimeout(timer);
      ledger.audit(caller.id, grant && caller.manifest.grants?.includes(request) ? request : method, outcome);
    }
  };
}
