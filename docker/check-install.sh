#!/usr/bin/env bash
# 설치본을 새로 띄워 처음부터 끝까지 점검하고 지운다 (볼륨 포함). 이름과 포트가 달라 실제 설치본과 겹치지 않는다.
#   docker/check-install.sh        krpii-admin에서 uv sync --group e2e 를 먼저 한다
set -euo pipefail
cd "$(dirname "$0")/.."
export KRPII_ADMIN_PORT=${KRPII_ADMIN_PORT:-18000} KRPII_GATEWAY_PORT=${KRPII_GATEWAY_PORT:-18787}
KRPII_SECRETS_PATH=$(mktemp -d)
export KRPII_SECRETS_PATH
dc() { docker compose -p krpii-check -f compose.yaml -f docker/compose.test.yaml "$@"; }
finish() {
  code=$?
  [ $code = 0 ] || dc logs --tail 40
  dc down -v --remove-orphans >/dev/null 2>&1
  rm -rf "$KRPII_SECRETS_PATH"
  exit $code
}
trap finish EXIT
fail() { echo "실패: $*" >&2; exit 1; }

start=$SECONDS
./init-secrets.sh < /dev/null
printf 'sk-test' > "$KRPII_SECRETS_PATH/openai_api_key"
dc up -d --build --wait --quiet-pull
echo "설치 $((SECONDS - start))초"
password=$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')
echo "$password" | dc exec -T admin python -m app.create_admin root@example.com

# 내부 API와 DB는 호스트에서 닿지 않는다
[ -z "$(dc port internal 8001 2>/dev/null | grep -v ':0$' || true)" ] || fail "내부 API 포트가 열려 있음"
[ -z "$(dc port db 5432 2>/dev/null | grep -v ':0$' || true)" ] || fail "DB 포트가 열려 있음"
# 게이트웨이는 DB에, 관리 화면은 내부 API에 닿지 않는다
dc exec -T gateway node -e 'require("node:dns").lookup("db", (e) => process.exit(e ? 0 : 1))' || fail "게이트웨이가 DB를 찾음"
dc exec -T admin python -c 'import os; assert sorted(os.listdir("/run/secrets")) == ["db_app_password"]' || fail "관리 화면에 필요 없는 시크릿이 있음"
for s in admin internal retention gateway; do
  [ "$(dc exec -T $s id -u)" != 0 ] || fail "$s 가 root로 실행됨"
done
dc logs retention | grep -q '보존 기간이 지난 기록 삭제' || fail "삭제 작업이 돌지 않음"

(cd krpii-admin && KRPII_E2E_ADMIN=http://localhost:$KRPII_ADMIN_PORT KRPII_E2E_GATEWAY=http://localhost:$KRPII_GATEWAY_PORT \
  KRPII_E2E_LOGIN="root@example.com:$password" uv run pytest -q -s integration/test_browser.py)
echo "브라우저 점검까지 $((SECONDS - start))초"

# 주소에 든 개인정보도 로그에 남지 않아야 한다 (아래에서 찾는다)
for url in "localhost:$KRPII_GATEWAY_PORT/v1/800101-1000008" "localhost:$KRPII_ADMIN_PORT/teams/hong@example.com"; do curl -s -o /dev/null "http://$url"; done

# 다시 만들어도 데이터가 남고, 로그에 개인정보와 비밀값이 없다
before=$(dc exec -T db psql -U postgres -d krpii -Atc 'SELECT count(*) FROM request_logs')
dc up -d --force-recreate --wait
[ "$before" -gt 0 ] && [ "$(dc exec -T db psql -U postgres -d krpii -Atc 'SELECT count(*) FROM request_logs')" = "$before" ] || fail "다시 만든 뒤 기록이 달라짐"
logs=$(dc logs --no-color)
for value in 800101-1000008 hong@example.com "$password" sk-test $(cat "$KRPII_SECRETS_PATH"/db_*_password "$KRPII_SECRETS_PATH/internal_service_key" | fold -w 64); do
  ! grep -qF -- "$value" <<< "$logs" || fail "컨테이너 로그에 비밀값이나 개인정보가 있음"
done
echo "설치본 점검 통과 ($((SECONDS - start))초)"
