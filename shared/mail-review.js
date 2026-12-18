// 允许用户明确接受“公司已知、岗位未知”。冲突、歧义等其它挂起原因仍由邮件域处理。
export function reviewMail(db, mail, id, patch, acceptMissingPosition) {
  db.exec('SAVEPOINT client_review');
  try {
    let result = mail.resolve(id, patch);
    const key = patch.record_key;
    const record = key && db.prepare('SELECT state,reason,company_id,company FROM mail_records WHERE message_id=? AND record_key=?').get(id, key);
    const item = record || result;
    if (acceptMissingPosition && !patch.ignore && !patch.position && item?.state === 'pending' &&
        (record ? item.reason === '公司已归档，岗位未注明' : result.partial)) {
      // 域层已核验别名和歧义。首次出现的公司仅在用户确认后建档，再让域层关联原日程。
      if (!item.company_id) {
        const name = String(record?.company || patch.company || '').trim();
        if (!name) throw new Error('请确认公司名称');
        db.prepare("INSERT INTO companies(name,status,first_contact_at) VALUES(?,'applying',?)").run(name, new Date().toISOString());
        result = mail.resolve(id, patch);
        const linked = record
          ? db.prepare('SELECT company_id, reason FROM mail_records WHERE message_id=? AND record_key=?').get(id, key)
          : result;
        if (!linked?.company_id || linked.reason !== '公司已归档，岗位未注明') throw new Error('公司归属仍需核对，请检查名称或别名');
      }
      const reason = '已人工核对，岗位未注明';
      if (record) db.prepare("UPDATE mail_records SET state='resolved',user_confirmed=1,reason=? WHERE message_id=? AND record_key=?").run(reason, id, key);
      const more = !!db.prepare("SELECT 1 FROM mail_records WHERE message_id=? AND state='pending'").get(id);
      db.prepare('UPDATE mail_messages SET state=?,user_confirmed=?,reason=? WHERE id=?')
        .run(more ? 'pending' : 'resolved', more ? 0 : 1, more ? '其余安排仍待确认' : reason, id);
    }
    const row = db.prepare('SELECT state,reason FROM mail_messages WHERE id=?').get(id);
    const current = key && db.prepare('SELECT state,reason FROM mail_records WHERE message_id=? AND record_key=?').get(id, key);
    db.exec('RELEASE client_review');
    return { ...result, ...row, reviewState: current?.state || row.state, reviewReason: current?.reason || row.reason };
  } catch (error) {
    db.exec('ROLLBACK TO client_review; RELEASE client_review');
    throw error;
  }
}
