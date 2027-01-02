"""핵심 작업을 브라우저 화면만으로 끝낸다 (계획서의 완료 기준).

  uv sync --group e2e
  KRPII_TEST_DATABASE_URL=... uv run pytest integration/test_browser.py
  이미 떠 있는 설치본: KRPII_E2E_ADMIN=http://... KRPII_E2E_GATEWAY=http://... KRPII_E2E_LOGIN=이메일:비밀번호

Chrome이 없으면 `uv run playwright install chromium` 뒤 KRPII_E2E_CHANNEL= (빈 값)으로 실행한다.
"""

import os
import re
import time
import uuid

import pytest

from integration.test_gateway import EMAIL, PASSWORD, RRN, call, stack, wait  # noqa: F401

sync_playwright = pytest.importorskip("playwright.sync_api").sync_playwright


@pytest.fixture(scope="module")
def target(request):
    if admin := os.environ.get("KRPII_E2E_ADMIN"):
        return (admin, os.environ["KRPII_E2E_GATEWAY"], *os.environ["KRPII_E2E_LOGIN"].split(":", 1))
    s = request.getfixturevalue("stack")
    return s.admin, s.gateway, "root@example.com", PASSWORD


@pytest.fixture
def page():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel=os.environ.get("KRPII_E2E_CHANNEL", "chrome") or None)
        page = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR").new_page()
        page.set_default_timeout(10_000)
        page.problems = []
        # CSP 위반과 스크립트 오류는 콘솔에 나온다. 4xx 응답은 테스트가 직접 확인한다
        page.on("console", lambda m: page.problems.append(m.text) if m.type == "error" and "Failed to load resource" not in m.text and "Response Status Error Code" not in m.text else None)
        page.on("pageerror", lambda e: page.problems.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        yield page
        browser.close()


def login(page, url, email, password):
    page.goto(f"{url}/login")
    page.get_by_label("이메일").fill(email)
    page.get_by_label("비밀번호").fill(password)
    page.get_by_role("button", name="로그인").click()
    page.get_by_role("heading", name="요약").wait_for()


def shot(page, name):
    if folder := os.environ.get("KRPII_E2E_SHOTS"):
        page.screenshot(path=f"{folder}/{name}.png", full_page=True)


def test_install_to_policy_change_in_the_browser(page, target):
    admin, gateway, email, password = target

    def ask(text):
        status, body, _ = call(f"{gateway}/v1/chat/completions", {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": text}]},
                               Authorization=f"Bearer {key}")
        return status, (body.get("error") or {}).get("type")

    login(page, admin, email, password)
    team = f"영업팀 {uuid.uuid4().hex[:6]}"
    page.get_by_role("link", name="팀과 정책").click()
    page.get_by_label("새 팀 이름").fill(team)
    page.get_by_role("button", name="팀 추가").click()
    page.get_by_role("heading", name=team).wait_for()

    page.get_by_label("이름", exact=True).last.fill("데모 키")
    page.get_by_role("button", name="키 발급").click()
    key = page.locator("#raw-key").inner_text()
    assert re.fullmatch(r"kp_[0-9a-f]{32}", key)
    page.locator("table > #keys > tr", has_text="데모 키").wait_for()
    assert page.locator("#keys tr").count() == 1 and page.get_by_text("키가 없습니다").count() == 0
    shot(page, "team")

    wait(lambda: ask("hi")[0] == 200, 30)
    assert ask(f"주민번호 {RRN}") == (403, "krpii_blocked")
    row = page.locator("#policy-RRN")
    row.get_by_role("button", name="마스킹").click()
    page.locator('#policy-RRN .mask[aria-pressed="true"]').wait_for()
    took = wait(lambda: ask(f"주민번호 {RRN}, 메일 {EMAIL}")[0] == 200, 30)
    row.get_by_role("button", name="허용").click()  # 확인 창이 뜬다
    page.locator('#policy-RRN .allow[aria-pressed="true"]').wait_for()

    # 다른 창에서 먼저 바꾼 정책은 덮어쓰지 않고 알려준다
    other = page.context.new_page()
    other.goto(page.url)
    other.locator("#policy-EMAIL").get_by_role("button", name="차단").click()
    other.locator('#policy-EMAIL .block[aria-pressed="true"]').wait_for()
    page.locator("#policy-EMAIL").get_by_role("button", name="허용").click()
    page.locator("#message .bad", has_text="먼저 바꿨습니다").wait_for()
    other.close()

    time.sleep(2)  # 기록 전송 주기 1초
    page.get_by_role("link", name="요청 기록").click()
    if page.get_by_label("팀").count():  # 팀이 하나뿐이면 고르는 칸이 없다
        page.get_by_label("팀").select_option(label=team)
    page.get_by_label("결과").select_option(label="차단")
    page.get_by_role("button", name="검색").click()
    page.wait_for_url("**outcome=blocked**")
    results = page.locator("tbody tr td:nth-child(5)").all_inner_texts()  # 반영을 기다리며 여러 번 보냈다
    assert results and all("차단" in r for r in results)
    assert "주민등록번호 1" in page.locator("tbody").inner_text() and RRN not in page.content()
    page.get_by_role("link", name="초기화").click()
    page.locator("tbody tr").first.wait_for()
    shot(page, "logs")
    page.get_by_role("link", name="변경 기록").click()
    assert "주민등록번호" in page.locator("tbody").inner_text() and "차단 → 마스킹" in page.locator("tbody").inner_text()
    shot(page, "changes")

    # 감사자를 추가하고, 그 사람에게는 바꾸는 버튼이 없다
    auditor = f"{uuid.uuid4().hex[:8]}@example.com"
    page.get_by_role("link", name="사용자").click()
    page.get_by_label("이메일").fill(auditor)
    page.get_by_label("첫 비밀번호").fill("auditor password")
    page.get_by_role("button", name="사용자 추가").click()
    page.get_by_role("cell", name=auditor).wait_for()
    shot(page, "users")
    page.get_by_role("link", name="설정").click()
    page.get_by_label("일 (30~3650)").fill("90")
    page.get_by_role("button", name="저장").click()
    page.locator("#message .ok").wait_for()

    page.get_by_role("link", name="팀과 정책").click()
    page.get_by_role("link", name=team).click()
    page.get_by_role("button", name="폐기").click()
    page.locator("#keys", has_text="폐기됨").wait_for()
    wait(lambda: ask("hi")[0] == 401, 30)
    page.get_by_role("link", name="요약").click()
    page.get_by_role("link", name=team).wait_for()
    shot(page, "home")
    page.get_by_role("button", name="로그아웃").click()
    page.get_by_role("button", name="로그인").wait_for()
    shot(page, "login")

    login(page, admin, auditor, "auditor password")
    page.get_by_role("link", name=team).click()
    page.get_by_role("heading", name=team).wait_for()
    assert page.get_by_role("button").all_inner_texts() == ["로그아웃"]
    assert page.problems == []
    print(f"\n화면에서 바꾼 정책이 적용되기까지 {took:.1f}초")
