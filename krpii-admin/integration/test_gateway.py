"""관리자 서비스와 게이트웨이를 실제 프로세스로 띄워 연동을 확인한다 (목 LLM).

  (cd ../krpii-gateway && npm run build:wasm && npm run build:node)
  KRPII_TEST_DATABASE_URL=... uv run pytest integration
"""

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

import psycopg
import pytest

ROOT = Path(__file__).parent.parent
GATEWAY = ROOT.parent / "krpii-gateway"
RRN, EMAIL = "800101-1000008", "hong@example.com"
PASSWORD = "integration password"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def call(url, body=None, method=None, **headers):
    req = Request(url, None if body is None else json.dumps(body).encode(), {"Content-Type": "application/json", **headers}, method=method)
    try:
        with urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read() or "null"), r.headers
    except HTTPError as e:
        return e.code, json.loads(e.read() or "null"), e.headers


def wait(check, seconds):
    """조건이 맞을 때까지 기다리고 걸린 시간을 돌려준다."""
    start = time.monotonic()
    while time.monotonic() - start < seconds:
        if check():
            return time.monotonic() - start
        time.sleep(0.1)
    pytest.fail(f"{seconds}초 안에 반영되지 않음")


def up(url):
    try:
        return call(f"{url}/health")[0] == 200
    except OSError:
        return False


class Stack:
    def __init__(self, db, tmp):
        self.tmp, self.procs, self.sent = tmp, {}, []
        (tmp / "db_app_password").write_text(db.passwords["app"])
        (tmp / "internal_service_key").write_text("k" * 48)
        (tmp / "openai_api_key").write_text("sk-real")
        self.env = {"PATH": os.environ["PATH"], "KRPII_SECRETS_DIR": str(tmp), "KRPII_DATABASE_URL": db.url("app"), "KRPII_COOKIE_SECURE": "false"}
        self.admin, self.internal, self.gateway = (f"http://127.0.0.1:{free_port()}" for _ in range(3))
        sent = self.sent

        class Llm(BaseHTTPRequestHandler):
            def do_POST(self):
                sent.append(self.rfile.read(int(self.headers["content-length"])).decode())
                # BROKEN: 받은 본문을 JSON이 아닌 채로 돌려준다. REFUSE: 본문을 담은 오류를 준다
                out = ("x" + sent[-1]).encode() if "BROKEN" in sent[-1] else sent[-1].encode() if "REFUSE" in sent[-1] else b'{"choices":[]}'
                self.send_response(400 if "REFUSE" in sent[-1] else 200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *_):
                pass

        self.llm = ThreadingHTTPServer(("127.0.0.1", 0), Llm)
        threading.Thread(target=self.llm.serve_forever, daemon=True).start()

    def spawn(self, name, args, cwd, env):
        log = open(self.tmp / f"{name}.log", "a")
        self.procs[name] = subprocess.Popen(args, cwd=cwd, env=env, stdout=log, stderr=log)

    def start_uvicorn(self, name, factory, url):
        self.spawn(name, [sys.executable, "-m", "uvicorn", "--factory", factory, "--port", url.rsplit(":", 1)[1]], ROOT, self.env)
        wait(lambda: up(url), 20)

    def start_internal(self):
        self.start_uvicorn("internal", "app.internal:create_app", self.internal)

    def start_gateway(self, **extra):
        # OpenAI로 가는 요청만 목 서버로 돌린다. 관리자 서비스 호출은 그대로 나간다
        preload = quote(f"const real = fetch; globalThis.fetch = (u, i) => String(u).startsWith('https://') ? real('http://127.0.0.1:{self.llm.server_port}/', i) : real(u, i);")
        self.spawn("gateway", ["node", "--import", f"data:text/javascript,{preload}", "dist/server.js"], GATEWAY, {
            "PATH": os.environ["PATH"], "PORT": self.gateway.rsplit(":", 1)[1], "KRPII_ADMIN_URL": self.internal, "KRPII_NER_THREADS": "1",
            "KRPII_SECRETS_DIR": str(self.tmp), "KRPII_DATA_DIR": str(self.tmp), "KRPII_RATE_LIMIT_PER_MINUTE": "100000", **extra})
        wait(lambda: up(self.gateway), 20)

    def logs(self, **params):
        return self.api("GET", f"/api/logs/requests?{urlencode({'limit': 200, **params})}")[1]["items"]

    def stop(self, name, sig=signal.SIGTERM):
        p = self.procs.pop(name)
        p.send_signal(sig)
        p.wait(15)

    def close(self):
        for name in list(self.procs):
            self.procs.pop(name).kill()
        self.llm.shutdown()

    def login(self):
        subprocess.run([sys.executable, "-m", "app.create_admin", "root@example.com"], cwd=ROOT, env=self.env, input=PASSWORD + "\n", text=True, check=True)
        status, me, headers = call(f"{self.admin}/api/auth/login", {"email": "root@example.com", "password": PASSWORD})
        assert status == 200
        auth = {"Cookie": headers["set-cookie"].split(";")[0], "X-CSRF-Token": me["csrf_token"]}
        self.api = lambda method, path, body=None: call(f"{self.admin}{path}", body, method, **auth)

    def ask(self, key, text):
        return self.send(key, {"messages": [{"role": "user", "content": text}]})

    def send(self, key, body):
        self.sent.clear()
        status, body, _ = call(f"{self.gateway}/v1/chat/completions", {"model": "m", **body}, Authorization=f"Bearer {key}")
        return status, (body.get("error") or {}).get("type")


@pytest.fixture(scope="module")
def stack(db, tmp_path_factory):
    if not (GATEWAY / "dist/server.js").exists():
        pytest.fail("먼저 krpii-gateway에서 npm run build:node")
    s = Stack(db, tmp_path_factory.mktemp("stack"))
    try:
        s.start_internal()
        s.start_uvicorn("admin", "app.main:create_app", s.admin)
        s.login()
        s.start_gateway()
        yield s
    finally:
        s.close()


def test_policy_change_key_issue_and_revoke_reach_the_gateway(stack):
    """기본 설정(10초 주기)으로 30초 안에 반영된다."""
    _, team, _ = stack.api("POST", "/api/teams", {"name": "개발팀"})
    base = f"/api/teams/{team['id']}"
    _, key, _ = stack.api("POST", f"{base}/keys", {"name": "k", "upstream": "openai"})
    _, old, _ = stack.api("POST", f"{base}/keys", {"name": "폐기할 키", "upstream": "openai"})
    k = key["key"]
    issued = wait(lambda: stack.ask(k, "hi")[0] == 200, 30)

    # 기본 정책: 주민번호 차단, 이메일 마스킹
    assert stack.ask(k, RRN) == (403, "krpii_blocked") and stack.sent == []
    assert stack.ask(old["key"], "hi")[0] == 200
    assert stack.ask(k, EMAIL)[0] == 200 and "${EMAIL_001}" in stack.sent[0] and EMAIL not in stack.sent[0]

    # 함께 바꾼다: 키 폐기, 주민번호 차단 → 마스킹, 이메일 마스킹 → 허용
    start = time.monotonic()
    stack.api("POST", f"{base}/keys/{old['id']}/revoke")
    stack.api("PUT", f"{base}/policies/RRN", {"action": "mask"})
    stack.api("PUT", f"{base}/policies/EMAIL", {"action": "allow"})
    wait(lambda: stack.ask(k, f"{RRN} {EMAIL}")[0] == 200 and EMAIL in stack.sent[0], 30)
    changed = time.monotonic() - start
    assert "${RRN_001}" in stack.sent[0] and RRN not in stack.sent[0]

    wait(lambda: stack.ask(old["key"], "hi")[0] == 401, 30)
    revoked = time.monotonic() - start
    assert changed < 30 and revoked < 30
    print(f"\n반영 시간: 발급 {issued:.1f}초, 정책 {changed:.1f}초, 폐기 {revoked:.1f}초")


def test_gateway_blocks_when_admin_is_down_too_long(stack):
    _, team, _ = stack.api("POST", "/api/teams", {"name": "장애 시험"})
    _, key, _ = stack.api("POST", f"/api/teams/{team['id']}/keys", {"name": "k", "upstream": "openai"})
    k = key["key"]
    stack.stop("gateway")
    fast = {"KRPII_POLICY_POLL_SECONDS": "1", "KRPII_POLICY_MAX_STALE_SECONDS": "4"}
    stack.start_gateway(**fast)
    assert stack.ask(k, "hi")[0] == 200

    stack.stop("internal")
    assert stack.ask(k, RRN) == (403, "krpii_blocked")  # 잠깐은 저장한 정책으로
    wait(lambda: stack.ask(k, "hi") == (503, "policy_unavailable"), 10)
    assert stack.sent == []

    # 끊긴 채로 다시 시작해도 통과시키지 않는다
    stack.stop("gateway")
    stack.start_gateway(**fast)
    assert stack.ask(k, "hi") == (503, "policy_unavailable") and stack.sent == []

    stack.start_internal()
    wait(lambda: stack.ask(k, "hi")[0] == 200, 10)

    logs = "".join(p.read_text() for p in stack.tmp.glob("*.log"))
    for secret in (k, RRN, EMAIL, "k" * 48, "sk-real", PASSWORD):
        assert secret not in logs


def test_logs_survive_outage_and_kill(stack):
    """관리자 서비스가 멈춘 동안의 기록은 게이트웨이를 강제로 죽여도 남고, 돌아오면 한 번씩만 저장된다."""
    _, team, _ = stack.api("POST", "/api/teams", {"name": "기록 시험"})
    _, key, _ = stack.api("POST", f"/api/teams/{team['id']}/keys", {"name": "k", "upstream": "openai"})
    wait(lambda: stack.ask(key["key"], EMAIL)[0] == 200, 30)
    shown = wait(lambda: stack.logs(key_id=key["id"]), 10)
    stack.stop("internal")
    assert [stack.ask(key["key"], t)[0] for t in ("hi", EMAIL, RRN)] == [200, 200, 403]
    stack.stop("gateway", signal.SIGKILL)
    stack.start_internal()
    stack.start_gateway()
    wait(lambda: len(stack.logs(key_id=key["id"])) >= 4, 10)
    time.sleep(2)
    rows = stack.logs(key_id=key["id"])
    assert [(r["status"], r["blocked_reason"], r["pii_counts"]) for r in rows] == [
        (403, "policy_block", {"RRN": 1}), (200, None, {"EMAIL": 1}), (200, None, {}), (200, None, {"EMAIL": 1})]
    assert stack.api("GET", f"/api/teams/{team['id']}/keys")[1][0]["last_used_at"]
    print(f"\n요청이 기록 조회에 보이기까지 {shown:.1f}초")


SAMPLES = {  # 게이트웨이 tests/policy.test.ts와 같다
    "RRN": ("주민번호", "800101-1000008"), "ARN": ("외국인등록번호", "900101-5000003"), "DRIVER_LICENSE": ("운전면허", "11-22-333333-44"),
    "BRN": ("사업자번호", "220-81-83676"), "CRN": ("법인등록번호", "110111-0000010"), "PASSPORT": ("여권번호", "M12345678"),
    "PHONE_MOBILE": ("연락처", "010-1234-5678"), "PHONE_LANDLINE": ("전화", "02-1234-5678"), "CREDIT_CARD": ("카드", "4532-0151-1283-0366"),
    "BANK_ACCOUNT": ("국민은행 계좌번호", "123456-12-123456"), "EMAIL": ("메일", "hong@example.com"), "IPV4": ("서버", "192.168.10.25"),
    "HEALTH_INSURANCE": ("건강보험증번호", "12345678901"),
}
NAME, ADDRESS = "김민수", "서울특별시 강남구 테헤란로 152"


def test_no_original_text_in_database_or_logs(stack, db):
    """유형 × 동작 × 들어가는 자리로 보낸 뒤, 모든 테이블과 모든 로그 파일에서 원문을 찾는다."""
    _, team, _ = stack.api("POST", "/api/teams", {"name": "원문 검색 시험"})
    base = f"/api/teams/{team['id']}"
    modes = ["fast"] + (["balanced"] if (GATEWAY / "src/ner-model/model.bin").exists() else [])
    keys = {m: stack.api("POST", f"{base}/keys", {"name": m, "upstream": "openai", "detection_mode": m})[1] for m in modes}
    stack.stop("gateway")
    stack.start_gateway(KRPII_POLICY_POLL_SECONDS="1")

    sent, seen = 0, set()
    for action in ("allow", "mask", "block"):
        for t in SAMPLES:
            stack.api("PUT", f"{base}/policies/{t}", {"action": action})
        time.sleep(2.5)  # 정책 반영 (1초 주기)
        for t, (label, value) in SAMPLES.items():
            text = f"{label} {value} 확인"
            args = json.dumps({"q": text}, ensure_ascii=False)
            bodies = [
                {"messages": [{"role": "user", "content": text}]},
                {"messages": [{"role": "user", "content": text}], "stream": True},
                {"messages": [{"role": "assistant", "tool_calls": [{"id": "t", "type": "function", "function": {"name": "f", "arguments": args}}]}]},
                {"messages": [{"role": "user", "content": f"BROKEN {text}"}]},
                {"messages": [{"role": "user", "content": f"REFUSE {text}"}]},
                {"messages": [], "model": value},
            ]
            for i, body in enumerate(bodies):
                if i == 1:
                    send_stream(stack, keys["fast"]["key"], body)
                    status = None
                else:
                    status, _ = stack.send(keys["fast"]["key"], body)
                sent += 1
                if i < 5:
                    assert bool(stack.sent) == (action != "block"), (action, t, i)
                    if stack.sent:
                        assert (value in stack.sent[0]) == (action == "allow"), (action, t, i)
                if i == 3 and action != "block":
                    assert status == 500
            seen.add(t)
    if "balanced" in keys:
        status, _ = stack.ask(keys["balanced"]["key"], f"담당자 {NAME}, 배송지 {ADDRESS}")
        assert status == 200 and NAME not in stack.sent[0]
        sent += 1
    # 관리자 쪽에도 넣어 본다: 로그인 칸, 검색창, 모르는 필드
    for value in (RRN, EMAIL, NAME):
        call(f"{stack.admin}/api/auth/login", {"email": f"{value}@x.kr" if "@" not in value else value, "password": value})
        assert stack.api("GET", f"/api/logs/requests?{urlencode({'model': value + ' '})}")[0] == 422
        assert stack.api("POST", "/api/teams", {"name": "x", "memo": value})[0] == 422

    # 보낸 요청이 빠짐없이 기록됐다
    def count():
        with psycopg.connect(db.conninfo("owner")) as conn:
            return conn.execute("SELECT count(*) FROM request_logs WHERE team_id = %s", (team["id"],)).fetchone()[0]
    wait(lambda: count() >= sent, 15)
    assert count() == sent and seen == set(SAMPLES)

    with psycopg.connect(db.conninfo("owner")) as conn:
        tables = [r[0] for r in conn.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")]
        places = {f"테이블 {t}": "\n".join(r[0] for r in conn.execute(f'SELECT x::text FROM "{t}" x')) for t in tables}
    secrets = {"db_app_password", "internal_service_key", "openai_api_key"}
    for p in stack.tmp.rglob("*"):
        if p.is_file() and p.name not in secrets:
            places[f"파일 {p.name}"] = p.read_text()
    assert "원문 검색 시험" in places["테이블 teams"] and "POST /v1/chat/completions" in places["파일 gateway.log"]  # 검색이 되는지 확인
    values = [v for _, v in SAMPLES.values()] + [NAME, ADDRESS, "테헤란로"] + [k["key"] for k in keys.values()]
    for where, text in places.items():
        for v in values:
            assert v not in text and v.replace("-", "") not in text, f"{where}에 원문이 남음: {v}"
    print(f"\n요청 {sent}건 뒤 테이블 {len(tables)}개, 파일 {len(places) - len(tables)}개에서 원문 {len(values)}개를 찾음: 0건")


def send_stream(stack, key, body):
    """스트리밍 응답은 JSON이 아니라서 따로 읽는다."""
    stack.sent.clear()
    req = Request(f"{stack.gateway}/v1/chat/completions", json.dumps({"model": "m", **body}).encode(),
                  {"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
    try:
        with urlopen(req, timeout=10) as r:
            r.read()
    except HTTPError as e:
        e.read()
