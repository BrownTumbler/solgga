import argparse
import json
import sqlite3
import sys
from datetime import datetime, timezone

STALE_AFTER = 600
COMPLETE_HOLD = 5
RETENTION = 24 * 60 * 60


def parse_time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def latest_status(cur, session_id):
    row = cur.execute(
        """
        SELECT seq, event, created_at
        FROM session_events
        WHERE session_id = ?
          AND (json_extract(event, '$.type') LIKE 'session.status%'
               OR json_extract(event, '$.type') = 'session.error')
        ORDER BY seq DESC
        LIMIT 1
        """,
        (session_id,),
    ).fetchone()
    if row is None:
        return None
    seq, raw, created_at = row
    try:
        obj = json.loads(raw)
    except Exception:
        return {"seq": seq, "type": "NOT_JSON", "stop": None, "created_at": created_at}
    stop = obj.get("stop_reason")
    stop_type = stop.get("type") if isinstance(stop, dict) else None
    return {
        "seq": seq,
        "type": obj.get("type"),
        "stop": stop_type,
        "created_at": created_at,
    }


def classify(row, now):
    if row is None:
        return None, "상태 이벤트 없음"
    age = (now - parse_time(row["created_at"])).total_seconds()
    kind = row["type"]
    if kind == "session.status_running":
        if age > STALE_AFTER:
            return "오류", f"진행중 {age / 60:.0f}분 무활동(멈춤 의심)"
        return "진행중", "실행 중"
    if kind == "session.status_idle":
        if row["stop"] == "requires_action":
            return "질문", "사용자 확인/행동 필요"
        if row["stop"] == "end_turn":
            if age > COMPLETE_HOLD:
                return None, f"완료 알림 {age:.0f}초 경과(과거 완료)"
            return "완료", "작업 완료"
        return "오류", f"알 수 없는 종료 사유: {row['stop']}"
    if kind == "session.status_terminated":
        return "오류", "세션 종료"
    if kind == "session.error":
        return "오류", "세션 오류 이벤트"
    return "오류", f"알 수 없는 상태 이벤트: {kind}"


def aggregate(evaluated):
    if not evaluated:
        return "대기", "최근 활성 세션 없음"
    priority = {"오류": 0, "질문": 1, "진행중": 2, "완료": 3}
    best = min(evaluated, key=lambda item: priority[item["state"]])
    return best["state"], best["reason"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=r"C:\Users\L23\AppData\Roaming\Solar Work\solar.db")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()

    try:
        con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
        cur = con.cursor()
    except Exception as exc:
        print(f"DB 열기 실패: {exc}")
        return 2

    now = datetime.now(timezone.utc)
    sessions = cur.execute("SELECT id FROM sessions ORDER BY updated_at DESC").fetchall()
    rows = []
    for (session_id,) in sessions:
        row = latest_status(cur, session_id)
        if row is None:
            continue
        state, reason = classify(row, now)
        age = (now - parse_time(row["created_at"])).total_seconds()
        include = state is not None and age <= RETENTION and not (state == "완료" and age > COMPLETE_HOLD)
        rows.append(
            {
                "session_id": session_id,
                "session_status": None,
                "type": row["type"],
                "stop": row["stop"],
                "age": age,
                "state": state,
                "reason": reason,
                "include": include,
            }
        )

    print(f"DB: {args.db}")
    print(f"기준 시각: {now.isoformat()}")
    print(f"상태 이벤트 세션: {len(rows)}")
    print()
    print(f"{'세션':<26} {'마지막 상태 이벤트':<34} {'정지 사유':<22} {'나이(분)':>8}  {'판정':<8} 포함")
    print("-" * 120)
    for row in rows[:20]:
        print(
            f"{row['session_id'][:24]:<26} "
            f"{str(row['type']):<34} "
            f"{str(row['stop']):<22} "
            f"{row['age'] / 60:>8.1f}  "
            f"{str(row['state']):<8} "
            f"{'예' if row['include'] else '아니오'}"
        )
    if len(rows) > 20:
        print(f"... 외 {len(rows) - 20}개 세션")

    evaluated = [row for row in rows if row["include"]]
    state, reason = aggregate(evaluated)
    print()
    print(f"전체 상태: {state} ({reason})")
    counts = {name: sum(1 for row in evaluated if row["state"] == name) for name in ["오류", "질문", "진행중", "완료"]}
    print(f"집계: {counts}")
    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
