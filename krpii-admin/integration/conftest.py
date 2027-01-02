"""서버는 한 번만 띄워 모든 파일이 함께 쓴다. 첫 관리자는 DB마다 한 번만 만들 수 있다."""

import pytest

from integration.test_gateway import GATEWAY, Stack
from tests.conftest import db  # noqa: F401


@pytest.fixture(scope="session")
def stack(db, tmp_path_factory):  # noqa: F811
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
