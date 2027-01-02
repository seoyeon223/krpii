#!/usr/bin/env bash
# 설치에 필요한 비밀값을 secrets/에 만든다. 이미 있는 파일은 바꾸지 않는다.
#   ./init-secrets.sh            LLM 키를 물어본다 (Enter를 누르면 건너뜀)
set -euo pipefail
dir=${KRPII_SECRETS_PATH:-"$(cd "$(dirname "$0")" && pwd)/secrets"}
# 디렉터리를 잠가 다른 계정이 들어오지 못하게 한다.
# 파일 자체는 컨테이너 안의 다른 사용자 번호도 읽어야 하므로 읽기를 연다.
mkdir -p "$dir" && chmod 700 "$dir"

for name in db_superuser_password db_owner_password db_app_password db_retention_password internal_service_key; do
  if [ ! -s "$dir/$name" ]; then
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$dir/$name"
  fi
done
for name in openai anthropic gemini; do
  file="$dir/${name}_api_key"
  if [ ! -s "$file" ]; then
    key=''
    while [ -t 0 ]; do
      read -rsp "$name API 키 (없으면 Enter): " key && echo
      # 터미널이 붙여넣기 앞뒤에 붙이는 표시를 뗀다
      key=${key//$'\e[200~'/}; key=${key//$'\e[201~'/}
      # 명령어 여러 줄을 한꺼번에 붙여넣으면 다음 명령이 키로 들어온다
      if ! printf '%s' "$key" | LC_ALL=C grep -q '[^!-~]'; then break; fi
      echo "API 키에 쓸 수 없는 글자(공백, 한글 등)가 있습니다. 키만 다시 붙여넣어 주세요." >&2
      key=''
    done
    printf '%s' "$key" > "$file"
  fi
done
chmod 644 "$dir"/*
echo "준비됨: $dir"
