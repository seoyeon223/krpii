"""첫 관리자를 만든다. 서버에 접속할 수 있는 사람만 실행할 수 있다.

  uv run python -m app.create_admin admin@example.com     # 비밀번호는 물어본다 (또는 표준 입력)
"""

import getpass
import sys

from psycopg.errors import UniqueViolation
from pydantic import TypeAdapter, ValidationError

from .config import load_settings
from .db import create_pool
from .routes.users import insert_user
from .schemas import Email, NewPassword
from .security import hash_password


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("사용법: python -m app.create_admin <이메일>")
    password = getpass.getpass("비밀번호 (12자 이상): ") if sys.stdin.isatty() else sys.stdin.readline().rstrip("\n")
    try:
        email = TypeAdapter(Email).validate_python(sys.argv[1])
        TypeAdapter(NewPassword).validate_python(password)
    except ValidationError:
        sys.exit("이메일 형식이 아니거나 비밀번호가 12~128자가 아닙니다")
    with create_pool(load_settings()) as pool, pool.connection() as conn:
        try:
            insert_user(conn, actor=None, email=email, password_hash=hash_password(password), role="admin", team_id=None)
        except UniqueViolation:
            sys.exit("같은 이메일의 사용자가 있습니다")
    print(f"관리자를 만들었습니다: {email}")


if __name__ == "__main__":
    main()
