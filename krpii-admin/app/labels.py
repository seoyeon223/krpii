"""화면에 쓰는 한국어 이름과 표시 형식."""

from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Seoul")

PII = {
    "RRN": "주민등록번호", "ARN": "외국인등록번호", "DRIVER_LICENSE": "운전면허번호", "BRN": "사업자등록번호", "CRN": "법인등록번호",
    "PASSPORT": "여권번호", "PHONE_MOBILE": "휴대전화", "PHONE_LANDLINE": "일반전화", "CREDIT_CARD": "카드번호", "BANK_ACCOUNT": "계좌번호",
    "EMAIL": "이메일", "IPV4": "IP 주소", "HEALTH_INSURANCE": "건강보험증번호", "PERSON": "이름", "ADDRESS": "주소", "ORGANIZATION": "기관명",
    "PATIENT_ID": "환자 번호", "PRESCRIPTION_ID": "처방 번호", "CLINICAL_TRIAL_ID": "임상시험 번호", "LOAN_NUMBER": "대출 번호",
    "CRYPTO_WALLET": "가상자산 지갑", "DIAGNOSIS_CODE": "진단 코드",
}
POLICY = {"block": "차단", "mask": "마스킹", "allow": "허용"}
ROLE = {"admin": "관리자", "team_manager": "팀 관리자", "auditor": "감사자"}
UPSTREAM = {"openai": "OpenAI", "anthropic": "Anthropic", "gemini": "Gemini"}
MODE = {"fast": "번호만 (fast)", "balanced": "번호 + 이름·주소 (balanced)"}
OUTCOME = {"ok": "통과", "blocked": "차단", "error": "오류"}
REASON = {
    "policy_block": "정책", "invalid_model": "잘못된 모델 이름", "invalid_header": "잘못된 헤더", "ner_unavailable": "이름·주소 탐지 불가", "ner_input_too_long": "너무 긴 글",
    "budget_exceeded": "예산 초과", "budget_unavailable": "예산 확인 불가",
}
ACTION = {
    "auth.login": "로그인", "auth.login_failed": "로그인 실패", "auth.logout": "로그아웃", "user.create": "사용자 추가", "user.update": "사용자 변경",
    "user.password_change": "비밀번호 변경", "user.password_reset": "비밀번호 재설정", "team.create": "팀 추가", "team.update": "팀 변경",
    "policy.update": "정책 변경", "key.create": "키 발급", "key.revoke": "키 폐기", "settings.update": "설정 변경", "logs.purge": "오래된 기록 삭제",
}
FIELD = {
    "name": "이름", "status": "상태", "email": "이메일", "role": "역할", "team_id": "팀", "disabled": "사용 중지", "action": "동작",
    "upstream": "제공자", "detection_mode": "탐지 모드", "revoked": "폐기", "retention_days": "보존 기간(일)", "request_logs": "요청 기록",
    "admin_logs": "변경 기록", "password": "비밀번호", "new_password": "새 비밀번호", "current_password": "현재 비밀번호", "model": "모델",
    "since": "시작일", "until": "종료일", "key_id": "키",
}
VALUE = {
    "action": POLICY, "role": ROLE, "upstream": UPSTREAM, "detection_mode": MODE, "status": {"active": "사용 중", "archived": "보관"},
    "disabled": {True: "예", False: "아니오"}, "revoked": {True: "예", False: "아니오"},
}


def when(value: datetime | None) -> str:
    return value.astimezone(TZ).strftime("%Y-%m-%d %H:%M:%S") if value else "-"


def changes(row: dict, teams: dict[str, str]) -> list[tuple[str, str | None, str | None]]:
    """변경 전후에서 달라진 항목만 (이름, 전, 후)."""
    before, after = row["before"] or {}, row["after"] or {}

    def show(key, side):
        if key not in side:
            return None
        v = side[key]
        if key == "team_id":
            return "없음" if v is None else "다른 팀" if v == "other" else teams.get(v, v)
        return str(VALUE.get(key, {}).get(v, v))
    return [(FIELD.get(k, k), show(k, before), show(k, after)) for k in {**before, **after} if before.get(k) != after.get(k)]
