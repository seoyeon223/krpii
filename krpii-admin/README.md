# krpii-admin

설치형 KrPII Gateway의 관리자 서비스. 지금은 **DB 스키마와 마이그레이션만** 있다 (로그인, API, 화면은 아직 없다).

## 준비

[uv](https://docs.astral.sh/uv/)와 PostgreSQL 18이 필요하다. 로컬에서는 Docker로 띄운다.

```bash
cd krpii-admin
uv sync
docker run -d --name krpii-db -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=dev postgres:18

# DB 계정 비밀번호 (secrets/는 .gitignore에 있다)
mkdir -p secrets && chmod 700 secrets
for r in owner app retention; do (umask 077; openssl rand -hex 24 > secrets/db_${r}_password); done

# 1) 계정과 데이터베이스 (슈퍼유저)   2) 테이블 (krpii_owner)
KRPII_SUPERUSER_DATABASE_URL=postgresql://postgres:dev@127.0.0.1/postgres KRPII_SECRETS_DIR=secrets \
  uv run python scripts/setup_db.py
KRPII_MIGRATION_DATABASE_URL="postgresql://krpii_owner:$(cat secrets/db_owner_password)@127.0.0.1/krpii" \
  uv run alembic upgrade head
```

둘 다 여러 번 실행해도 된다.

## 계정

| 계정 | 쓰는 곳 | 기록(`request_logs`, `admin_logs`)에 할 수 있는 일 |
|---|---|---|
| `krpii_owner` | 마이그레이션 | 전부 (테이블 주인). 서비스에는 넣지 않는다 |
| `krpii_app` | 관리자 서비스 | 추가와 조회만. 기록 시각(`recorded_at`)도 정할 수 없다 |
| `krpii_retention` | 보존 기간 작업 | `SELECT * FROM purge_expired_logs()` 실행만 |

막지 못하는 것: DB 슈퍼유저와 `krpii_owner`는 기록을 고칠 수 있다. 앱 계정을 얻은 공격자는 가짜 기록을 **추가**할 수 있고, 보존 기간을 30일까지 줄일 수 있다.

## 테이블

| 테이블 | 내용 |
|---|---|
| `teams`, `users`, `sessions` | 팀, 사람 계정(관리자·팀 관리자·감사자), 로그인 세션(해시만) |
| `policies` | 팀과 유형별 `allow`·`mask`·`block`. 행이 없으면 마스킹. 팀을 만들면 주민·외국인·카드번호 차단이 자동으로 들어간다. 고칠 때마다 `version`이 오른다 |
| `virtual_keys` | 키 해시, 제공자, 탐지 모드, 마지막 사용·폐기 시각. 해시·팀·제공자는 바꿀 수 없다 |
| `request_logs` | 요청 기록. 글이 들어갈 수 없는 형식만 받는다 |
| `admin_logs` | 누가 무엇을 어떻게 바꿨는지 (변경 전후 값) |
| `settings` | 보존 기간 (기본 90일, 30일 이상) |

기록이 가리키는 팀·사용자·키는 지우지 않고 `archived`, `disabled_at`, `revoked_at`으로 막는다.

## 테스트

실제 PostgreSQL에서 돈다. **버려도 되는 서버**의 슈퍼유저 주소를 준다 (`krpii_*` 계정의 비밀번호를 바꾼다).

```bash
KRPII_TEST_DATABASE_URL=postgresql://postgres:dev@127.0.0.1/postgres uv run pytest
```

테스트 뒤에 로컬 DB를 계속 쓰려면 `setup_db.py`를 다시 실행해 비밀번호를 맞춘다.
