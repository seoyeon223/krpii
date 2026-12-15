//! 한국 PII 엔티티 타입과 탐지 결과 구조체

use serde::{Deserialize, Serialize};

/// 한국에서 발견되는 PII 엔티티 종류
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EntityType {
    /// 주민등록번호 (Resident Registration Number)
    Rrn,
    /// 외국인등록번호 (Alien Registration Number)
    Arn,
    /// 운전면허번호
    DriverLicense,
    /// 사업자등록번호 (Business Registration Number)
    Brn,
    /// 법인등록번호 (Corporate Registration Number)
    Crn,
    /// 여권번호
    Passport,
    /// 한국 휴대전화번호
    PhoneMobile,
    /// 한국 일반전화번호
    PhoneLandline,
    /// 신용카드번호 (Luhn 검증)
    CreditCard,
    /// 한국 은행 계좌번호
    BankAccount,
    /// 이메일 주소
    Email,
    /// IPv4 주소
    Ipv4,
    /// IPv6 주소
    Ipv6,
    /// 건강보험증번호
    HealthInsurance,
    /// 한국 우편번호 (5자리)
    PostalCode,
}

impl EntityType {
    pub fn as_str(&self) -> &'static str {
        match self {
            EntityType::Rrn => "RRN",
            EntityType::Arn => "ARN",
            EntityType::DriverLicense => "DRIVER_LICENSE",
            EntityType::Brn => "BRN",
            EntityType::Crn => "CRN",
            EntityType::Passport => "PASSPORT",
            EntityType::PhoneMobile => "PHONE_MOBILE",
            EntityType::PhoneLandline => "PHONE_LANDLINE",
            EntityType::CreditCard => "CREDIT_CARD",
            EntityType::BankAccount => "BANK_ACCOUNT",
            EntityType::Email => "EMAIL",
            EntityType::Ipv4 => "IPV4",
            EntityType::Ipv6 => "IPV6",
            EntityType::HealthInsurance => "HEALTH_INSURANCE",
            EntityType::PostalCode => "POSTAL_CODE",
        }
    }
}

/// 검증 신뢰도 (체크섬 결과)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Confidence {
    /// 정규식만 매치 (체크섬 검증 안 함)
    PatternOnly,
    /// 체크섬 통과
    ChecksumValid,
    /// 체크섬 실패했지만 매치 (2020.10 이후 RRN 등)
    ChecksumFailed,
    /// 컨텍스트 키워드도 함께 발견 (예: "주민번호:" 가 앞에 있음)
    HighWithContext,
}

impl Confidence {
    /// 0.0 ~ 1.0 점수로 변환
    pub fn score(&self) -> f32 {
        match self {
            Confidence::PatternOnly => 0.70,
            Confidence::ChecksumFailed => 0.75,
            Confidence::ChecksumValid => 0.95,
            Confidence::HighWithContext => 0.99,
        }
    }
}

/// 탐지된 PII 한 건
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PiiMatch {
    /// PII 종류
    pub entity_type: EntityType,
    /// 텍스트 내 바이트 단위 시작 위치
    pub start: usize,
    /// 텍스트 내 바이트 단위 끝 위치 (exclusive)
    pub end: usize,
    /// 매치된 원본 문자열
    pub matched_text: String,
    /// 신뢰도
    pub confidence: Confidence,
    /// 체크섬 결과. 체크섬이 없는 타입은 None
    pub checksum_valid: Option<bool>,
}

impl PiiMatch {
    pub(crate) fn new(
        entity_type: EntityType,
        m: &regex::Match<'_>,
        confidence: Confidence,
        checksum_valid: Option<bool>,
    ) -> Self {
        Self {
            entity_type,
            start: m.start(),
            end: m.end(),
            matched_text: m.as_str().to_string(),
            confidence,
            checksum_valid,
        }
    }

    pub fn score(&self) -> f32 {
        self.confidence.score()
    }
}

/// 탐지 옵션
#[derive(Debug, Clone)]
pub struct DetectOptions {
    /// 어떤 엔티티만 탐지할지 (None = 전부)
    pub entity_types: Option<Vec<EntityType>>,
    /// 체크섬 실패해도 탐지 결과에 포함할지 (기본 true — fail-safe)
    pub include_checksum_failed: bool,
    /// 최소 신뢰도 컷오프
    pub min_confidence: f32,
}

impl Default for DetectOptions {
    fn default() -> Self {
        Self {
            entity_types: None,
            include_checksum_failed: true, // 2020.10 이후 RRN 누락 방지
            min_confidence: 0.0,
        }
    }
}
