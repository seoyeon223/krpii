# krpii-admin

설치형 KrPII Gateway의 관리자 서비스. 로그인, 역할, 팀·사용자·정책·가상키·기록 API가 있다. 게이트웨이는 정책을 받아 가고 요청 기록을 보낸다. 관리 화면도 이 서비스가 그린다(Jinja, HTMX). 한 번에 띄우려면 [Docker Compose](../README.md#내-서버에-설치-docker)를 쓴다. 아래는 직접 띄우는 방법이다.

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
  uv run python -m scripts.setup_db
KRPII_MIGRATION_DATABASE_URL="postgresql://krpii_owner:$(cat secrets/db_owner_password)@127.0.0.1/krpii" \
  uv run alembic upgrade head
```

둘 다 여러 번 실행해도 된다.

## 실행

```bash
export KRPII_SECRETS_DIR=secrets
uv run python -m app.create_admin admin@example.com     # 첫 관리자. 비밀번호를 물어본다
KRPII_COOKIE_SECURE=false uv run uvicorn --factory app.main:create_app --port 8000
```

게이트웨이용 내부 API는 **다른 포트에 따로** 띄운다. 외부에 열지 않는다.

```bash
(umask 077; openssl rand -hex 32 > secrets/internal_service_key)   # 게이트웨이에도 같은 파일을 준다
uv run uvicorn --factory app.internal:create_app --port 8001
```

보존 기간이 지난 기록을 지우는 작업도 따로 띄운다. 다른 DB 계정(`krpii_retention`)을 쓴다.

```bash
uv run python -m app.retention --every 24    # 24시간마다. --every를 빼면 한 번만 (cron용, 실패하면 종료 코드 1)
```

띄우지 않으면 기록이 계속 쌓인다.

게이트웨이 쪽 설정은 [SETUP.md](../SETUP.md#관리자-서비스와-연결).

| 환경 변수 | 기본값 | 설명 |
|---|---|---|
| `KRPII_DATABASE_URL` | `postgresql://krpii_app@127.0.0.1/krpii` | `krpii_app` 계정. 기록을 고칠 수 있는 계정이면 시작하지 않는다 |
| `KRPII_RETENTION_DATABASE_URL` | `postgresql://krpii_retention@127.0.0.1/krpii` | 삭제 작업용 |
| `KRPII_SECRETS_DIR` | `/run/secrets` | `db_app_password`, `db_retention_password`, `internal_service_key` 파일이 있는 곳 |
| `KRPII_COOKIE_SECURE` | `true` | HTTPS 없이 쓸 때만 `false`. 끄면 세션 쿠키가 평문으로 오간다 |
| `KRPII_SESSION_HOURS` | `12` | 로그인 유지 시간 |

프록시 뒤에 둘 때는 uvicorn에 `--proxy-headers --forwarded-allow-ips <프록시 주소>`를 준다. 빠뜨리면 모든 사용자가 같은 IP로 보여 로그인 시도 제한을 함께 쓴다.

## 로그인과 역할

| API | 관리자 | 팀 관리자 | 감사자 |
|---|---|---|---|
| `GET /api/teams`, `/api/teams/{id}`, `/api/users` | 전체 | 자기 팀 | 전체 |
| `POST /api/teams`, `PATCH /api/teams/{id}` | O | 403 | 403 |
| `GET /api/teams/{id}/policies`, `/keys` | 전체 | 자기 팀 | 전체 |
| `PUT /api/teams/{id}/policies/{유형}` | O | 자기 팀 | 403 |
| `POST /api/teams/{id}/keys`, `/keys/{키}/revoke` | O | 자기 팀 | 403 |
| `GET /api/logs/requests`, `/api/logs/changes` | 전체 | 자기 팀 | 전체 |
| `GET /api/summary` | 전체 | 자기 팀 | 전체 |
| `GET /api/settings` | O | O | O |
| `PATCH /api/settings` | O | 403 | 403 |
| `POST /api/users`, `PATCH /api/users/{id}` | O | 403 | 403 |
| `POST /api/auth/login`, `logout`, `password`, `GET /api/auth/me` | O | O | O |

- 다른 팀의 데이터는 403이 아니라 404. 있는지도 알려주지 않는다.
- 로그인하면 `HttpOnly`, `SameSite=Strict` 쿠키와 `csrf_token`을 준다. GET이 아닌 요청은 `X-CSRF-Token` 헤더가 필요하다.
- 비밀번호는 Argon2id, 세션은 해시만 저장한다. 계정을 막거나 비밀번호를 재설정하면 세션이 바로 끝난다.
- 시도 제한(15분): 이메일과 IP 조합 5회, IP 30회, 이메일 50회.
- 모든 변경과 로그인은 `admin_logs`에 같은 트랜잭션으로 남는다.
- 마지막 관리자는 막거나 역할을 바꿀 수 없다.

## 정책

- `block`: 그 유형이 하나라도 있으면 요청 전체를 막는다. `mask`: 그 값을 가린다(기본값). `allow`: 그 값만 그대로 보낸다.
- 같은 자리를 두 유형이 가리키면 강한 쪽(`block` > `mask` > `allow`)을 따른다.
- `needs_balanced`가 `true`인 유형(이름, 주소 등)은 탐지 모드가 `balanced`인 키에서만 적용된다. `fast` 키는 이 유형을 **찾지 못하므로 `block`이어도 그대로 나간다.**
- 정책은 탐지기가 정한 유형을 따른다. 탐지기가 놓치거나 다른 유형으로 본 값에는 그 정책이 적용되지 않는다.
- 변경과 키 폐기는 게이트웨이에 약 10초(최대 30초) 안에 반영된다. 5분 넘게 끊기면 게이트웨이가 모든 요청을 막는다.

## 기록

- `GET /api/logs/requests`: 시각, 팀, 키, 모델, 유형별 건수, 결과, 지연 시간. 조건은 `team_id`, `key_id`, `model`(일부만 맞아도 됨), `pii_type`, `outcome`(`ok`·`blocked`·`error`), `since`·`until`(시간대 필수).
- `GET /api/logs/changes`: 누가 무엇을 어떻게 바꿨는지. 조건은 `team_id`, `user_id`, `action`, `since`·`until`.
- 최신순으로 `limit`개(기본 50, 최대 200)씩 준다. 응답의 `next`를 `before`로 넘기면 다음 쪽이다.
- 요청 기록은 보통 1초 안에 보인다. 기록하지 않는 요청은 [SECURITY.md](../SECURITY.md#무엇이-어디에-얼마나-남는가) 참고.
- `PATCH /api/settings`의 `retention_days`(30~3650)로 보존 기간을 바꾼다. 줄이면 다음 삭제 작업 때 그만큼 지워진다.

## 화면

- `app/pages.py`는 `app/routes/`의 API 함수를 그대로 부른다. 권한과 규칙은 API에만 있다.
- 외부 파일을 받지 않는다. 글꼴은 시스템 글꼴, htmx는 `app/static/`에 둔 사본이다. CSP가 인라인 스크립트와 스타일을 막으므로 템플릿에 `onclick`이나 `style=`을 쓰면 동작하지 않는다.
- 시각은 한국 시간으로 보여준다.

API나 화면을 추가하면 `tests/test_api.py`의 역할 표에도 넣어야 한다. 빠뜨리면 테스트가 실패한다.

## 계정

| 계정 | 쓰는 곳 | 기록(`request_logs`, `admin_logs`)에 할 수 있는 일 |
|---|---|---|
| `krpii_owner` | 마이그레이션 | 전부 (테이블 주인). 서비스에는 넣지 않는다 |
| `krpii_app` | 관리자 서비스 | 추가와 조회만. 기록 시각(`recorded_at`)도 정할 수 없다 |
| `krpii_retention` | 보존 기간 작업 | `SELECT * FROM purge_expired_logs()` 실행만. 지운 건수가 `admin_logs`에 남는다 |

막지 못하는 것: DB 슈퍼유저와 `krpii_owner`는 기록을 고칠 수 있다. 앱 계정을 얻은 공격자는 가짜 기록을 **추가**할 수 있고, 보존 기간을 30일까지 줄일 수 있다.

## 테이블

| 테이블 | 내용 |
|---|---|
| `teams`, `users`, `sessions` | 팀, 사람 계정(관리자·팀 관리자·감사자), 로그인 세션(해시만) |
| `policies` | 팀과 유형별 `allow`·`mask`·`block`. 행이 없으면 마스킹. 팀을 만들면 주민·외국인·카드번호 차단이 자동으로 들어간다. 고칠 때마다 `version`이 오른다 |
| `virtual_keys` | 키 해시, 제공자, 탐지 모드, 마지막 사용·폐기 시각. 해시·팀·제공자는 바꿀 수 없다 |
| `request_logs` | 요청 기록. 글이 들어갈 수 없는 형식만 받는다 |
| `admin_logs` | 누가 무엇을 어떻게 바꿨는지 (변경 전후 값) |
| `login_attempts` | 로그인 시도 (이메일은 해시) |
| `settings` | 보존 기간 (기본 90일, 30일 이상) |

기록이 가리키는 팀·사용자·키는 지우지 않고 `archived`, `disabled_at`, `revoked_at`으로 막는다.

## 테스트

실제 PostgreSQL에서 돈다. **버려도 되는 서버**의 슈퍼유저 주소를 준다 (`krpii_*` 계정의 비밀번호를 바꾼다).

```bash
KRPII_TEST_DATABASE_URL=postgresql://postgres:dev@127.0.0.1/postgres uv run pytest
```

게이트웨이와 함께 띄우는 연동 테스트는 `krpii-gateway`에서 `npm run build:wasm && npm run build:node`를 한 뒤 `uv run pytest integration`. `uv sync --group e2e`를 하면 Chrome으로 화면을 조작하는 테스트와 공격 시도 테스트(`test_attack.py`)도 함께 돈다.

테스트 뒤에 로컬 DB를 계속 쓰려면 `setup_db.py`를 다시 실행해 비밀번호를 맞춘다.
