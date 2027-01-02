"""로그인 시도 제한

이메일은 해시로만 둔다. 사람들은 이메일 칸에 비밀번호를 잘못 넣기도 한다.
"""

from alembic import op

revision = "0002"
down_revision = "0001"

UPGRADE = r"""
CREATE TABLE login_attempts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempted_at  timestamptz NOT NULL DEFAULT now(),
  email_hash    text NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  ip            text NOT NULL CHECK (length(ip) <= 64)
);
CREATE INDEX login_attempts_email_idx ON login_attempts (email_hash, attempted_at);
CREATE INDEX login_attempts_ip_idx ON login_attempts (ip, attempted_at);
CREATE INDEX login_attempts_attempted_at_idx ON login_attempts (attempted_at);

GRANT SELECT, DELETE ON login_attempts TO krpii_app;
GRANT INSERT (email_hash, ip) ON login_attempts TO krpii_app;
"""


def upgrade() -> None:
    op.get_bind().connection.driver_connection.execute(UPGRADE)


def downgrade() -> None:
    raise NotImplementedError("되돌리지 않는다. 고칠 것은 새 마이그레이션으로 만든다")
