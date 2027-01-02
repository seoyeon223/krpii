"""게이트웨이가 보낸 요청 기록을 저장한다.

한 건씩 확인해 맞는 것만 넣는다. 형식은 DB 제약(0001)과 같다. DB까지 보내 거부되면 PostgreSQL이 그 행의 값을
서버 로그에 남기므로 여기서 먼저 거른다.
"""

from typing import Annotated, Any
from uuid import UUID

from psycopg import Connection
from psycopg.types.json import Jsonb
from pydantic import Field, StrictInt, StringConstraints, ValidationError

from .schemas import Body, ModelName

INT_MAX = 2**31 - 1
Count = Annotated[StrictInt, Field(ge=0, le=INT_MAX)]


class RequestLog(Body):
    request_id: UUID
    occurred_at_ms: Annotated[StrictInt, Field(ge=0, le=4_102_444_800_000)]  # 2100년까지
    virtual_key_id: Annotated[str, StringConstraints(pattern=r"^vk_[0-9a-f]{32}$")]
    model: ModelName | None
    pii_counts: dict[Annotated[str, StringConstraints(pattern=r"^[A-Z][A-Z0-9_]{1,39}$")],
                     Annotated[StrictInt, Field(ge=1, le=1_000_000)]]
    status: Annotated[StrictInt, Field(ge=100, le=599)]
    blocked_reason: Annotated[str, StringConstraints(pattern=r"^[a-z][a-z_]{0,59}$")] | None
    latency_ms: Count
    tokens_in: Count | None
    tokens_out: Count | None


# 팀과 제공자는 게이트웨이 말을 믿지 않고 키에서 가져온다
INSERT = """
INSERT INTO request_logs (request_id, occurred_at, team_id, virtual_key_id, upstream, model, pii_counts, status,
                          blocked_reason, latency_ms, tokens_in, tokens_out)
SELECT r.request_id, to_timestamp(r.occurred_at_ms / 1000.0), k.team_id, k.id, k.upstream, r.model, r.pii_counts, r.status,
       r.blocked_reason, r.latency_ms, r.tokens_in, r.tokens_out
FROM jsonb_to_recordset(%s) AS r (request_id uuid, occurred_at_ms bigint, virtual_key_id text, model text, pii_counts jsonb,
     status int, blocked_reason text, latency_ms int, tokens_in int, tokens_out int)
JOIN virtual_keys k ON k.id = r.virtual_key_id
ORDER BY r.occurred_at_ms
ON CONFLICT (request_id) DO NOTHING
"""
# 게이트웨이 시계가 앞서 있어도 미래 시각은 넣지 않는다
TOUCH_KEYS = """
UPDATE virtual_keys k SET last_used_at = u.at
FROM (SELECT r.virtual_key_id, least(now(), to_timestamp(max(r.occurred_at_ms) / 1000.0)) AS at
      FROM jsonb_to_recordset(%s) AS r (virtual_key_id text, occurred_at_ms bigint) GROUP BY 1) u
WHERE k.id = u.virtual_key_id AND (k.last_used_at IS NULL OR k.last_used_at < u.at)
"""


def store(conn: Connection, raw: list[Any]) -> list[int]:
    """거부한 기록의 위치를 돌려준다. 이미 받은 기록은 조용히 넘어간다 (게이트웨이가 다시 보낼 수 있다)."""
    good: dict[int, dict] = {}
    for i, item in enumerate(raw):
        try:
            good[i] = RequestLog.model_validate(item).model_dump(mode="json")
        except ValidationError:
            pass
    # 같은 순서로 잠근다. 게이트웨이 두 대가 동시에 보내도 서로를 기다리며 멈추지 않는다
    known = {r["id"] for r in conn.execute(
        "SELECT id FROM virtual_keys WHERE id = ANY(%s) ORDER BY id FOR NO KEY UPDATE",
        ([r["virtual_key_id"] for r in good.values()],))}
    good = {i: r for i, r in good.items() if r["virtual_key_id"] in known}
    if good:
        rows = Jsonb(list(good.values()))
        conn.execute(INSERT, (rows,))
        conn.execute(TOUCH_KEYS, (rows,))
    return [i for i in range(len(raw)) if i not in good]
