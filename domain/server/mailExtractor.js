import { createHash } from 'node:crypto';
import { mailFactsText } from './mailBody.js';
import { extractMailTemporal } from './mailTemporal.js';
import { extractMailRecords } from './mailRecordExtraction.js';
import { explicitMailPosition, isMailPositionValue } from './mailEntities.js';

export const normalizeName = (value) => String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
export const emailAddress = (value) => String(value || '').match(/[^\s<>"',;]+@[^\s<>"',;]+/)?.[0]?.toLowerCase() || '';

// 抽取层身份归一表：把同一主体的法人全称、品牌简称或带通用后缀写法映射到主档。
// extract=false 的组只参与“主档归属解析”，不改写邮件里抽到的公司写法：
// 百度在 records-v3 的两个语料里金标方向相反（holdout-l 要法人全称、holdout-m 要“百度”），
// 因此保留原文展示，仅让它们共享同一个公司身份。
//
// 这张表现在只是兜底默认值：mailServices 启动时会用库内配置覆盖它
// （见 mailIdentityConfig.js），新增主体改库即可，不必改代码。
// 未加载库内配置时——单元测试、validation 下的离线评测脚本——仍按这张表工作。
const DEFAULT_COMPANY_IDENTITIES = [
  { canonical: '百度', variants: ['百度在线网络技术（北京）有限公司'], extract: false },
  { canonical: '吉比特&雷霆游戏', variants: ['吉比特'] },
  { canonical: '博思软件集团', variants: ['福建博思软件股份有限公司', '博思软件集团公司', '博思'], extract: false },
  { canonical: '陕西汉德车桥有限公司', variants: ['汉德车桥'] },
  { canonical: '新华三技术有限公司', variants: ['新华三'] },
  { canonical: '途虎养车', variants: ['上海阑途信息技术有限公司'] },
  { canonical: '微观博易Micro Trading', variants: ['微观博易Micro Trading公司'] },
];
// 已知雇主发件域名兜底：仅在主题/正文都识别不到公司时使用。
// 只登记企业自有域名；mokahr/nowcoder/feishu 等共享招聘平台不在此表，避免把平台当雇主。
// 一个域名只对应一个主体，支付宝/网商银行这类独立主体必须各自登记，不能共用 antgroup.com。
const DEFAULT_EMPLOYER_DOMAINS = [['antgroup.com', '蚂蚁集团']];

let identityGroups = [];
let identityMap = new Map();
let extractMap = new Map();
let groupMembers = new Map();
let employerDomains = new Map();

// 归一化配置：非法条目直接丢弃，绝不让脏配置把抽取结果带偏。
function applyIdentityConfig(groups, domains) {
  const cleanGroups = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    const canonical = String(group?.canonical || '').trim();
    if (!canonical) continue;
    const variants = [...new Set((Array.isArray(group.variants) ? group.variants : [])
      .map((name) => String(name || '').trim()).filter((name) => name && normalizeName(name) !== normalizeName(canonical)))];
    cleanGroups.push({ canonical, variants, extract: group.extract !== false });
  }
  identityGroups = cleanGroups;
  identityMap = new Map(cleanGroups.flatMap(({ canonical, variants }) =>
    [canonical, ...variants].map((name) => [normalizeName(name), canonical])));
  // 仅 extract!==false 的组在抽取阶段改写公司写法。
  extractMap = new Map(cleanGroups.filter(({ extract }) => extract).flatMap(({ canonical, variants }) =>
    [canonical, ...variants].map((name) => [normalizeName(name), canonical])));
  // 同一身份组的全部等价写法，供运行库按组解析公司身份（不依赖建档顺序）。
  groupMembers = new Map(cleanGroups.flatMap(({ canonical, variants }) => {
    const members = [canonical, ...variants].map(normalizeName);
    return members.map((name) => [name, members]);
  }));
  employerDomains = new Map((Array.isArray(domains) ? domains : [])
    .map(([domain, company]) => [String(domain || '').trim().toLowerCase(), String(company || '').trim()])
    .filter(([domain, company]) => domain && company));
}

applyIdentityConfig(DEFAULT_COMPANY_IDENTITIES, DEFAULT_EMPLOYER_DOMAINS);

// 用库内配置覆盖身份组与雇主域名；传空参数即恢复代码默认值。
export function setCompanyIdentityConfig({ groups, domains } = {}) {
  applyIdentityConfig(groups ?? DEFAULT_COMPANY_IDENTITIES, domains ?? DEFAULT_EMPLOYER_DOMAINS);
  return companyIdentityGroups();
}
export const resetCompanyIdentityConfig = () => setCompanyIdentityConfig();
export const defaultCompanyIdentityGroups = () => DEFAULT_COMPANY_IDENTITIES.map(({ canonical, variants, extract }) => ({ canonical, variants: [...variants], extract: extract !== false }));
export const defaultEmployerDomains = () => DEFAULT_EMPLOYER_DOMAINS.map(([domain, company]) => [domain, company]);
// 返回公司归属的主档名；未登记时返回 null，交由原逻辑处理。
export const canonicalCompanyIdentity = (name) => (name ? identityMap.get(normalizeName(name)) || null : null);
// 返回与 name 同组的全部归一化写法；未登记时返回 [name]。
export const companyIdentityMembers = (name) => groupMembers.get(normalizeName(name)) || [normalizeName(name)];
// 返回当前生效的身份组清单，供启动/回归校验“身份组 ↔ 库内公司/别名”是否指向同一主档。
export const companyIdentityGroups = () => identityGroups.map(({ canonical, variants }) => ({ canonical, variants: [...variants] }));
// 返回当前生效的雇主域名映射。
export const employerDomainEntries = () => [...employerDomains.entries()];

const senderDomain = (value) => emailAddress(value).split('@')[1] || '';

const companyText = (value) => {
  const name = String(value || '').trim().replace(/^[-—–·|｜]+\s*/, '').replace(/^[【\[]|[】\]]$/g, '').replace(/\s*[（(]\s*以下简称[^）)]*[）)]\s*$/, '').replace(/的$/, '')
    .replace(/[（(]\s*(?:https?:\/\/|www\.)[^）)]+[）)]/gi, '').replace(/((?:股份有限公司|有限责任公司|有限公司))公司$/, '$1');
  if (/^(?:我单位|本单位|我司|我公司|本公司|贵公司|贵司)(?:的|$)/.test(name)) return '';
  if (/(?:公司|集团)$/.test(name)) return name;
  const cleaned = name.replace(/\s*(?:20\d{2}|2[5-9])\s*(?:届|年(?:度)?|(?=秋季?|春季?|全国|校园招聘|校园招募|校招)).*$/, '')
    .replace(/\s*20\d{2}(?:届)?实习生招聘.*$/, '')
    .replace(/\s*(?:校园招聘|校园招募|校招|招聘团队|招聘组).*$/, '').replace(/的职位$/, '').replace(/(?:预约反馈|安排通知)$/, '').replace(/(?:[·|｜]\s*)?(?:AI)?(?:面试|笔试|测评)(?:时间)?(?:通知|提醒|预约)$/, '').replace(/招聘$/, '').replace(/[-—·|｜:：]+$/, '').replace(/的$/, '').trim();
  return /^(?:我单位|本单位|我司|我公司|本公司|贵公司|贵司)$/.test(cleaned) ? '' : cleaned;
};
const positionText = (value) => String(value || '').split(/(?:面试|笔试|考试|测评)(?:时间|形式|地址|日期|方式|链接)\s*[:：]|预计面试时长\s*[:：]/)[0]
  .trim().replace(/^[（(](?:20\d{2}届|校招)[）)]\s*/, '').replace(/\s*(?:职位|岗位)(?:的)?$/, '').trim();
const hash = (value) => createHash('sha256').update(value).digest('hex');

export function extractMail(message, { single = false } = {}) {
  const subject = String(message.subject || '');
  const body = mailFactsText(message.text);
  const text = subject + '\n' + body;
  const assessmentReply = /^(?:回复|re\s*:)/i.test(subject) && /测评(?:已经)?重新发送|测评已重新发送/.test(body.slice(0, 300));
  const assessmentPassed = /通过(?:通用能力)?(?:考试|测评)通知/.test(subject) && /通过了[^。\n]{0,80}(?:考试|测评)/.test(body.slice(0, 500)) && /招聘|应聘|校招/.test(subject + body.slice(0, 500));
  const qualificationPassed = /通过资格审查通知/.test(subject) && /通过了[^。\n]{0,100}应聘资格审查/.test(body.slice(0, 500));
  const privacyConsent = /感谢[你您]关注并投递/.test(body.slice(0, 500)) && /需要您的授权/.test(body.slice(0, 700)) && /个人数据|数据跨境|全球人才数据库/.test(body.slice(0, 700));
  const englishReceipt = /we have received your application\s+(?:to|for)\s+/i.test(body.slice(0, 500)) && /recruitment team|hiring team/i.test(body);
  const submissionFailed = /投递失败/.test(subject) && /本次投递失败/.test(body.slice(0, 500));
  const questionTask = /观点题作答通知/.test(subject) && /邀请[你您]完成观点题作答/.test(body);
  const namedAssessments = /线上测试通知/.test(subject) && /简历通过筛选/.test(body.slice(0, 500)) && /测试[一1]\s*[:：]/.test(body);
  const signatureEmployer = body.match(/(?:^|\n)[-_—]{3,}[^\n]*\n\s*([^\n:：，,。]{2,80}?(?:研究院|总院|中心|公司|集团))\s*\n\s*(?:Mail|E-?mail|Tel|电话|邮箱)\s*[:：]/i)?.[1];
  const resumeReply = /^(?:回复\s*[:：]|re\s*:)/i.test(subject) && /简历/.test(subject)
    && /^(?:\s|[你您好，,。！!])*简历(?:已|已经)收到/.test(body.slice(0, 150)) && !!signatureEmployer;
  const positionUpdate = /岗位(?:名称|命名).{0,12}(?:优化|调整)|岗位.{0,8}(?:优化|调整).{0,8}说明/.test(subject)
    && /(?:当前|现有)的?环节|流程照常推进/.test(body.slice(0, 700)) && /不受.{0,8}影响|按原计划/.test(body.slice(0, 700));
  const field = (labels) => body.match(new RegExp('(?:^|[\\n；;])\\s*(?:(?:[·*•-]|\\d{1,2}[.．、])\\s*)?(?:' + labels + ')\\s*[:：]\\s*([^\\n；;]+)', 'i'))?.[1]?.trim() || null;
  const materialRequest = privacyConsent || /(?:应聘|招聘|笔试|岗位)/.test(text) && (/资格审核/.test(text) && /提交材料|材料提交/.test(body.slice(0, 800))
    || /填写.{0,10}应聘登记表/.test(body.slice(0, 600)) && /后续流程|招聘流程/.test(body.slice(0, 600))
    || /通过[^。\n]{0,100}简历初筛/.test(body.slice(0, 600)) && /职位申请表|成绩单/.test(body) && /上传|提交/.test(body) && /必须|均需|请务必/.test(body)
    || /感谢[你您]投递了/.test(body.slice(0, 500)) && /填写.{0,10}(?:个人)?网申信息|网申表单填写/.test(body.slice(0, 700)) && /务必完成|以免影响简历筛选/.test(body.slice(0, 700)));
  const auxiliary = /满意度|应聘体验|信息更新|补充.*资料|survey/i.test(subject)
    || /申请加入(?:志愿|公益)项目.*录用/.test(subject)
    || /技能大赛|(?:编程|程序设计|算法设计)(?:与编程)?(?:竞赛|挑战赛)|计算机基础能力挑战赛/.test(body.slice(0, 700)) && !/招聘|应聘|校招|职位|岗位/.test(subject + body.slice(0, 700))
    || /竞赛|挑战赛|比赛/.test(subject) && /报名参赛|竞赛章程|主办单位/.test(body.slice(0, 700)) && !/招聘|应聘|校招|职位|岗位/.test(subject + body.slice(0, 700))
    || /反诈指南|欺诈邮件提醒/.test(subject)
    || /人格类型是|人格测试结果/.test(subject) && /人格测试结果|16Personalities/.test(body)
    || /安全提醒|警惕|指南/.test(subject) && /反诈|招聘欺诈|诈骗/.test(subject)
    || /空宣|宣讲会|宣讲直播/.test(subject) && !/面试|笔试|测评|考试/.test(subject) && !/感谢[你您]投递[^。\n]{2,150}职位/.test(body.slice(0, 500))
    || /邀请沟通/.test(subject) && /专业猎头/.test(body.slice(0, 500)) && /我目前在跟进|企业情况[^。\n]{0,80}企业微信/.test(body.slice(0, 700)) && !/公司(?:名称)?\s*[:：]|面试时间\s*[:：]/.test(body.slice(0, 700))
    || /更新.*简历/.test(subject) && !/测评/.test(subject) && !materialRequest
    || /(?:校招|招聘)启动/.test(subject) && !/已(?:通过|进入)|现邀请[你您]参加/.test(body.slice(0, 500))
    || /反馈问卷|新职位邀请|求职意向确认|为你推荐|志愿还有空位/.test(subject)
    || /(?:邀请|诚邀|邀你).{0,6}投递|专场直播|尽快完成网申/.test(subject)
    || /内部推荐邀请|internal referral invitation/i.test(subject) && /确认接受推荐|confirm your acceptance/i.test(body) && /提交简历完成投递|submit your resume to complete the application/i.test(body)
    || /你在QQ邮箱日历中.{0,25}设置了提醒/.test(body)
    || /^(?:回复|re\s*:|转发|fw[d]?\s*:)/i.test(subject) && !assessmentReply && !resumeReply && !/重新安排|面试邀请|面试变更/.test(subject);
  const rejected = /(?:很遗憾|遗憾的是|很抱歉|抱歉通知|遗憾[的地]通知|经过(?:综合|慎重)?(?:考虑|评估))[\s\S]{0,180}(?:不(?:太)?匹配|不会邀请|未(?:能)?通过|没有通过|未能与[你您]同行|未能进入后续|暂未达成.{0,8}契合|不予|流程已结束|无法继续推进|无法进入(?:后续招聘流程|流程下一阶段)|无法为[你您]安排后续|无法充分发挥[你您]的优势)/.test(body.slice(0, 700))
    || /(?:^|\n)\s*结果\s*[:：]\s*[^\n]{0,25}(?:未通过|不通过|不予录用)/.test(body.slice(0, 700))
    || /(?:很遗憾|遗憾[的地]通知|综合.{0,12}考虑)[\s\S]{0,100}(?:终止[^。\n]{0,100}招聘流程|暂不做下一步安排)/.test(body.slice(0, 700))
    || /(?:很抱歉|抱歉|很遗憾)[^。\n]{0,50}无法为[你您]安排后续环节/.test(body.slice(0, 700))
    || /应聘反馈/.test(subject) && /这次校招[^。\n]{0,60}没办法和[你您]成为/.test(body.slice(0, 700))
    || /(?:遗憾[的地]通知|很遗憾|经过我们(?:的)?慎重评估)[\s\S]{0,180}(?:没有进入[^。\n]{0,25}下一环节|暂时无法录用|暂时不符合[^。\n]{1,120}的要求|未能给[你您]理想的结果|无法邀请[你您](?:继续参与[^。\n]{0,60}后续流程|进入后续环节)|不做下一步安排|不再继续推进后续应聘流程)/.test(body.slice(0, 700))
    || /岗位.{0,30}(?:名额|招聘).{0,15}(?:满员|招满)/.test(body.slice(0, 700)) && /很遗憾[^。\n]{0,60}(?:无法|不能)启动面试流程/.test(body.slice(0, 700));
  const receipt = !rejected && !submissionFailed && (englishReceipt || resumeReply || /投递成功|已成功投递|投递完成通知|申请成功|已收到.{0,4}申请|简历投递确认|简历已收到|已收到[您你]的简历/.test(subject)
    || /简历已成功提交/.test(subject) && /简历已成功提交/.test(body.slice(0, 500))
    || /简历接收成功/.test(subject) || /简历已顺利抵达招聘系统|已成功完成简历提交|已成功收到[你您]的岗位申请/.test(body.slice(0, 500))
    || !/面试|笔试|测评|考试/.test(subject) && /我们(?:已|已经)收到[你您]的简历|收到[你您]投递[^。\n]{1,150}的简历/.test(body.slice(0, 500))
    || /感谢[你您]投递[^。\n]{2,150}职位/.test(body.slice(0, 500)) && /(?:空中)?宣讲会/.test(subject + body.slice(0, 500))
    || /^感谢[您你]投递[^\n]{2,70}(?:校园招聘|校招)职位$/.test(subject)
    || /[你您]已成功投递[^。\n]{1,150}岗位|简历已投递成功/.test(body.slice(0, 500))
    || /您的简历通过【[^】]+】投递至【[^】]+】职位/.test(body.slice(0, 500))
    || /感谢[你您]应聘[^。\n]{1,150}职位[，,][^。\n]{0,30}处理[你您]的简历/.test(body.slice(0, 500))
    || /感谢.{0,3}投递/.test(subject) && /(?:投递我们已收到|已经收到.{0,8}简历|已收到.{0,8}简历)/.test(body.slice(0, 300))
    || /我们(?:已|已经)收到[\s\S]{0,120}(?:投递的简历|应聘[^。\n]{1,80}的简历|岗位的申请|[你您]对[^。\n]{1,100}的申请)|简历已成功投递|已通过[^。\n]{0,20}推荐收到[^。\n]{0,100}申请/.test(body.slice(0, 500)));
  const referral = /内推成功确认/.test(subject), report = /面试报告/.test(subject);
  const attachmentNotice = /(?:面试|招聘|笔试|测评).{0,20}附件/.test(subject) && message.attachments?.length;
  const offerNotice = /offer|录用通知|聘用通知/i.test(subject) && /录用|聘用|入职|岗位|薪酬|应聘|欢迎.{0,30}(?:加入|成为)|job offer|employment/i.test(body);
  const relevant = !auxiliary && (rejected || receipt || referral || report || offerNotice || assessmentPassed || qualificationPassed || materialRequest || submissionFailed || questionTask || namedAssessments || positionUpdate
    || /考试(?:邀请|通知|提醒)/.test(subject) && /招聘|应聘|校招/.test(text)
    || /考试/.test(subject) && /邀请[你您]参加[^。\n]{1,150}职位的考试/.test(body.slice(0, 600))
    || /考试/.test(subject) && /招聘|应聘|校招/.test(text) && /考试时间(?:为|[:：])/.test(body.slice(0, 800))
    || /面试|初面|初试|复试|笔试|测评|录用|投递成功|申请成功/i.test(text));
  const bodyStage = body.slice(0, 1200).match(/(?:进入(?:我们(?:的)?)?(?:待|技术|专业)?|邀请[你您]?.{0,10}参加|安排.{0,8})(?:在线|线上)?(笔试|测评|面试)/)?.[1]
    || body.slice(0, 700).match(/有一场(?:在线|线上)?(笔试|测评|面试)/)?.[1];
  const eventType = rejected || qualificationPassed || submissionFailed ? 'application_result' : assessmentPassed ? 'assessment_result' : receipt || positionUpdate ? 'application' : materialRequest ? 'supporting_material' : assessmentReply || questionTask || namedAssessments ? 'assessment' : referral ? 'referral' : report ? 'interview_report' : attachmentNotice ? 'supporting_material' : offerNotice ? 'offer'
    : /本次测评形式为现场面试|形式\s*[:：]\s*AI测评面试/.test(body.slice(0, 700)) ? 'interview'
    : /笔试/.test(subject) ? 'written_test' : /测评/.test(subject) ? 'assessment' : /考试/.test(subject) ? 'written_test' : /面试|初面|初试|复试/.test(subject) ? 'interview'
    : bodyStage === '笔试' ? 'written_test' : bodyStage === '测评' || /进入[^。\n，,]{0,80}(?:人员|心理|人才)?测评环节/.test(body.slice(0, 700)) ? 'assessment' : 'interview';
  const bracket = subject.match(/^[【\[]([^】\]]+)[】\]]/)?.[1];
  const bracketCompany = bracket && !/^(?:重要|紧急|通知|面试|笔试|测评|完成|校招|招聘|提醒|必考|Mandatory|新职位|空宣邀请|20\d{2})|^(?:初试|初面|复试|终面)?预通知|^(?:在线|线上|视频|AI|HR)(?:面试|笔试|测评)(?:邀请|通知)|邀请函|流程通知/.test(bracket) ? companyText(bracket) : null;
  const companySubject = (bracket && !bracketCompany ? subject.replace(/^[【\[][^】\]]+[】\]]\s*/, '') : subject).replace(/^(?:感谢[您你]的参与|感谢参与)[-—:：\s]+/, '').replace(/^亲爱的[^，,\n]{1,30}同学[，,]\s*/, '');
  const arranged = body.match(/关于\s*(.+?(?:公司|集团|银行|分行|大学|研究院))安排的\s*(.+?)的面试/);
  const bodyIssuer = text.match(/感谢[你您]?对\s*(?:本次)?([^。\n，,！!]{2,80}?)的(?:关注|支持)/)?.[1];
  const rawPositionField = field('(?:录用部门及|应聘|投递|面试)?岗位(?:名称)?|(?:面试|应聘|投递|录用)?职位(?:名称)?');
  const positionField = isMailPositionValue(rawPositionField) ? rawPositionField : null;
  const explicitPosition = positionField
    || body.match(/邀请[你您]?(?:就|参加)\s*(.+?)职位(?:进行|的|安排)/)?.[1];
  let company = field('公司(?:名称)?|企业(?:名称)?') || (eventType === 'offer' ? body.match(/欢迎[您你]成为(.+?)的一员/)?.[1] : null)
    || subject.match(/^请参加\s*(.+?)的在线测评/)?.[1]
    || subject.match(/^请尽快完成\s*(.+?)发起的(?:AI面试|在线测评)/)?.[1]
    || subject.match(/^您已应聘\s*(.+?)[，,]/)?.[1]
    || (explicitPosition && subject.startsWith(explicitPosition) ? bodyIssuer : null)
    || subject.match(/^(?:在线|线上)?(?:笔试|面试|测评)(?:邀请|通知)[-—:：]\s*(.+?)(?:20\d{2}|校园招聘)/)?.[1]
    || (bracket && /预约/.test(bracket) ? bodyIssuer : null)
    || bracketCompany || arranged?.[1] || subject.match(/^来自(.+?)的(?:(?:AI|在线|线上|视频)?面试|更新简历邀请|选择|预约|笔试|考试|测评|信息|应聘|招聘|反馈|结果)/i)?.[1]
    || companySubject.match(/^(.+?(?:公司|集团|银行|分行))关于/)?.[1]
    || companySubject.match(/^(.+?(?:公司|集团|银行|分行))邀请(?:完善|补充|更新)/)?.[1]
    || companySubject.match(/^(.+?)(?:诚邀|邀请|邀)[你您]/)?.[1]
    || companySubject.match(/^(.+?)(?:(?:AI|专业|技术|视频|线上|在线)?(?:测评|笔试|面试)(?:预约)?(?:邀请|通知|提醒)|预约面试成功提醒|录用通知)/)?.[1]
    || body.match(/感谢关注\s*([^！!\n]+)[！!]/)?.[1]
    || body.match(/(?:关于|进入了)\s*([^「\n]+?)「/)?.[1]
    || companySubject.match(/^(.+?)(?:20\d{2}|2[5-9])(?:届)?(?:秋季?|春季?)?(?:校招|校园招聘|校园秋招|校园春招|招聘|秋招|春招)/)?.[1]
    || companySubject.match(/^(.+?)(?:校园招聘|校园招募)/)?.[1]
    || companySubject.match(/^(.+?)20\d{2}(?:届)?实习生招聘/)?.[1]
    || companySubject.match(/^(.+?)20\d{2}(?:年度|年)?(?:秋季?|春季?)?(?:高校)?毕业生招聘/)?.[1]
    || companySubject.match(/^(.+?)校招(?:面试|邀约)/)?.[1]
    || companySubject.match(/^(.+?)校招专业笔试/)?.[1]
    || companySubject.match(/^(.+?)(?:应聘进展反馈|应聘进展|应聘反馈)$/)?.[1]
    || companySubject.match(/^(.+?)感谢[你您]的应聘/)?.[1]
    || companySubject.match(/^(.+?)(?:的应聘反馈通知|笔试\/测评反馈通知)/)?.[1]
    || companySubject.match(/^(.+?)[-—](?:应聘|面试)结果通知/)?.[1]
    || subject.match(/^感谢(?:你)?投递\s*([^！!\n]+)/)?.[1]
    || subject.match(/^感谢[您你]应聘\s*([^！!\n]+)/)?.[1]
    || subject.replace(/^(?:【[^】]+】|\[[^\]]+\])\s*/, '').match(/^(.+?)邀请[你您]/)?.[1]
    || body.match(/感谢(?:您|你)?投递\s*([^，,。\n]+)/)?.[1]
    || field('公司(?:名称)?|企业(?:名称)?');
  if (!company) {
    const bracket = subject.match(/[【\[]([^】\]]+)[】\]]/)?.[1];
    if (bracket && !/通知|面试|笔试|测评|完成|校招|招聘|提醒/.test(bracket)) company = bracket;
  }
  company = companyText(company) || null;
  if (resumeReply) company = companyText(signatureEmployer);
  if (/^(?:AI|HR|IT|专业|在线|线上|视频|远程|笔试|面试|测评|人才|公司|本公司|我司|我单位|本单位|集团)$/i.test(company || '')) company = null;
  if (!company) company = companyText(body.match(/[你您]投递的\s*(.+?)(?:在线)?AI面试/i)?.[1] || bodyIssuer) || null;
  if (!company) company = companyText(body.match(/(?:^|\n)\s*([^\n，,。]{2,80}?)邀请[你您]参加在线测评/)?.[1]
    || body.match(/感谢[你您]应聘\s*([^，,。\n]{2,80})/)?.[1]
    || body.match(/感谢[你您]申请\s*(.+?)校招岗位/)?.[1]) || null;
  const quotedEmployer = body.slice(0, 650).match(/感谢[你您]关注[“「"]\s*([^”」"\n]{2,60}?)(?:20\d{2}(?:届)?校园招聘|[”」"])/)?.[1];
  if (quotedEmployer) company = companyText(quotedEmployer);
  const headingIssuer = subject.replace(/^[【\[][^】\]]+[】\]]\s*/, '').match(/^(.+?)(?:诚邀|邀请|邀)[你您]/)?.[1];
  if (bodyIssuer && (!company || /[【】]/.test(company) || bracket && /(?:招聘|校招)$/.test(bracket) && headingIssuer
    && normalizeName(bodyIssuer).replace(/(?:股份有限公司|有限责任公司|有限公司)$/, '') === normalizeName(headingIssuer))) company = companyText(bodyIssuer);
  const directEmployer = body.slice(0, 700).match(/感谢[你您]对\s*([^\n，,。！!]{2,60}?)的信任和选择/)?.[1]
    || body.slice(0, 500).match(/感谢[你您]投递了\s*([^\n，,。！!]{2,60}?(?:有限公司|公司|集团))的/)?.[1]
    || body.slice(0, 500).match(/非常感谢[你您]关注\s*([^\n，,。！!]{2,60}?)并投递/)?.[1]
    || body.slice(0, 500).match(/感谢[你您]选择\s*([^\n，,。！!]{2,60})[！!]/)?.[1]
    || body.slice(0, 500).match(/感谢[你您]认可\s*([^\n，,。！!]{2,100})[，,]/)?.[1];
  if (directEmployer) company = companyText(directEmployer);
  const receiptEmployer = receipt && subject.match(/感谢[你您]?投递\s*([^\n，,。！!]{2,60}?)的[^\n]{1,150}(?:职位|岗位)/)?.[1];
  if (receiptEmployer && !directEmployer) company = companyText(receiptEmployer);
  const receiptBodyEmployer = receipt && body.slice(0, 500).match(/感谢[你您]投递\s*([^\n，,。！!]{2,60}?)的[^\n]{1,150}职位/)?.[1];
  if (receiptBodyEmployer && companyText(receiptBodyEmployer)) company = companyText(receiptBodyEmployer);
  if (receipt && !company) company = companyText(body.match(/期待在\s*([^\n，,。！!]{2,60}?)与[你您]相遇/)?.[1]) || null;
  if (receipt && /^感谢[您你]投递[^\n]{2,70}(?:校园招聘|校招)职位$/.test(subject)) company = companyText(subject.match(/^感谢[您你]投递\s*(.+?)(?:校园招聘|校招)职位$/)?.[1]) || company;
  if (englishReceipt) company = body.match(/(?:Recruitment|Hiring) Team at\s+([^\n]+)/i)?.[1]?.trim() || company;
  if (privacyConsent) company = companyText(body.match(/感谢[你您]关注并投递\s*([^\n，,。]{2,70}?)招聘的职位/)?.[1]) || company;
  if (submissionFailed) company = companyText(body.match(/公众号【([^】]+?)招聘】/)?.[1]) || company;
  if (questionTask) company = companyText(body.match(/登录\s*([^。\n]{2,60}?)校招官网/)?.[1]) || company;
  if (namedAssessments) company = companyText(subject.match(/^(.+?)(?:20\d{2}|2[5-9])(?:届)?(?:秋|春)[-—]/)?.[1]) || company;
  const materialEmployer = materialRequest && body.slice(0, 500).match(/感谢[你您]参加\s*([^\n，,。！!]{2,60}?)20\d{2}(?:届)?校园招聘/)?.[1];
  if (materialEmployer) company = companyText(materialEmployer);
  if (receipt && /处理[你您]的简历/.test(body.slice(0, 500))) company = companyText(body.slice(0, 500).match(/期待[你您]加入\s*([^！!。\n]{2,80})/)?.[1]) || company;
  if (bodyIssuer && /(?:股份有限公司|有限责任公司|有限公司)$/.test(bodyIssuer.trim()) && explicitPosition
    && /^.{1,40}的(?:面试|笔试|测评)邀请$/.test(subject)) company = companyText(bodyIssuer);
  const referencedEmployer = body.slice(0, 700).match(/有一场(?:关于)?\s*([^\n，,。]{2,100}?(?:股份有限公司|有限责任公司|有限公司))\s*(?:的面试|[^\n，,。]{1,100}职位的面试)/)?.[1];
  if (referencedEmployer) company = companyText(referencedEmployer);
  if (!company) {
    const screened = body.slice(0, 500).match(/通过\s*([^\n，,。]{2,80}?)招聘简历筛选/)?.[1];
    if (screened && !/工程师|经理|专员|开发岗|研发岗|技术岗/.test(screened)) company = companyText(screened);
  }
  if (!company && /^(?:HR|技术|业务|专业|在线|线上)?(?:面试|测评|笔试)(?:通知|提醒)$/.test(subject)) {
    const signature = body.trim().split('\n').map((s) => s.trim()).filter(Boolean).at(-1);
    if (signature?.length <= 40 && /(?:网络|科技|信息|集团|公司)$/.test(signature) && !/[：:，,。<>/]/.test(signature)) company = signature;
  }
  if (!company && receipt) {
    const signatures = [...body.matchAll(/(?:^|\n)\s*([^\n:：，,。]{2,80}?(?:集团|公司|科技|网络|游戏|信息|实业|味业))(?:[（(]对内[）)])?\s*(?=\n|$)/g)];
    if (signatures.length === 1) company = companyText(signatures[0][1]);
  }
  if (!company && (rejected || assessmentPassed || qualificationPassed)) {
    const issuers = body.split('\n').map((line) => line.trim()).filter((line) => /^[\p{Script=Han}A-Za-z0-9（）()·& .-]{2,100}(?:公司|集团|分行)$/u.test(line)
      && !/感谢|欢迎|邀请|参加|属于|旗下|主营|加入|此邮件/.test(line));
    if (new Set(issuers).size === 1) company = issuers[0];
  }
  const legalHeading = companySubject.match(/^([^\n，,。]{2,100}?(?:股份有限公司|有限责任公司|有限公司))\s+(?:胜任力|人才|在线|测评)/)?.[1];
  if (legalHeading) company = legalHeading;
  if (company && /人才测评/.test(subject)) company = company.replace(/人才$/, '');
  if (/^(?:牛客网?|Moka|智联招聘|前程无忧|猎聘)$/i.test(company || '')) {
    company = companyText(body.match(/你投递的\s*(.+?)(?:在线)?AI面试/i)?.[1]
      || body.match(/(?:很荣幸|荣幸|诚邀).{0,8}邀请[你您]参加\s*(.+?)(?:20\d{2}|(?:在线)?AI面试)/i)?.[1]) || null;
  }
  const bodyEmployer = body.slice(0, 500).match(/欢迎[你您]参加\s*([^\n，,。！!]{2,60}?)(?:校招|校园招聘)(?:测评|笔试|面试)/)?.[1];
  if (bodyEmployer && body.includes(bodyEmployer + '人力资源部')) company = companyText(bodyEmployer);
  const bilingual = [...body.matchAll(/([^\n，,。:：（）()]{2,60})[（(]\s*([A-Za-z][A-Za-z0-9& .-]{1,60})\s*[）)]\s*于\s*\d{4}年(?:成立|创立)/g)]
    .find((m) => [m[1], m[2], m[1] + '(' + m[2] + ')'].some((v) => normalizeName(v) === normalizeName(company)));
  const joinedBrand = body.match(/(?:就|投递)\s*([\p{Script=Han}]{2,30})\s*([A-Za-z][A-Za-z .&-]{1,50})\s*的[^。\n]{1,100}职位(?:安排一次面试|[，,。])/u);
  const joinedDeclaration = joinedBrand && [joinedBrand[1], joinedBrand[1] + joinedBrand[2].trim()].some((name) => normalizeName(company) === normalizeName(name)) ? [joinedBrand[0], joinedBrand[1], joinedBrand[1] + joinedBrand[2].trim()] : null;
  const companyDeclaration = body.match(/(?:^|\n)\s*(?:公司(?:名称)?\s*[:：]\s*)?([^\n:：,，。;；（）()]{2,100}?(?:有限责任公司|股份有限公司|有限公司|集团|公司))\s*[（(]\s*以下简称\s*[“「"']?([^\n”」"'（）()]{1,60})[”」"']?\s*[）)]/) || bilingual || joinedDeclaration;
  const declaredCompany = companyDeclaration?.[1]?.trim(), declaredAlias = companyDeclaration?.[2]?.trim();
  const explicitAliases = company && declaredCompany && declaredAlias && [declaredCompany, declaredAlias, ...(bilingual ? [declaredCompany + '(' + declaredAlias + ')'] : [])].some((v) => normalizeName(v) === normalizeName(company))
    ? [declaredAlias, ...(bilingual ? [declaredCompany + '(' + declaredAlias + ')'] : [])] : [];
  if (explicitAliases.length) company = declaredCompany;
  let position = positionField || explicitMailPosition(body, company, explicitAliases) || explicitPosition
    || arranged?.[2]
    || body.match(/就\s*(.+?)职位安排一次面试/)?.[1]
    || body.match(/邀请[你您]?(?:就|参加)\s*(.+?)职位(?:进行|的|安排)/)?.[1]
    || body.match(/关于[^「\n]+「([^」]+)」职位/)?.[1]
    || body.match(/通过【([^】]+)】简历筛选/)?.[1]
    || body.match(/(?:校园招聘|社会招聘)\s*[-—]\s*(.+?)岗位/)?.[1]
    || body.match(/你在\s*(.+?)上的投递/)?.[1]
    || body.match(/投递(?:了)?[^。\n]*?(?:20\d{2}届[）)])\s*(.+?)的岗位/)?.[1]
    || body.match(/公司[（(]20\d{2}届[）)]\s*(.+?)\s*的HR面试/)?.[1];
  if (!position && submissionFailed) position = body.match(/收到[了]?[您你]在\s*([^，,。\n]{1,100}?)的申请/)?.[1];
  if (!position) position = body.match(/(?:校园招聘|校招)\s*([^，,。\n]{2,100}?)岗位(?:简历)?(?:初筛|筛选)/)?.[1]
    || body.match(/(?:面试|应聘|录用)?岗位(?:为|是)\s*([^，,。；;\n]+)/)?.[1]
    || body.match(/参加[^。\n]{0,60}?【[^】]*(?:校招|秋招|春招)[^】]*】\s*(.+?)的(?:在线)?(?:笔试|面试|测评)/)?.[1]
    || body.match(/参加[^。\n]{0,60}?(?:校园招聘|校招)\s*(.+?)\s*的第?[一二三四五六七八九十1-9].{0,8}(?:轮|面试)/)?.[1];
  if (!position && company && body.includes('投递' + company + '-')) position = body.split('投递' + company + '-')[1]?.match(/^(.+?)职位/)?.[1];
  if (!position) position = body.match(/感谢[你您]?投递[^。\n]{0,100}?(20\d{2}(?:届)?(?:校招|校园招聘)[-—\s]+[^！!。\n]+)/)?.[1];
  if (!position) position = body.match(/投递\s*(【(?:20\d{2}|秋招|春招|校招)[^】]*】[^。\n，,]{1,80}?)职位/)?.[1];
  if (!position && company && body.includes('通过' + company)) position = body.split('通过' + company)[1]?.match(/^(.{1,100}?)岗位的(?:AI面试|笔试|简历筛选)/)?.[1];
  if (!position && company && body.includes('投递' + company + '的')) position = body.split('投递' + company + '的')[1]?.match(/^(.{1,100}?)[，,。\n]/)?.[1];
  if (!position && company && body.includes('对' + company + '【')) position = body.split('对' + company)[1]?.match(/^(【[^】]+】.{1,100}?)的关注与投递/)?.[1];
  if (!position) {
    const entered = body.match(/进入\s*([^，,。\n]{1,100}?)笔试环节/)?.[1];
    if (entered && /工程师|管培生|技术支持|开发岗|研发岗|信息化类|经理/.test(entered)) position = entered;
  }
  if (!position && rejected) position = body.match(/(?:所)?应聘岗位\s*[:：]\s*(.+?)(?:\s+的后续流程|[，。\n])/)?.[1]
    || body.match(/投递[^。\n]{0,50}?的\s*(.+?)\s*[,，]\s*经过/)?.[1];
  if (!position && company) {
    const at = body.indexOf(company);
    if (at >= 0 && /(?:投递(?:了)?|应聘)\s*$/.test(body.slice(Math.max(0, at - 20), at))) {
      const tail = body.slice(at + company.length);
      position = tail.match(/^\s*([^，,。\n]{1,100}?)职位/)?.[1] || tail.match(/^\s*的\s*([^，,。\n]{1,100})(?:[，,。\n]|$)/)?.[1]
        || tail.match(/^\s*([^，,。\n]{1,80}?(?:工程师|经理|专员|管培生))[，,]/)?.[1];
    }
  }
  if (!position) position = body.match(/投递我司\s*([^，,。\n]{1,80}?)并参与/)?.[1]
    || body.match(/(?:诚邀|现诚邀)[你您]参加\s*([^。\n]{2,100}?(?:工程师|开发岗|研发岗)[^。\n]{0,30}?)笔试/)?.[1]
    || body.match(/应聘单位与职位是\s*([^，,。；;\n]{1,100}?)\s*[；;]/)?.[1]
    || body.match(/进入\s*([^，,。；;\n]{1,100}?)[、，,]?岗位的测评环节/)?.[1]
    || body.match(/现通知[你您]参加\s*([^。\n]{1,100}?)的面试/)?.[1]
    || body.match(/诚邀[你您]参加【([^】]+)】岗位面试/)?.[1]
    || body.match(/参与我们\s*([^，,。\n]{1,100}?)岗位的应聘/)?.[1]
    || body.match(/并投递\s*([^，,。\n]{1,80}?(?:工程师|管培生|专员|开发岗|研发岗|经理|助理|技术岗)[^，,。\n]{0,30})[，,]/)?.[1]
    || body.match(/投递我司\s*([^，,。\n]{1,100}?)的简历/)?.[1]
    || body.match(/符合我司\s*([^，,。\n]{1,100}?)岗位要求/)?.[1]
    || body.match(/邀请[你您]参加\s*(【[^】]*(?:校招|秋招|春招)[^】]*】[^，,。\n]{1,100}?)的\s*A[Iil]\s*(?:测评|面试)/)?.[1]
    || body.match(/邀请[你您]参加\s*([^，,。\n]{1,100}?)岗位(?:在线|线上)?(?:笔试|面试|测评)/)?.[1]
    || body.match(/通过\s*([^，,。\n]{1,80}?(?:工程师|经理|专员|管培生|开发岗|研发岗|技术岗)[^，,。\n]{0,20})招聘简历筛选/)?.[1]
    || body.match(/感谢[你您]关注[^，,。\n]{2,60}的\s*([^，,。\n]{1,100}?)(?:校招)?岗位/)?.[1]
    || body.match(/投递\s*(【[^】]*(?:校招|秋招|春招)[^】]*】[^，,。\n]{1,100}?)(?:职位|岗位)/)?.[1]
    || (receipt ? subject.match(/关于\s*(.+?)简历投递确认通知/)?.[1]
      || body.match(/收到[你您]对\s*([^，,。\n]{1,100}?)的申请/)?.[1]
      || body.match(/[你您]应聘\s*([^，,。\n]{1,100}?)岗位的简历/)?.[1]
      || body.match(/收到[你您]于[^，,。\n]{1,30}?应聘\s*([^，,。\n]{1,100}?)的简历/)?.[1] : null);
  if (!position && company && body.includes('参加' + company)) {
    const role = body.split('参加' + company)[1]?.match(/^(【[^】]+】[^，,。\n]{1,100}?)(?:20\d{2}(?:届)?校园招聘)(?:线上|在线)?笔试/)?.[1];
    if (role && /工程师|经理|管培生|开发岗|研发岗/.test(role)) position = role;
  }
  position = positionText(position) || null;
  if (position && companyDeclaration && position.startsWith(companyDeclaration[2] + '的')) position = position.slice(companyDeclaration[2].length + 1);
  if (/^【[^【】]+】$/.test(position || '') && !/校招|秋招|春招/.test(position)) position = position.slice(1, -1);
  if (/^(?:20\d{2}(?:届)?)?(?:校园招聘|校招)(?:的)?$/.test(position || '')) position = null;
  if (/^(?:校园招聘|校招)?实习生项目$/.test(position || '')) position = null;
  if (!isMailPositionValue(position)) position = null;
  let action = /取消|撤销/.test(subject) ? 'cancel'
    : /变更|改期|调整.*时间|重新安排/.test(subject) ? 'reschedule'
    : /^(?:【[^】]+】)?\s*(?:面试|笔试|测评)?提醒|即将开始/.test(subject) || /(?:面试|笔试|测评)提醒/.test(subject) ? 'reminder'
    : /预约.*成功|预约.*确认|选择时间成功|面试报名成功/.test(subject) || /您已经选择时间成功|[你您]已成功预约面试时间/.test(body.slice(0, 500)) ? 'booking_confirmation'
    : /选择面试时间|面试时间预约|预约.*(?:邀请|通知)|预约面试时间/.test(subject) || /采用自主预约|引导进行面试预约|如若链接内部没有合适的面试时间/.test(body.slice(0, 700)) ? 'booking_request'
    : ['offer', 'application_result'].includes(eventType) ? 'result' : 'schedule';
  if (receipt) action = 'application';
  if (referral) action = 'referral';
  if (report) action = 'report';
  if (assessmentPassed) action = 'notice';
  if (qualificationPassed) action = 'notice';
  if (submissionFailed) action = 'notice';
  if (assessmentReply) action = 'notice';
  if (attachmentNotice) action = 'attachment';
  if (materialRequest) action = 'preparation_request';
  if (positionUpdate) action = 'notice';
  const writtenBooking = eventType === 'written_test' && /请(?:邮件)?告知(?:可参加)?笔试的?时间/.test(body);
  const choiceBooking = eventType === 'written_test' && /考试信息\d+[｜|]\s*时间/.test(body) && /选择任意一场|请选择任意一场|请选择(?:任意)?一场/.test(body);
  if (writtenBooking) action = 'booking_request';
  if (choiceBooking) action = 'booking_request';
  if (action === 'schedule' && eventType === 'interview' && /点击链接[，,]?\s*选择链接内任一时间段进行面试/.test(body.slice(0, 700))) action = 'booking_request';
  if (eventType === 'interview' && /完成线下面试预报名/.test(body.slice(0, 700))) action = 'booking_request';
  if (action === 'schedule' && /面试信息有更新/.test(subject) && /面试信息发生变化/.test(body.slice(0, 700))) action = 'reschedule';
  if (action === 'schedule' && /(?:尚未完成|暂未完成)[\s\S]{0,80}(?:在线测评|测评环节)|(?:在线测评|测评环节)[\s\S]{0,25}(?:尚未完成|暂未完成)/.test(body.slice(0, 500))) action = 'reminder';
  if (action === 'schedule' && /及时答复|尚未答复/.test(subject + '\n' + body.slice(0, 300))) action = 'reminder';
  if (action === 'schedule' && (/意向确认|意向调研|日程意愿确认/.test(subject) && /意向反馈|反馈|确认|回复/.test(body.slice(0, 700))
    || /预通知/.test(subject) && /确认是否参加|回复是否|参与意向|意向反馈/.test(body.slice(0, 700)))) action = 'rsvp_request';
  if (action === 'booking_request' && eventType !== 'interview' && !writtenBooking && !choiceBooking) action = 'schedule';
  if (action === 'schedule' && /(?:有一场|你的?).{0,12}AI面试即将到期/.test(body.slice(0, 500))) action = 'reminder';
  if (action === 'schedule' && /温馨提醒|即将.{0,30}截止/.test(body.slice(0, 700)) && /已.{0,30}发送|即将.{0,30}截止/.test(body.slice(0, 700))) action = 'reminder';
  if (action === 'schedule' && /通知同步|进度通知/.test(subject) && /分批推送|陆续发出|请稍候|烦请稍候/.test(body.slice(0, 700))) action = 'notice';
  if (action === 'schedule' && /有一场|即将/.test(body.slice(0, 700)) && /(?:笔试|面试|考试|测评)安排已发送/.test(body.slice(0, 700))) action = 'reminder';
  if (action === 'schedule' && eventType === 'written_test' && /具体安排将另行通知/.test(body.slice(0, 700))) action = 'notice';
  if (action === 'schedule' && eventType === 'interview' && /面试邀请后续发送/.test(body.slice(0, 700))) action = 'notice';
  const kind = /HR\s*面|人力资源面(?:试|谈)|人事面试/i.test(body) ? 'hr'
    : /业务初试|业务初面|业务面/.test(body) ? 'business' : /技术面|面试[（(]技术[）)]/.test(text) ? 'technical' : 'unknown';
  const roundText = text.replace(/星期[一二三四五六日天]|周[一二三四五六日天]/g, '');
  const round = roundText.match(/(?<!\d)(?:第[\t ]*)?([一二三四五六七八九十]|[1-9]\d?)[\t ]*(?:轮[\s—-]*(?:(?:AI|技术|业务|专业|HR|线上|线下|在线|视频|电话|远程)[\s—-]*)*面试|面)(?!试?(?:时间|地址|形式|时长))/);
  const ordinal = round ? ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[round[1]] || Number(round[1])) : /业务初试|业务初面|进入.{0,10}初面环节|邀请[你您](?:直接)?进入首轮面试/.test(body.slice(0, 700)) ? 1 : null;
  const temporal = extractMailTemporal(message, { subject, body, eventType, action });
  if (action === 'schedule' && eventType === 'interview' && !temporal.starts_at && !temporal.ends_at && !temporal.check_in_at
    && !temporal.completion_due_hours && !temporal.completion_due_days && !temporal.completion_validity_hours && !temporal.completion_validity_days
    && (/意向确认|面试确认通知|预通知/.test(subject) && /回复|确认/.test(body) || /确认是否参加/.test(body))) action = 'rsvp_request';
  if (action === 'schedule' && !temporal.starts_at && /加入.{0,20}(?:群|工作群)/.test(body) && /后续安排|近期开展/.test(body)) action = 'preparation_request';
  const { starts_at: startsAt, ends_at: endsAt, response_due_at: responseDueAt, previous_starts_at: previousStartsAt } = temporal;
  const identifiers = [];
  const assessmentTitle = field('试卷名称|测评名称');
  if (assessmentTitle && ['written_test', 'assessment'].includes(eventType)) identifiers.push({ kind: 'assessment_title', value: normalizeName(assessmentTitle) });
  for (const [label, type] of [['预约', 'booking'], ['面试', 'interview'], ['申请', 'application'], ['岗位', 'requisition']]) {
    const value = field(label + '(?:编号|ID)'); if (value) identifiers.push({ kind: type, value });
  }
  const registration = body.match(/(?:报名|应聘|申请)(?:序号|编号|号)\s*[:：]\s*([A-Za-z0-9_-]+)/)?.[1];
  if (registration) identifiers.push({ kind: 'application', value: registration });
  const urls = [...new Set([...(message.urls || []), ...(body.match(/https?:\/\/[^\s<>\[\]"）)]+/g) || [])])];
  if (['assessment', 'written_test'].includes(eventType) && urls.length === 1 && /多(?:个职位|份测评)[\s\S]{0,40}(?:不需要重复作答|完成一份即可)/.test(body)) {
    try { const link = new URL(urls[0]); if (['http:', 'https:'].includes(link.protocol) && link.pathname + link.search !== '/') identifiers.push({ kind: 'shared_assessment', value: hash(link.href) }); }
    catch { /* 不从损坏链接建立共享关系。 */ }
  }
  for (const link of urls) {
    try {
      const url = new URL(link);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      const org = url.searchParams.get('orgId') || url.searchParams.get('org_id') || url.searchParams.get('companyId');
      if (org) identifiers.push({ kind: 'organization', value: url.hostname + ':' + org });
      // 两种已验证的 Moka 个人进度页路由。只取同一企业候选人入口，不将公共主页或跟踪链接作为身份。
      if (url.hostname === 'app.mokahr.com' && !url.search) {
        const portal = url.pathname.match(/^\/(?:m\/[A-Za-z0-9_-]+|candidate)\/([A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)\/?$/);
        if (portal) identifiers.push({ kind: 'company_portal', value: hash(url.hostname + '/' + portal[1]) });
      }
      if (/\/candidate-appointment-interview\/[^/]+/.test(url.pathname)) identifiers.push({ kind: 'booking', value: hash(url.hostname + url.pathname + (org || '')) });
      if (/^(?:meeting\.tencent\.com|vc\.feishu\.cn|[\w.-]+\.zoom\.us)$/.test(url.hostname)) identifiers.push({ kind: 'meeting', value: hash(url.hostname + url.pathname) });
    } catch { /* 不推测损坏链接。 */ }
  }
  const meeting = body.match(/会议号\s*[:：]?\s*(\d[\d -]{5,15}\d)/)?.[1];
  if (meeting) identifiers.push({ kind: 'meeting_number', value: meeting.replace(/[ -]/g, '') });
  if (!company && eventType === 'offer') company = companyText(body.match(/公司名称(?:\/单位名称)?\s*[:：]\s*([^\n]+)/)?.[1]) || companyText(subject.match(/^(.+?)(?:20\d{2}|2[5-9])(?:届)?校园招聘/)?.[1]) || null;
  const provider = urls.map((link) => { try { return new URL(link).hostname; } catch { return null; } }).find((host) => host && /(?:app|recruit|jobs?|hr)\./.test(host)) || null;
  // 身份归一并兜底：先把已知等价写法归一到主档；仍无公司时再用已知雇主发件域名补齐。
  // 放在公司/岗位抽取完成之后，避免改变既有岗位正则的匹配上下文。
  const statedCompany = company;
  company = (company && extractMap.get(normalizeName(company))) || company;
  if (!company) company = employerDomains.get(senderDomain(message.sender)) || null;
  const evidence = [];
  // 来源要按改写前的原文判断：主档名往往比邮件里的写法更长，
  // 拿改写后的名字去 subject 里找会把“主题里出现”误记成“正文里出现”。
  if (company) evidence.push({ field: 'company', value: company, source: !statedCompany ? 'sender' : (subject.includes(statedCompany) || subject.includes(company)) ? 'subject' : 'body' });
  for (const alias of explicitAliases) evidence.push({ field: 'company_alias', value: alias, source: 'body', quote: companyDeclaration[0].trim() });
  if (position) evidence.push({ field: 'position', value: position, source: 'body' });
  const distinctFields = (labels) => new Set([...body.matchAll(new RegExp('(?:^|[\\n；;])\\s*(?:' + labels + ')\\s*[:：]\\s*([^\\n；;]+)', 'g'))].map((m) => normalizeName(m[1]))).size;
  const ambiguous = distinctFields('公司(?:名称)?|企业(?:名称)?') > 1 || distinctFields('(?:应聘|投递|面试)?岗位(?:名称)?|职位(?:名称)?') > 1;
  const candidate = { company, company_aliases: explicitAliases, position, batch: field('招聘批次|批次'), event_type: eventType, action, attachment_count: message.attachments?.length || 0,
    ...temporal, outcome: rejected ? 'rejected' : null, stage_outcome: submissionFailed ? 'submission_failed' : assessmentPassed || qualificationPassed ? 'passed' : null, previous_starts_at: previousStartsAt, identifiers,
    round: { kind, ordinal, ordinal_scope: kind === 'technical' || kind === 'business' ? 'kind' : 'process' },
    relevant, evidence, provider, ambiguous, new_arrangement: /想和您就.+职位安排一次面试|诚挚邀请.+参加|现通知[你您]参加[^。\n]{1,100}的面试/.test(body),
    needs_review: relevant && (ambiguous || !company || !position || action === 'schedule' && !startsAt && !endsAt && eventType !== 'offer') };
  return single ? candidate : extractMailRecords(message, candidate, (part) => extractMail(part, { single: true }));
}
