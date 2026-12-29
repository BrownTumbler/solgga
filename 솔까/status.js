const { DatabaseSync } = require('node:sqlite');

const STALE_AFTER = 10 * 60 * 1000;
const COMPLETE_HOLD = 5 * 1000;
const RETENTION = 24 * 60 * 60 * 1000;
const PRIORITY = { '오류': 0, '질문': 1, '진행중': 2, '완료': 3 };

function classify(row, now) {
  let obj;
  try {
    obj = JSON.parse(row.event);
  } catch {
    return { state: '오류', reason: '알 수 없는 상태 이벤트' };
  }

  const type = obj.type;
  const stop = obj.stop_reason && typeof obj.stop_reason === 'object' ? obj.stop_reason.type : null;
  const age = now - Date.parse(row.created_at);

  if (type === 'session.status_running') {
    if (age > STALE_AFTER) {
      return { state: '오류', reason: `진행중 ${Math.floor(age / 60000)}분 무활동(멈춤 의심)` };
    }
    return { state: '진행중', reason: '실행 중' };
  }

  if (type === 'session.status_idle') {
    if (stop === 'requires_action') {
      return { state: '질문', reason: '사용자 확인/행동 필요' };
    }
    if (stop === 'end_turn') {
      if (age > COMPLETE_HOLD) {
        return { state: null, reason: `완료 알림 ${Math.floor(age / 1000)}초 경과(과거 완료)` };
      }
      return { state: '완료', reason: '작업 완료' };
    }
    return { state: '오류', reason: `알 수 없는 종료 사유: ${stop}` };
  }

  if (type === 'session.status_terminated') {
    return { state: '오류', reason: '세션 종료' };
  }

  if (type === 'session.error') {
    return { state: '오류', reason: '세션 오류 이벤트' };
  }

  return { state: '오류', reason: `알 수 없는 상태 이벤트: ${type}` };
}

function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const pa = PRIORITY[a.state] ?? 99;
  const pb = PRIORITY[b.state] ?? 99;
  if (pa !== pb) return pa < pb ? a : b;
  return b.seq > a.seq ? b : a;
}

function getStatus(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const latest = db.prepare(`
      SELECT seq, event, created_at
      FROM session_events
      WHERE session_id = ?
        AND (json_extract(event, '$.type') LIKE 'session.status%'
             OR json_extract(event, '$.type') = 'session.error')
      ORDER BY seq DESC
      LIMIT 1
    `);
    const sessions = db.prepare('SELECT id FROM sessions').all();
    const now = Date.now();
    const items = [];

    for (const session of sessions) {
      const row = latest.get(session.id);
      if (!row) continue;
      const result = classify(row, now);
      if (!result.state) continue;
      const age = now - Date.parse(row.created_at);
      if (age > RETENTION) continue;

      let obj = {};
      try {
        obj = JSON.parse(row.event);
      } catch {
        obj = {};
      }

      items.push({
        sessionId: session.id,
        state: result.state,
        reason: result.reason,
        type: obj.type || null,
        stop: obj.stop_reason && typeof obj.stop_reason === 'object' ? obj.stop_reason.type : null,
        seq: row.seq,
        age
      });
    }

    const attention = items.filter((item) => item.state === '완료' || item.state === '질문' || item.state === '오류');
    const basis = attention.length ? attention : items;
    const best = basis.reduce((acc, item) => better(acc, item), null);
    const alertKey = attention
      .map((item) => `${item.sessionId}:${item.state}:${item.seq}`)
      .sort()
      .join('|');

    return {
      state: best ? best.state : '대기',
      alertKey: alertKey || null,
      reason: best ? best.reason : '최근 활성 세션 없음',
      items,
      attention,
      checkedAt: new Date(now).toISOString()
    };
  } finally {
    db.close();
  }
}

module.exports = { getStatus, STALE_AFTER, COMPLETE_HOLD, RETENTION };