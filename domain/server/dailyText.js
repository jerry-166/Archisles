// 手账与 Top Todo 的粘贴文本解析：Web 端接口与桌面客户端写入层共用同一份实现，避免两套口径。
// 从 server/routes.js 抽出，逻辑保持不变。

// 解析手账文本:日期行 "2026-09-13 郝柏兰" 开新的一天,其余行去掉前导编号("1." "3.5" "12、")作为条目
// 编号歧义处理:"3.5梳理RAG" 是插入式小数编号,而 "2.11:10的面试"/"6.6点开会" 中 "11:10"/"6点" 是内容。
// 启发式:仅当「主编号 == 当天已解析条数」且「下一非空行编号 == 主编号+1」时,才认定 N.M 为小数编号整体剥离。
export function parseDailyText(text) {
  const lines = String(text || '').split(/\r?\n/);
  // 向后找下一非空行的行首编号(日期行返回 null)
  const nextNumber = (from) => {
    for (let i = from + 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (/^\d{4}-\d{2}-\d{2}/.test(l)) return null;
      const m = l.match(/^(\d+)\b/);
      return m ? Number(m[1]) : null;
    }
    return null;
  };

  const days = [];
  let cur = null;
  let count = 0; // 当天已解析条目数
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = line.match(/^(\d{4}-\d{2}-\d{2})\s*(.*)$/);
    if (m) {
      cur = { date: m[1], note: (m[2] || '').trim(), entries: [] };
      days.push(cur);
      count = 0;
      continue;
    }
    if (!cur) continue;

    // 先尝试匹配小数编号 "N.M + 内容"
    const sub = line.match(/^(\d+)\.(\d+)(?![\d.])(.*)$/);
    let content;
    if (sub && Number(sub[1]) === count && nextNumber(i) === count + 1) {
      // 形如 "3.5梳理RAG" 的插入编号:剥掉 "3.5",允许剩余再带一个分隔符
      content = sub[3].replace(/^[.、)]?\s*/, '').trim();
    } else {
      // 普通编号 "1." / "12、" / "2)":必须有分隔符,避免误吃 "11:10面试" 这类数字开头的内容
      content = line.replace(/^\d+[.、)]\s*/, '').trim();
    }
    if (content) {
      cur.entries.push(content);
      count++;
    }
  }
  return days;
}

// 解析 Top Todo 导入文本: 每行一条
// - 跳过空行和 "Top Todo:..." 标题行
// - 剥前导编号("1." "12、" "3)")
// - 行内优先级标记: "(P0)" "[P1]" "（P2，" 等——括号开+Pn, 后面必须跟闭括号/逗号/冒号/省略号/行尾,
//   防止误吃 "(P0级待遇)" 这种内容; 标记连同收尾的括号/标点一起剥掉, 避免事项名里留下 ")" "]"
export function parseTopTodoText(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    if (/^top\s*todo[:：]/i.test(line)) continue; // 标题行
    line = line.replace(/^\d+[.、)）]\s*/, ''); // 前导编号
    let priority = 'P1';
    line = line.replace(
      /[([{（【]\s*([Pp][012])\s*(?:[)）\]｝}]|[,，:：]|\.\.\.|…|$)/,
      (m, p) => {
        priority = p.toUpperCase();
        return '';
      }
    );
    // 清理标点前的悬空空格("Harness ，xxx" → "Harness，xxx")并压平空白
    const name = line.replace(/\s+([,，)）\]｝}])/g, '$1').replace(/\s+/g, ' ').trim();
    if (name) out.push({ name, priority });
  }
  return out;
}
