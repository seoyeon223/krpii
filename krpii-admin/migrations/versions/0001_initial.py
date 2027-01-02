"""처음 스키마: 사용자, 세션, 팀, 정책, 가상키, 기록, 설정

계정 세 개로 권한을 나눈다 (scripts/setup_db.py가 만든다).
  krpii_owner      마이그레이션만. 테이블 주인
  krpii_app        관리자 서비스. 기록은 추가와 조회만 된다
  krpii_retention  보존 기간이 지난 기록을 지우는 함수만 실행한다

기록 테이블로 들어가는 외래 키에 CASCADE나 SET NULL을 쓰지 않는다. 그 동작은 테이블 주인 권한으로 실행되므로
krpii_app이 부모 행을 지우거나 바꿔서 기록을 고칠 수 있게 된다.
"""

from alembic import op

revision = "0001"
down_revision = None

UPGRADE = r"""
CREATE TABLE teams (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX teams_name_key ON teams (lower(name));

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL CHECK (email LIKE '%_@_%' AND length(email) <= 254),
  -- 해시가 아닌 값이 실수로 들어오지 않게 형식을 확인한다
  password_hash  text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  role           text NOT NULL CHECK (role IN ('admin', 'team_manager', 'auditor')),
  team_id        uuid REFERENCES teams (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- 기록이 사용자를 가리키므로 지우지 않고 막는다
  disabled_at    timestamptz,
  -- 팀 관리자만 팀에 묶인다. 관리자와 감사자는 전체를 본다
  CONSTRAINT users_team_matches_role CHECK ((role = 'team_manager') = (team_id IS NOT NULL))
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));
CREATE INDEX users_team_id_idx ON users (team_id);

CREATE TABLE sessions (
  token_hash  text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id     uuid NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

CREATE TABLE policies (
  team_id     uuid NOT NULL REFERENCES teams (id),
  -- 게이트웨이가 내는 유형 이름. 오타가 난 정책이 조용히 무시되지 않게 목록으로 막는다
  -- (tests/test_schema.py가 탐지 코드와 같은지 확인한다)
  pii_type    text NOT NULL CONSTRAINT policies_pii_type_check CHECK (pii_type IN (
    'RRN', 'ARN', 'DRIVER_LICENSE', 'BRN', 'CRN', 'PASSPORT', 'PHONE_MOBILE', 'PHONE_LANDLINE',
    'CREDIT_CARD', 'BANK_ACCOUNT', 'EMAIL', 'IPV4', 'IPV6', 'HEALTH_INSURANCE', 'POSTAL_CODE',
    'PERSON', 'ADDRESS', 'ORGANIZATION', 'PATIENT_ID', 'PRESCRIPTION_ID', 'CLINICAL_TRIAL_ID',
    'LOAN_NUMBER', 'CRYPTO_WALLET', 'DIAGNOSIS_CODE')),
  action      text NOT NULL CHECK (action IN ('allow', 'mask', 'block')),
  version     integer NOT NULL DEFAULT 1,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  PRIMARY KEY (team_id, pii_type)
);

-- 행이 없는 유형은 마스킹한다. 그래서 기본값이 차단인 유형은 팀을 만들 때 행을 넣는다
CREATE FUNCTION teams_add_default_policies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.policies (team_id, pii_type, action)
  VALUES (NEW.id, 'RRN', 'block'), (NEW.id, 'ARN', 'block'), (NEW.id, 'CREDIT_CARD', 'block');
  RETURN NULL;
END $$;
CREATE TRIGGER teams_add_default_policies AFTER INSERT ON teams
  FOR EACH ROW EXECUTE FUNCTION teams_add_default_policies();

CREATE FUNCTION policies_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER policies_bump_version BEFORE UPDATE ON policies
  FOR EACH ROW EXECUTE FUNCTION policies_bump_version();

CREATE TABLE virtual_keys (
  -- 기록에 남는 식별자. 원본 키(kp_...)가 아니다
  id              text PRIMARY KEY CHECK (id ~ '^vk_[0-9a-f]{32}$'),
  key_hash        text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  team_id         uuid NOT NULL REFERENCES teams (id),
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  upstream        text NOT NULL CHECK (upstream IN ('openai', 'anthropic', 'gemini')),
  detection_mode  text NOT NULL DEFAULT 'fast' CHECK (detection_mode IN ('fast', 'balanced')),
  ner_fail_open   boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES users (id),
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  UNIQUE (id, team_id)
);
CREATE INDEX virtual_keys_team_id_idx ON virtual_keys (team_id);

CREATE TABLE request_logs (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- 게이트웨이가 같은 기록을 다시 보내도 한 번만 남는다
  request_id      uuid NOT NULL UNIQUE,
  occurred_at     timestamptz NOT NULL,
  -- 보존 기간의 기준. 앱이 정할 수 없다
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  team_id         uuid NOT NULL,
  virtual_key_id  text NOT NULL,
  upstream        text NOT NULL CHECK (upstream IN ('openai', 'anthropic', 'gemini')),
  -- 아래 네 열은 글이 들어갈 수 없는 형식만 받는다 (개인정보 원문이 남지 않게)
  model           text CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$'),
  pii_counts      jsonb NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(pii_counts) = 'object'
    AND NOT jsonb_path_exists(pii_counts, '$.keyvalue() ? (!(@.key like_regex "^[A-Z][A-Z0-9_]{1,39}$"))')
    AND NOT jsonb_path_exists(pii_counts, '$.keyvalue() ? (@.value.type() != "number")')
    AND NOT jsonb_path_exists(pii_counts, '$.keyvalue() ? (@.value < 1 || @.value > 1000000)')),
  status          integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  blocked_reason  text CHECK (blocked_reason ~ '^[a-z][a-z_]{0,59}$'),
  latency_ms      integer NOT NULL CHECK (latency_ms >= 0),
  tokens_in       integer CHECK (tokens_in >= 0),
  tokens_out      integer CHECK (tokens_out >= 0),
  -- 기록의 팀은 그 키의 팀이어야 한다
  FOREIGN KEY (virtual_key_id, team_id) REFERENCES virtual_keys (id, team_id)
);
CREATE INDEX request_logs_team_idx ON request_logs (team_id, recorded_at DESC);
CREATE INDEX request_logs_recorded_at_idx ON request_logs (recorded_at);

CREATE TABLE admin_logs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  -- NULL: 사람이 아닌 작업 (첫 관리자 생성 등)
  user_id      uuid REFERENCES users (id),
  -- 팀 관리자가 자기 팀 기록만 보도록. NULL: 특정 팀과 무관한 작업
  team_id      uuid REFERENCES teams (id),
  action       text NOT NULL CHECK (action ~ '^[a-z][a-z_.]{0,59}$'),
  target_type  text NOT NULL CHECK (target_type ~ '^[a-z][a-z_]{0,39}$'),
  target_id    text,
  before       jsonb,
  after        jsonb,
  -- 비밀값의 해시를 지울 수 없는 기록에 남기지 않는다
  CHECK (NOT coalesce(before ?| ARRAY['password_hash', 'key_hash', 'token_hash'], false)),
  CHECK (NOT coalesce(after ?| ARRAY['password_hash', 'key_hash', 'token_hash'], false))
);
CREATE INDEX admin_logs_team_idx ON admin_logs (team_id, recorded_at DESC);
CREATE INDEX admin_logs_recorded_at_idx ON admin_logs (recorded_at);

CREATE TABLE settings (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- 하한이 없으면 앱이 기간을 0으로 바꿔 기록을 모두 지울 수 있다
  retention_days  integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 30 AND 3650)
);
INSERT INTO settings DEFAULT VALUES;

-- 기간을 인자로 받지 않는다. krpii_retention이 할 수 있는 일은 이 함수 실행뿐이다
CREATE FUNCTION purge_expired_logs(OUT request_logs_deleted bigint, OUT admin_logs_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cutoff timestamptz;
BEGIN
  SELECT now() - make_interval(days => s.retention_days) INTO STRICT cutoff FROM public.settings s;
  DELETE FROM public.request_logs WHERE recorded_at < cutoff;
  GET DIAGNOSTICS request_logs_deleted = ROW_COUNT;
  DELETE FROM public.admin_logs WHERE recorded_at < cutoff;
  GET DIAGNOSTICS admin_logs_deleted = ROW_COUNT;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO krpii_app, krpii_retention;
GRANT EXECUTE ON FUNCTION purge_expired_logs() TO krpii_retention;

GRANT SELECT ON teams, users, sessions, policies, virtual_keys, request_logs, admin_logs, settings TO krpii_app;
GRANT INSERT ON teams, users, sessions, policies, virtual_keys TO krpii_app;
GRANT DELETE ON sessions TO krpii_app;
GRANT UPDATE (name, status) ON teams TO krpii_app;
GRANT UPDATE (email, password_hash, role, team_id, disabled_at) ON users TO krpii_app;
GRANT UPDATE (expires_at) ON sessions TO krpii_app;
GRANT UPDATE (action, updated_by) ON policies TO krpii_app;
-- 키의 해시, 팀, 제공자는 바꿀 수 없다. 바꾸려면 새로 발급한다
GRANT UPDATE (name, detection_mode, ner_fail_open, last_used_at, revoked_at) ON virtual_keys TO krpii_app;
GRANT UPDATE (retention_days) ON settings TO krpii_app;
-- 기록: 추가와 조회만. id와 recorded_at은 DB가 정한다
GRANT INSERT (request_id, occurred_at, team_id, virtual_key_id, upstream, model, pii_counts, status,
              blocked_reason, latency_ms, tokens_in, tokens_out) ON request_logs TO krpii_app;
GRANT INSERT (user_id, team_id, action, target_type, target_id, before, after) ON admin_logs TO krpii_app;
"""


def upgrade() -> None:
    # 드라이버로 바로 보낸다. SQLAlchemy를 거치면 ':'나 '%'를 매개변수로 읽는다 (같은 연결이라 트랜잭션도 같다)
    op.get_bind().connection.driver_connection.execute(UPGRADE)


def downgrade() -> None:
    raise NotImplementedError("되돌리면 기록이 지워진다. 고칠 것은 새 마이그레이션으로 만든다")
