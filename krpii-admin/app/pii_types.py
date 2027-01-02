"""정책을 걸 수 있는 개인정보 유형.

DB 제약에는 IPV6와 POSTAL_CODE도 있지만 탐지기가 아직 찾지 않는다. 정책을 걸어도 아무 일이 없으므로 받지 않는다.
"""

from typing import Literal, get_args

# 어느 키에서나 찾는다 (정규식과 체크섬)
FastType = Literal[
    "RRN", "ARN", "DRIVER_LICENSE", "BRN", "CRN", "PASSPORT", "PHONE_MOBILE", "PHONE_LANDLINE",
    "CREDIT_CARD", "BANK_ACCOUNT", "EMAIL", "IPV4", "HEALTH_INSURANCE",
]
# 탐지 모드가 balanced인 키에서만 찾는다
BalancedType = Literal[
    "PERSON", "ADDRESS", "ORGANIZATION", "PATIENT_ID", "PRESCRIPTION_ID", "CLINICAL_TRIAL_ID",
    "LOAN_NUMBER", "CRYPTO_WALLET", "DIAGNOSIS_CODE",
]
PiiType = FastType | BalancedType
FAST_TYPES: tuple[str, ...] = get_args(FastType)
ALL_TYPES: tuple[str, ...] = FAST_TYPES + get_args(BalancedType)
DEFAULT_ACTION = "mask"
