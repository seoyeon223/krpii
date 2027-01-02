"""요청 본문. 모르는 필드는 거부한다."""

from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints

Email = Annotated[str, StringConstraints(strip_whitespace=True, max_length=254, pattern=r"^[^@\s\x00-\x1f]+@[^@\s\x00-\x1f]+$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00-\x1f\x7f]+$")]
NewPassword = Annotated[str, StringConstraints(min_length=12, max_length=128)]
# 로그인에서는 길이 규칙을 알려주지 않는다. 너무 긴 값만 막는다
AnyPassword = Annotated[str, StringConstraints(max_length=1024)]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")
