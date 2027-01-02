"""기록 조회용 인덱스, 삭제 작업도 기록에 남기기"""

from alembic import op

revision = "0003"
down_revision = "0002"

UPGRADE = r"""
-- 조회는 최신순(id)으로 넘긴다. 한꺼번에 들어온 기록은 recorded_at이 같아서 순서 기준이 될 수 없다
DROP INDEX request_logs_team_idx;
DROP INDEX admin_logs_team_idx;
CREATE INDEX request_logs_team_idx ON request_logs (team_id, id DESC);
CREATE INDEX admin_logs_team_idx ON admin_logs (team_id, id DESC);

-- 0001과 같고, 지운 것이 있으면 몇 건을 지웠는지 남긴다 (권한과 주인은 그대로 유지된다)
CREATE OR REPLACE FUNCTION purge_expired_logs(OUT request_logs_deleted bigint, OUT admin_logs_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  days integer;
  cutoff timestamptz;
BEGIN
  SELECT s.retention_days INTO STRICT days FROM public.settings s;
  cutoff := now() - make_interval(days => days);
  DELETE FROM public.request_logs WHERE recorded_at < cutoff;
  GET DIAGNOSTICS request_logs_deleted = ROW_COUNT;
  DELETE FROM public.admin_logs WHERE recorded_at < cutoff;
  GET DIAGNOSTICS admin_logs_deleted = ROW_COUNT;
  IF request_logs_deleted + admin_logs_deleted > 0 THEN
    INSERT INTO public.admin_logs (action, target_type, after) VALUES ('logs.purge', 'logs', jsonb_build_object(
      'retention_days', days, 'request_logs', request_logs_deleted, 'admin_logs', admin_logs_deleted));
  END IF;
END $$;
"""


def upgrade() -> None:
    op.get_bind().connection.driver_connection.execute(UPGRADE)


def downgrade() -> None:
    raise NotImplementedError("되돌리지 않는다. 고칠 것은 새 마이그레이션으로 만든다")
