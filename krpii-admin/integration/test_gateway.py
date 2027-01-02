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
from urllib.parse import quote
from urllib.request import Request, urlopen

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
                out = b'{"choices":[]}'
                self.send_response(200)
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

    def stop(self, name):
        p = self.procs.pop(name)
        p.send_signal(signal.SIGTERM)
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
        self.sent.clear()
        status, body, _ = call(f"{self.gateway}/v1/chat/completions", {"model": "m", "messages": [{"role": "user", "content": text}]}, Authorization=f"Bearer {key}")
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

    logs = "".join(p.read_text() for p in stack.tmp.glob("*.log")) + (stack.tmp / "audit.jsonl").read_text()
    for secret in (k, RRN, EMAIL, "k" * 48, "sk-real", PASSWORD):
        assert secret not in logs
