from typing import Annotated

from fastapi import APIRouter, Query

from ..session import AnyUser, Pool

router = APIRouter(prefix="/api/summary")


@router.get("")
def summary(user: AnyUser, pool: Pool, days: Annotated[int, Query(ge=1, le=90)] = 7) -> list[dict]:
    """팀별 최근 요청 수, 차단, 오류, 개인정보 유형별 건수. 요청이 없는 팀도 나온다."""
    with pool.connection() as conn:
        return conn.execute("""
            WITH recent AS (SELECT * FROM request_logs WHERE recorded_at >= now() - make_interval(days => %(d)s)
                            AND (%(s)s::uuid IS NULL OR team_id = %(s)s)),
            totals AS (SELECT team_id, count(*) AS requests, count(*) FILTER (WHERE blocked_reason IS NOT NULL) AS blocked,
                              count(*) FILTER (WHERE status >= 400 AND blocked_reason IS NULL) AS errors,
                              count(*) FILTER (WHERE pii_counts <> '{}') AS with_pii FROM recent GROUP BY team_id),
            types AS (SELECT team_id, jsonb_object_agg(key, n) AS pii FROM (
                        SELECT team_id, key, sum(value::bigint) AS n FROM recent, jsonb_each_text(pii_counts) GROUP BY team_id, key) x
                      GROUP BY team_id)
            SELECT t.id, t.name, t.status, coalesce(a.requests, 0) AS requests, coalesce(a.blocked, 0) AS blocked,
                   coalesce(a.errors, 0) AS errors, coalesce(a.with_pii, 0) AS with_pii, coalesce(p.pii, '{}') AS pii_counts,
                   (SELECT count(*) FROM virtual_keys k WHERE k.team_id = t.id AND k.revoked_at IS NULL) AS active_keys
            FROM teams t LEFT JOIN totals a ON a.team_id = t.id LEFT JOIN types p ON p.team_id = t.id
            WHERE %(s)s::uuid IS NULL OR t.id = %(s)s
            ORDER BY requests DESC, lower(t.name)""", {"d": days, "s": user.scope}).fetchall()
