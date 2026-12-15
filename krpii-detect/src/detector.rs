//! 메인 PII 탐지 엔진.
//!
//! 사용 예:
//! ```
//! use krpii_detect::Detector;
//! let detector = Detector::new();
//! let matches = detector.detect("연락처: 010-1234-5678, 주민번호 800101-1234567");
//! assert_eq!(matches.len(), 2);
//! ```

use crate::checksum::*;
use crate::patterns::*;
use crate::types::*;
use regex::Regex;

pub struct Detector {
    options: DetectOptions,
}

impl Detector {
    pub fn new() -> Self {
        Self {
            options: DetectOptions::default(),
        }
    }

    pub fn with_options(options: DetectOptions) -> Self {
        Self { options }
    }

    /// 텍스트에서 모든 PII를 탐지하고 위치/타입/신뢰도를 반환.
    /// 중복 영역은 우선순위에 따라 해소됨 (RRN > ARN > CRN 등).
    /// 위치(start/end)는 **원본** 텍스트의 UTF-8 바이트 오프셋, matched_text는 원본 부분 문자열.
    ///
    /// 내부적으로 정규화된 텍스트(제로폭 제거, 전각→반각 등, normalize.rs)에서 탐지한다.
    pub fn detect(&self, text: &str) -> Vec<PiiMatch> {
        let n = crate::normalize::normalize(text);
        let mut matches = self.detect_raw(&n.text);
        if n.text != text {
            for m in &mut matches {
                let (s, e) = n.to_original(m.start, m.end);
                m.start = s;
                m.end = e;
                m.matched_text = text[s..e].to_string();
            }
        }
        matches
    }

    fn detect_raw(&self, text: &str) -> Vec<PiiMatch> {
        let mut matches = Vec::new();

        self.detect_rrn_like(text, &RRN_PATTERN, EntityType::Rrn, &mut matches);
        self.detect_rrn_like(text, &ARN_PATTERN, EntityType::Arn, &mut matches);
        self.detect_crn(text, &mut matches);
        self.detect_brn(text, &mut matches);
        self.detect_context_required(
            text,
            &DRIVER_LICENSE_PATTERN,
            EntityType::DriverLicense,
            context::DRIVER_LICENSE_KEYWORDS,
            &mut matches,
        );
        self.detect_passport(text, &mut matches);
        self.detect_credit_card(text, &mut matches);
        self.detect_plain(text, &PHONE_MOBILE_PATTERN, EntityType::PhoneMobile, Boundary::Digit, &mut matches);
        self.detect_plain(text, &PHONE_LANDLINE_PATTERN, EntityType::PhoneLandline, Boundary::Digit, &mut matches);
        self.detect_plain(text, &EMAIL_PATTERN, EntityType::Email, Boundary::None, &mut matches);
        self.detect_plain(text, &IPV4_PATTERN, EntityType::Ipv4, Boundary::Ipv4, &mut matches);
        self.detect_context_required(
            text,
            &BANK_ACCOUNT_PATTERN,
            EntityType::BankAccount,
            context::BANK_ACCOUNT_KEYWORDS,
            &mut matches,
        );
        self.detect_context_required(
            text,
            &HEALTH_INSURANCE_PATTERN,
            EntityType::HealthInsurance,
            context::HEALTH_INSURANCE_KEYWORDS,
            &mut matches,
        );

        // 엔티티 타입 필터링
        if let Some(allowed) = &self.options.entity_types {
            matches.retain(|m| allowed.contains(&m.entity_type));
        }

        // 신뢰도 컷
        matches.retain(|m| m.score() >= self.options.min_confidence);

        // 중복 영역 해소: 같은 영역이 여러 타입에 잡혔으면 우선순위 높은 거 1개만
        resolve_overlaps(&mut matches);

        // 위치순 정렬 (마스킹 시 인덱스 안전하게 다루려고 오름차순)
        matches.sort_by_key(|m| m.start);
        matches
    }

    /// 주민등록번호 / 외국인등록번호.
    /// 2020.10 이후 발급분은 체크섬이 맞지 않으므로 체크섬 실패도 기본적으로 보고 (fail-safe).
    fn detect_rrn_like(&self, text: &str, re: &Regex, et: EntityType, out: &mut Vec<PiiMatch>) {
        let (validate, keywords): (fn(&str) -> Option<bool>, &[&str]) = match et {
            EntityType::Arn => (validate_arn_checksum, context::ARN_KEYWORDS),
            _ => (validate_rrn_checksum, context::RRN_KEYWORDS),
        };
        for m in find_bounded(re, text, Boundary::Digit) {
            let valid = match validate(m.as_str()) {
                None => continue, // 형식 자체가 잘못됨 (날짜 무효 등)
                Some(v) => v,
            };
            if !valid && !self.options.include_checksum_failed {
                continue;
            }
            let confidence = if context::has_context(text, m.start(), keywords) {
                Confidence::HighWithContext
            } else if valid {
                Confidence::ChecksumValid
            } else {
                Confidence::ChecksumFailed
            };
            out.push(PiiMatch::new(et, &m, confidence, Some(valid)));
        }
    }

    fn detect_brn(&self, text: &str, out: &mut Vec<PiiMatch>) {
        for m in find_bounded(&BRN_PATTERN, text, Boundary::Digit) {
            // BRN은 체크섬 강제 — 통과 못하면 다른 10자리 숫자일 가능성 큼
            if validate_brn_checksum(m.as_str()) != Some(true) {
                continue;
            }
            let confidence = if context::has_context(text, m.start(), context::BRN_KEYWORDS) {
                Confidence::HighWithContext
            } else {
                Confidence::ChecksumValid
            };
            out.push(PiiMatch::new(EntityType::Brn, &m, confidence, Some(true)));
        }
    }

    fn detect_crn(&self, text: &str, out: &mut Vec<PiiMatch>) {
        // 법인번호 체크섬은 10개 중 1개꼴로 우연히 통과하므로 컨텍스트 키워드까지 요구
        for m in find_bounded(&CRN_PATTERN, text, Boundary::Digit) {
            if validate_crn_checksum(m.as_str()) == Some(true)
                && context::has_context(text, m.start(), context::CRN_KEYWORDS)
            {
                out.push(PiiMatch::new(EntityType::Crn, &m, Confidence::HighWithContext, Some(true)));
            }
        }
    }

    fn detect_passport(&self, text: &str, out: &mut Vec<PiiMatch>) {
        for m in find_bounded(&PASSPORT_PATTERN, text, Boundary::AlphaNum) {
            let confidence = if context::has_context(text, m.start(), context::PASSPORT_KEYWORDS) {
                Confidence::HighWithContext
            } else {
                Confidence::PatternOnly
            };
            out.push(PiiMatch::new(EntityType::Passport, &m, confidence, None));
        }
    }

    fn detect_credit_card(&self, text: &str, out: &mut Vec<PiiMatch>) {
        for m in find_bounded(&CREDIT_CARD_PATTERN, text, Boundary::Digit) {
            // Luhn 실패면 거의 무조건 다른 숫자
            if validate_luhn(m.as_str()) == Some(true) {
                out.push(PiiMatch::new(EntityType::CreditCard, &m, Confidence::ChecksumValid, Some(true)));
            }
        }
    }

    fn detect_plain(
        &self,
        text: &str,
        re: &Regex,
        et: EntityType,
        boundary: Boundary,
        out: &mut Vec<PiiMatch>,
    ) {
        for m in find_bounded(re, text, boundary) {
            out.push(PiiMatch::new(et, &m, Confidence::PatternOnly, None));
        }
    }

    /// 형식만으로는 다른 숫자와 구분이 안 돼서 컨텍스트 키워드가 있을 때만 보고하는 타입
    fn detect_context_required(
        &self,
        text: &str,
        re: &Regex,
        et: EntityType,
        keywords: &[&str],
        out: &mut Vec<PiiMatch>,
    ) {
        for m in find_bounded(re, text, Boundary::Digit) {
            if et == EntityType::BankAccount {
                let n = m.as_str().bytes().filter(u8::is_ascii_digit).count();
                if !(10..=14).contains(&n) {
                    continue;
                }
            }
            if context::has_context(text, m.start(), keywords) {
                out.push(PiiMatch::new(et, &m, Confidence::HighWithContext, None));
            }
        }
    }
}

impl Default for Detector {
    fn default() -> Self {
        Self::new()
    }
}

/// 엔티티 타입별 우선순위 — 같은 영역에서 충돌 시 높은 값이 이김
fn priority(t: EntityType) -> u8 {
    match t {
        EntityType::Rrn => 100,
        EntityType::Arn => 95,
        EntityType::Crn => 90,
        EntityType::CreditCard => 85,
        EntityType::Brn => 80,
        EntityType::DriverLicense => 75,
        EntityType::Passport => 70,
        EntityType::HealthInsurance => 65,
        EntityType::BankAccount => 60,
        EntityType::PhoneMobile => 55,
        EntityType::PhoneLandline => 50,
        EntityType::Email => 45,
        EntityType::Ipv4 => 40,
        EntityType::Ipv6 => 40,
        EntityType::PostalCode => 10,
    }
}

/// 두 매치 span이 겹치면 우선순위 높은 거 1개만 남김
fn resolve_overlaps(matches: &mut Vec<PiiMatch>) {
    if matches.len() < 2 {
        return;
    }
    matches.sort_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then(priority(b.entity_type).cmp(&priority(a.entity_type)))
    });

    let mut kept: Vec<PiiMatch> = Vec::with_capacity(matches.len());
    for m in matches.drain(..) {
        match kept.last() {
            Some(last) if m.start < last.end => {
                if priority(m.entity_type) > priority(last.entity_type)
                    || (priority(m.entity_type) == priority(last.entity_type)
                        && m.score() > last.score())
                {
                    *kept.last_mut().unwrap() = m;
                }
            }
            _ => kept.push(m),
        }
    }
    *matches = kept;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn types(text: &str) -> Vec<&'static str> {
        Detector::new().detect(text).iter().map(|m| m.entity_type.as_str()).collect()
    }

    #[test]
    fn rrn_and_phone() {
        assert_eq!(types("주민번호 800101-1234567, 010-1234-5678"), vec!["RRN", "PHONE_MOBILE"]);
    }

    #[test]
    fn foreigner_number_is_arn_not_rrn() {
        assert_eq!(types("외국인등록번호 900101-5234567"), vec!["ARN"]);
    }

    #[test]
    fn rrn_checksum_flag() {
        // 800101-1000008: 체크섬이 맞도록 계산한 가짜 번호
        let m = &Detector::new().detect("800101-1000008")[0];
        assert_eq!(m.checksum_valid, Some(true));
        let m = &Detector::new().detect("800101-1000007")[0];
        assert_eq!(m.checksum_valid, Some(false));
    }

    #[test]
    fn brn_requires_checksum() {
        assert_eq!(types("사업자 220-81-83676"), vec!["BRN"]);
        assert!(types("사업자 220-81-83670").is_empty());
    }

    #[test]
    fn card_requires_luhn() {
        assert_eq!(types("카드 4532-0151-1283-0366"), vec!["CREDIT_CARD"]);
        assert!(types("카드 4532-0151-1283-0367").is_empty());
    }

    #[test]
    fn bank_account_needs_context() {
        assert_eq!(types("국민은행 계좌 123-456-789012"), vec!["BANK_ACCOUNT"]);
        assert!(types("우리 회사 주문번호 123-456-789012").is_empty());
    }

    #[test]
    fn bank_account_formats_by_bank() {
        for acct in ["국민은행 698542-74-534197", "우리은행 1002-123-456789", "카카오뱅크 3333-01-1234567",
                     "신한은행 110-123-456789", "농협 302-1234-5678-91"] {
            assert_eq!(types(acct), vec!["BANK_ACCOUNT"], "{acct}");
        }
    }

    #[test]
    fn passport_new_format() {
        assert_eq!(types("여권번호 M123A4567"), vec!["PASSPORT"]);
    }

    #[test]
    fn date_shaped_order_number_is_not_card() {
        assert!(types("주문번호 20251215-6399065").is_empty());
    }

    #[test]
    fn evasion_normalized_offsets_point_to_original() {
        let text = "번호 ０１０－１２３４－５６７８ 끝";
        let m = &Detector::new().detect(text)[0];
        assert_eq!(&text[m.start..m.end], "０１０－１２３４－５６７８");
        assert_eq!(m.matched_text, "０１０－１２３４－５６７８");
    }

    #[test]
    fn email_with_particle() {
        assert_eq!(types("hong@hospital.kr로 회신"), vec!["EMAIL"]);
    }

    #[test]
    fn dates_and_order_numbers_are_not_pii() {
        assert!(types("2024-03-15 방문, 주문번호 20240315-0012").is_empty());
    }
}
