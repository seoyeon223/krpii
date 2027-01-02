"""비밀번호 해시, 세션 토큰, CSRF 토큰."""

import hashlib
import hmac
import secrets
import threading

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError

_hasher = PasswordHasher()  # Argon2id, RFC 9106 저메모리 권장값 (64MiB, 3회)
# 계산 하나가 64MiB를 쓴다. 동시에 몰려도 메모리가 바닥나지 않게 한다
_slots = threading.BoundedSemaphore(4)


def hash_password(password: str) -> str:
    with _slots:
        return _hasher.hash(password)


_DUMMY = hash_password(secrets.token_hex(16))


def verify_password(stored: str | None, password: str) -> bool:
    """없는 사용자(None)도 같은 시간이 걸리게 가짜 해시로 계산한다."""
    with _slots:
        try:
            _hasher.verify(stored or _DUMMY, password)
        except (VerificationError, InvalidHashError):
            return False
    return stored is not None


def sha256(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def csrf_token(session_token: str) -> str:
    """세션에서 계산하므로 따로 저장하지 않는다. 이 값으로 세션 토큰을 알아낼 수 없다."""
    return hmac.new(session_token.encode(), b"csrf", hashlib.sha256).hexdigest()
