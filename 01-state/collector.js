#!/usr/bin/env node
'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DB = path.join(ROOT, '.solar-tmp', 'solar-live.db');
const DEFAULT_POLL_MS = 1000;
const DEFAULT_HOLD_MS = 5000;
const DEFAULT_ERROR_HOLD_MS = 5000;

const STATUS_TYPES = new Set([
  'session.status_running',
  'session.status_idle',
  'session.status_terminated',
  'session.error',
]);

const STATE_LABEL = {
  idle: '대기',
  running: '작업 중',
  done: '완료',
  error: '오류',
};

const LATEST_SQL = `
  SELECT seq, id, session_id, created_at,
         json_extract(event, '$.type') AS event_type,
         json_extract(event, '$.stop_reason.type') AS stop_reason
  FROM session_events
  WHERE session_id = ?
  ORDER BY seq DESC
  LIMIT 1
`;

const STATUS_SQL = `
  SELECT seq, id, session_id, created_at,
         json_extract(event, '$.type') AS event_type,
         json_extract(event, '$.stop_reason.type') AS stop_reason
  FROM session_events
  WHERE session_id = ?
    AND json_extract(event, '$.type') IN (
      'session.status_running',
      'session.status_idle',
      'session.status_terminated',
      'session.error'
    )
  ORDER BY seq DESC
  LIMIT 1
`;

const SESSION_SQL = `
  SELECT id, status, updated_at
  FROM sessions
  WHERE id = ?
`;

const LATEST_SESSION_SQL = `
  SELECT id, status, updated_at
  FROM sessions
  WHERE archived_at IS NULL
  ORDER BY updated_at DESC
  LIMIT 1
`;

function parseArgs(argv) {
  const get = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };

  return {
    db: path.resolve(get('db', DEFAULT_DB)),
    session: get('session', null),
    poll: Number(get('poll', String(DEFAULT_POLL_MS))),
    hold: Number(get('hold', String(DEFAULT_HOLD_MS))),
    errorHold: Number(get('error-hold', String(DEFAULT_ERROR_HOLD_MS))),
    duration: Number(get('duration', '0')),
  };
}

const args = parseArgs(process.argv.slice(2));

let current = {
  state: 'idle',
  reason: '초기',
  seq: 0,
  eventId: null,
  sessionId: null,
  eventType: null,
  stopReason: null,
  createdAt: null,
  error: null,
  errorUntil: 0,
};

let lastStatusSeq = 0;
let lastLatestSeq = 0;
const fallbackCache = new Map();
const fallbackLogged = new Set();
const noStatusWarned = new Set();
let completionTimer = null;
let errorTimer = null;
let reads = 0;
let errors = 0;
let totalReadMs = 0;
let startedAt = Date.now();
let running = true;
let db = null;

const now = () => new Date().toISOString();

function log(level, message) {
  console.log(`[${now()}] ${level} ${message}`);
}

function clearTimers() {
  if (completionTimer) clearTimeout(completionTimer);
  if (errorTimer) clearTimeout(errorTimer);
  completionTimer = null;
  errorTimer = null;
}

function clearCompletionTimer() {
  if (completionTimer) clearTimeout(completionTimer);
  completionTimer = null;
}

function startDoneTimer() {
  clearTimeout(completionTimer);
  completionTimer = setTimeout(() => {
    if (current.state !== 'done') return;
    current = { ...current, state: 'idle', reason: '5초 경과', error: null, errorUntil: 0 };
    log('INFO', '대기: 완료 알림이 5초 뒤 돌아갔어요.');
  }, args.hold);
}

function mapEvent(row) {
  if (!row) return null;

  const base = {
    seq: row.seq,
    eventId: row.id,
    sessionId: row.session_id,
    eventType: row.event_type,
    stopReason: row.stop_reason,
    createdAt: row.created_at,
  };

  switch (row.event_type) {
    case 'session.status_running':
      return { ...base, state: 'running', reason: 'session.status_running' };
    case 'session.status_idle':
      if (row.stop_reason === 'requires_action') {
        return { ...base, state: 'running', reason: 'requires_action' };
      }
      if (row.stop_reason === 'end_turn') {
        return { ...base, state: 'done', reason: 'end_turn' };
      }
      if (row.stop_reason === 'retries_exhausted') {
        return { ...base, state: 'error', reason: 'retries_exhausted' };
      }
      if (row.stop_reason == null) {
        return { ...base, state: 'idle', reason: 'idle' };
      }
      return { ...base, state: 'error', reason: `unknown_stop_reason:${row.stop_reason}` };
    case 'session.status_terminated':
      return { ...base, state: 'error', reason: 'terminated' };
    case 'session.error':
      return { ...base, state: 'error', reason: 'session.error' };
    default:
      return null;
  }
}

function getState(sessionId) {
  const latest = db.prepare(LATEST_SQL).get(sessionId);
  const status = db.prepare(STATUS_SQL).get(sessionId);
  const row = status || latest;
  if (!row) return null;
  return {
    row,
    mapped: mapEvent(row),
    source: status ? 'latest-status' : 'latest',
  };
}

function getSession() {
  if (args.session) {
    return db.prepare(SESSION_SQL).get(args.session);
  }
  return db.prepare(LATEST_SESSION_SQL).get();
}

function makeResetEvent(row) {
  return {
    seq: row.seq,
    eventId: row.id,
    sessionId: row.session_id,
    eventType: row.event_type,
    stopReason: null,
    createdAt: row.created_at,
    state: 'running',
    reason: 'new_user_message',
  };
}

function getFallbackSessionId(currentId) {
  return db.prepare(`
    SELECT s.id
    FROM sessions s
    WHERE s.archived_at IS NULL
      AND s.id != ?
      AND EXISTS (
        SELECT 1 FROM session_events e
        WHERE e.session_id = s.id
          AND json_extract(e.event, '$.type') IN (
            'session.status_running',
            'session.status_idle',
            'session.status_terminated',
            'session.error'
          )
      )
    ORDER BY s.updated_at DESC
    LIMIT 1
  `).get(currentId)?.id;
}

function processSession(sessionId) {
  const latest = db.prepare(LATEST_SQL).get(sessionId);
  const status = db.prepare(STATUS_SQL).get(sessionId);

  if (latest && latest.event_type === 'user.message' && latest.seq > lastLatestSeq) {
    lastLatestSeq = latest.seq;
    apply(makeResetEvent(latest), 'reset');
    return true;
  }

  if (status && status.seq > lastStatusSeq) {
    lastStatusSeq = status.seq;
    lastLatestSeq = status.seq;
    apply(mapEvent(status), 'latest-status');
    return true;
  }

  if (!status) {
    if (latest && latest.seq > lastLatestSeq) {
      lastLatestSeq = latest.seq;
    }

    if (!fallbackCache.has(sessionId)) {
      const fallbackId = getFallbackSessionId(sessionId);
      fallbackCache.set(sessionId, fallbackId || null);
    }

    const fallbackId = fallbackCache.get(sessionId);
    if (fallbackId) {
      if (!fallbackLogged.has(sessionId)) {
        log('WARN', `상태 이벤트를 찾지 못했어요: 세션 ${sessionId}, 이벤트 ${latest?.event_type ?? '없음'}`);
        log('WARN', `이전 세션 ${fallbackId}으로 폴백해요.`);
        fallbackLogged.add(sessionId);
      }
      return processSession(fallbackId);
    }

    if (!noStatusWarned.has(sessionId)) {
      log('WARN', `이벤트와 상태 이벤트도 없어 대기예요: 세션 ${sessionId}`);
      noStatusWarned.add(sessionId);
    }
    return false;
  }

  if (latest && latest.seq > lastLatestSeq) {
    lastLatestSeq = latest.seq;
    log('INFO', `비상태 이벤트(${latest.event_type})는 상태를 바꾸지 않아요.`);
  }

  return false;
}

function startDoneTimerIfNeeded() {
  if (current.state === 'done') startDoneTimer();
}

function apply(next, source) {
  if (!next) return;

  if (next.state === current.state && next.seq === current.seq) return;

  clearTimers();

  if (next.state === 'done') {
    current = { ...next, state: 'done', reason: next.reason, error: null, errorUntil: 0 };
    log('INFO', `완료: 세션 ${next.sessionId}, 이벤트 ${next.eventId}`);
    startDoneTimer();
  } else if (next.state === 'running') {
    current = { ...next, state: 'running', reason: next.reason, error: null, errorUntil: 0 };
    const label = next.reason === 'requires_action' ? '작업 중(확인 대기)' : '작업 중';
    log('INFO', `${label}: 세션 ${next.sessionId}, 이벤트 ${next.eventId}`);
  } else if (next.state === 'idle') {
    current = { ...next, state: 'idle', reason: next.reason, error: null, errorUntil: 0 };
    log('INFO', `대기: 세션 ${next.sessionId}, 이벤트 ${next.eventId}`);
  } else if (next.state === 'error') {
    current = { ...next, state: 'error', reason: next.reason, error: null, errorUntil: 0 };
    log('ERROR', `오류: 세션 ${next.sessionId}, 이벤트 ${next.eventId}`);
  }
}

function handleError(err) {
  errors += 1;
  log('ERROR', `읽기 오류: ${err.message}`);

  if (current.state === 'done') clearCompletionTimer();

  if (!current.sessionId) {
    current = { ...current, state: 'idle', reason: '오류 후 대기', error: err.message, errorUntil: Date.now() + args.errorHold };
    log('WARN', '이전 상태가 없어 대기로 폴백해요.');
    return;
  }

  current = { ...current, error: err.message, errorUntil: Date.now() + args.errorHold };
  log('WARN', `이전 상태를 ${args.errorHold / 1000}초 유지한 뒤 대기로 폴백해요.`);

  if (!errorTimer) {
    errorTimer = setTimeout(() => {
      errorTimer = null;
      if (!current.error) return;
      current = { ...current, state: 'idle', reason: '오류 후 대기', error: null, errorUntil: 0 };
      log('WARN', '오류 후 대기로 폴백해요.');
    }, args.errorHold);
  }
}

function tick() {
  if (!running) return;

  const started = process.hrtime.bigint();

  try {
    reads += 1;

    const session = getSession();
    if (!session) {
      log('WARN', '대상 세션을 찾지 못했어요.');
      return;
    }

    processSession(session.id);
  } catch (err) {
    handleError(err);
  } finally {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    totalReadMs += ms;

    if (args.duration > 0 && Date.now() - startedAt >= args.duration) {
      summary();
    } else {
      setTimeout(tick, Math.max(0, args.poll - ms));
    }
  }
}

function summary() {
  running = false;
  clearTimers();

  const elapsed = Date.now() - startedAt;
  const average = reads > 0 ? totalReadMs / reads : 0;

  console.log(`[요약] ${(elapsed / 1000).toFixed(1)}초, 읽기 ${reads}회, 오류 ${errors}회, 평균 ${average.toFixed(2)}ms`);
  console.log(`[요약] 마지막 상태: ${STATE_LABEL[current.state]} (${current.reason})`);

  try {
    db.close();
  } catch {
    // 이미 닫혔을 수 있어요.
  }

  process.exit(0);
}

function main() {
  try {
    db = new DatabaseSync(args.db, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
  } catch (err) {
    console.error(`[${now()}] ERROR DB를 열 수 없어요: ${err.message}`);
    process.exit(1);
  }

  log('INFO', `DB: ${args.db}`);
  log('INFO', `세션: ${args.session || '최신'}`);
  log('INFO', `폴링: ${args.poll}ms, 완료 유지: ${args.hold}ms`);

  tick();

  if (args.duration > 0) {
    setTimeout(summary, args.duration);
  }
}

process.on('SIGINT', () => {
  running = false;
  summary();
});

main();
