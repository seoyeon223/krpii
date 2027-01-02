"""요청 본문. 모르는 필드는 거부한다."""

import re
from typing import Annotated

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, StringConstraints

Email = Annotated[str, StringConstraints(strip_whitespace=True, max_length=254, pattern=r"^[^@\s\x00-\x1f]+@[^@\s\x00-\x1f]+$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00-\x1f\x7f]+$")]
# 게이트웨이(lib/guards.ts)와 DB 제약이 쓰는 모델 이름 형식. 한글과 공백이 없어 문장이나 이름이 들어갈 수 없다
ModelName = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")]
NewPassword = Annotated[str, StringConstraints(min_length=12, max_length=128)]
# 로그인에서는 길이 규칙을 알려주지 않는다. 너무 긴 값만 막는다
AnyPassword = Annotated[str, StringConstraints(max_length=1024)]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


async def invalid_request(_: Request, exc: RequestValidationError) -> JSONResponse:
    """기본 응답은 입력값을 그대로 돌려준다 (비밀번호 포함). 위치와 이유만 남긴다."""
    return JSONResponse({"detail": [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()]}, 422)


ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|vk_[0-9a-f]{32}")


def safe_path(path: str, known: frozenset[str]) -> str:
    """접속 로그에 남길 경로. 쿼리 문자열을 빼고, 경로에 쓰는 단어와 ID가 아닌 부분은 *로 바꾼다.
    검색창이나 주소창에 개인정보를 넣는 사람이 있다."""
    return "/".join(p if p in known or ID.fullmatch(p) else "*" for p in path.split("?")[0].split("/"))
