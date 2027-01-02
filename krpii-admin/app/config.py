"""환경 변수 설정."""

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    database_url: str
    database_password: str | None = None
    # HTTPS 없이 내부망 IP로 접속할 때만 끈다. 끄면 쿠키가 평문으로 오간다
    cookie_secure: bool = True
    session_hours: int = 12

    @property
    def cookie_name(self) -> str:
        # __Host-: 브라우저가 Secure, Path=/, Domain 없음을 강제한다 (다른 하위 도메인이 덮어쓰지 못한다)
        return "__Host-krpii_session" if self.cookie_secure else "krpii_session"


def load_settings() -> Settings:
    url = os.environ.get("KRPII_DATABASE_URL", "postgresql://krpii_app@127.0.0.1/krpii")
    secret = Path(os.environ.get("KRPII_SECRETS_DIR", "/run/secrets")) / "db_app_password"
    secure = os.environ.get("KRPII_COOKIE_SECURE", "true")
    if secure not in ("true", "false"):
        raise SystemExit("KRPII_COOKIE_SECURE는 true 또는 false")
    hours = os.environ.get("KRPII_SESSION_HOURS", "12")
    if not hours.isdecimal() or not 1 <= int(hours) <= 168:
        raise SystemExit("KRPII_SESSION_HOURS는 1~168")
    return Settings(url, secret.read_text().strip() if secret.is_file() else None, secure == "true", int(hours))
