//! 한국 PII 정규식 패턴 모음.
//!
//! 모든 패턴은 once_cell::Lazy로 한 번만 컴파일되어 호출당 비용 0.
//! Workers cold start 시에만 패턴 컴파일 비용 발생.
//!
//! ## 설계 메모
//! - WASM 크기를 줄이려고 `regex`를 `default-features = false`로 쓰므로
//!   유니코드 Perl 클래스(`\d`, `\s`, `\b`)를 쓰지 않고 ASCII 클래스(`[0-9]`)만 쓴다.
//! - 숫자 경계(앞뒤가 숫자가 아님)는 정규식 안에서 `(?:^|[^0-9])`로 소비하지 않고
//!   [`find_bounded`]에서 검사한다. 정규식이 구분자를 소비하면
//!   `010-1234-5678,010-2222-3333`처럼 붙어 있는 두 번째 PII를 놓치기 때문.
//! - `\b`도 쓰지 않는다. 유니코드 `\b`는 한글을 단어 문자로 보므로
//!   `hong@hospital.kr로`처럼 조사가 바로 붙으면 매치가 실패한다.

use once_cell::sync::Lazy;
use regex::{Match, Regex};

fn compile(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("regex compile failed: {pattern}: {e}"))
}

/// 주민등록번호: YYMMDD-GHIJKLX
/// - 7번째 자리(성별)는 1~4 (5~8은 외국인등록번호)
pub static RRN_PATTERN: Lazy<Regex> = Lazy::new(|| compile(r"[0-9]{6}[- ]?[1-4][0-9]{6}"));

/// 외국인등록번호: YYMMDD-GHIJKLX
/// - 7번째 자리는 5~8
pub static ARN_PATTERN: Lazy<Regex> = Lazy::new(|| compile(r"[0-9]{6}[- ]?[5-8][0-9]{6}"));

/// 사업자등록번호: XXX-XX-XXXXX (10자리)
pub static BRN_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[0-9]{3}[- ]?[0-9]{2}[- ]?[0-9]{5}"));

/// 법인등록번호: XXXXXX-XXXXXXX (13자리)
pub static CRN_PATTERN: Lazy<Regex> = Lazy::new(|| compile(r"[0-9]{6}[- ]?[0-9]{7}"));

/// 운전면허번호: 11-21-123456-89 (지역 2자리 + 연도 2 + 일련 6 + 검증 2)
pub static DRIVER_LICENSE_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[0-9]{2,3}[- ]?[0-9]{2}[- ]?[0-9]{6}[- ]?[0-9]{2}"));

/// 한국 여권번호
/// - 구형: M12345678 (영문 1 + 숫자 8)
/// - 차세대(2021.12~): M123A4567 (영문 1 + 숫자 3 + 영문 1 + 숫자 4)
pub static PASSPORT_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[MSRODG](?:[0-9]{8}|[0-9]{3}[A-Z][0-9]{4})"));

/// 한국 휴대전화번호: 010/011/016/017/018/019
pub static PHONE_MOBILE_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}"));

/// 한국 일반전화번호: 02, 031-064 (지역번호), 070 (인터넷전화) + 7~8자리
pub static PHONE_LANDLINE_PATTERN: Lazy<Regex> = Lazy::new(|| {
    compile(r"0(?:2|3[1-3]|4[1-4]|5[1-5]|6[1-4]|70)[- .]?[0-9]{3,4}[- .]?[0-9]{4}")
});

/// 신용카드 번호
/// - 4-4-4-4 (구분자는 전부 하이픈이거나 전부 공백), 붙여 쓴 15~16자리, AMEX 4-6-5
/// - 이전 패턴(`4[-]?4[-]?4[-]?1~7`)은 "20251215-6399065" 같은 날짜형 주문번호를
///   카드로 오인했다 (벤치마크에서 카드 예측 정밀도 76.7%).
pub static CREDIT_CARD_PATTERN: Lazy<Regex> = Lazy::new(|| {
    compile(r"[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{4}|[0-9]{4} [0-9]{4} [0-9]{4} [0-9]{4}|[0-9]{4}-[0-9]{6}-[0-9]{5}|[0-9]{15,16}")
});

/// 한국 은행 계좌번호: 은행마다 자릿수 묶음이 다름
///   국민 6-2-6, 신한 3-3-6, 우리 4-3-6, 하나 3-6-5, 농협 3-4-4-2, 카카오뱅크 4-2-7 …
/// 그래서 "하이픈으로 묶인 2~4개 숫자 그룹" 또는 "붙여 쓴 10~14자리"를 후보로 잡고,
/// 총 자릿수(10~14)와 컨텍스트 키워드로 거른다 (detector.rs). 마지막 묶음은 한 자리일 수 있다.
/// 이전 패턴(3-?2~6-?2~7)은 첫 그룹이 3자리인 은행만 잡아서 재현율이 40.6%였다.
pub static BANK_ACCOUNT_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[0-9]{2,6}(?:-[0-9]{2,7}){1,3}(?:-[0-9])?|[0-9]{10,14}"));

/// 띄어 쓴 계좌번호 후보: "1002 123 456789". 숫자가 나열된 문장과 구분하기 어려워
/// 은행 이름이 바로 붙거나 "계좌" 같은 말이 가까울 때만 쓴다 (detector.rs).
pub static BANK_ACCOUNT_SPACED_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[0-9]{2,6}(?: [0-9]{1,7}){2,4}"));

/// 번호 바로 앞에 붙은 은행 이름 ("국민 ", "우리은행: ", "토스뱅크 ")
pub static BANK_BEFORE: Lazy<Regex> = Lazy::new(|| compile(&format!(r"(?:{BANKS})(?:은행|뱅크|뱅킹|금고)?[ :]{{0,2}}$")));

/// 번호 바로 뒤에 붙은 은행 이름 (" 국민으로", " 우체국입니다").
/// "하나 더", "우리 집"처럼 이어지는 일반 단어와 구분하려고 뒤에 올 수 있는 말을 제한한다.
pub static BANK_AFTER: Lazy<Regex> = Lazy::new(|| {
    compile(&format!(
        r"^ ?(?:{BANKS})(?:(?:은행|뱅크|뱅킹|금고)|(?:으로|로|이|인|예|입|맞|여|요|[.,!?)\n]| 맞| 계좌|$))"
    ))
});

const BANKS: &str = "국민|KB|신한|우리|하나|기업|IBK|농협|NH|수협|산업|KDB|대구|iM|부산|경남|광주|전북|제주|\
SC제일|제일|시티|씨티|새마을|우체국|신협|카카오|카뱅|토스|케이|케뱅";

/// 하이픈으로 묶은 12자리 운전면허번호: 지역 11~28 + 연도 2 + 일련 6 + 2.
/// 묶음 모양이 특이해서 "면허"라는 말이 없어도 본다.
pub static DRIVER_LICENSE_STRICT_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"(?:1[1-9]|2[0-8])-[0-9]{2}-[0-9]{6}-[0-9]{2}"));

/// 지역 이름으로 시작하는 옛 운전면허번호: 서울 99-123456-01
pub static DRIVER_LICENSE_REGION_PATTERN: Lazy<Regex> = Lazy::new(|| {
    compile(r"(?:서울|부산|대구|인천|광주|대전|울산|경기|강원|충북|충남|전북|전남|경북|경남|제주)[ -]?[0-9]{2}-[0-9]{6}-[0-9]{2}")
});

/// 이메일 주소 (RFC 5322 단순화 버전)
pub static EMAIL_PATTERN: Lazy<Regex> =
    Lazy::new(|| compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}"));

/// IPv4 주소
pub static IPV4_PATTERN: Lazy<Regex> = Lazy::new(|| {
    compile(r"(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])")
});

/// 건강보험증번호 (11자리 숫자, 보수적 — 컨텍스트 필수)
pub static HEALTH_INSURANCE_PATTERN: Lazy<Regex> = Lazy::new(|| compile(r"[0-9]{11}"));

/// 앞뒤 문자가 "같은 토큰의 연속"으로 볼 수 있는 문자면 경계가 아님.
#[derive(Clone, Copy)]
pub enum Boundary {
    /// 앞뒤가 ASCII 숫자가 아니어야 함 (숫자형 ID)
    Digit,
    /// 앞뒤가 ASCII 영숫자가 아니어야 함 (여권번호)
    AlphaNum,
    /// IPv4: 앞뒤가 숫자/점이 아니어야 함
    Ipv4,
    /// 이메일: 정규식 자체가 탐욕적이라 추가 검사 없음
    None,
}

fn is_blocking(c: char, b: Boundary) -> bool {
    match b {
        Boundary::Digit => c.is_ascii_digit(),
        Boundary::AlphaNum => c.is_ascii_alphanumeric(),
        Boundary::Ipv4 => c.is_ascii_digit() || c == '.',
        Boundary::None => false,
    }
}

/// 경계 조건을 만족하는 매치만 반환.
///
/// 후보가 경계 조건에 걸리면 그 후보의 "다음 문자"부터 다시 검색한다.
/// (후보 전체를 건너뛰면 겹쳐 있는 정상 매치를 놓칠 수 있음)
pub fn find_bounded<'t>(re: &Regex, text: &'t str, boundary: Boundary) -> Vec<Match<'t>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos <= text.len() {
        let Some(m) = re.find_at(text, pos) else { break };
        let before_ok = text[..m.start()]
            .chars()
            .next_back()
            .map_or(true, |c| !is_blocking(c, boundary));
        let after_ok = text[m.end()..]
            .chars()
            .next()
            .map_or(true, |c| !is_blocking(c, boundary));
        if before_ok && after_ok {
            out.push(m);
            pos = m.end();
        } else {
            // 다음 char boundary로 한 글자 전진
            let step = text[m.start()..].chars().next().map_or(1, |c| c.len_utf8());
            pos = m.start() + step;
        }
    }
    out
}

/// 컨텍스트 키워드 — 주변에 이게 있으면 신뢰도 ↑
pub mod context {
    pub const RRN_KEYWORDS: &[&str] = &[
        "주민번호", "주민등록번호", "주민등록", "RRN", "Resident Registration",
        "내국인", "주민",
    ];
    pub const ARN_KEYWORDS: &[&str] = &[
        "외국인등록번호", "외국인", "ARN", "Alien Registration",
    ];
    pub const BRN_KEYWORDS: &[&str] = &[
        "사업자번호", "사업자등록번호", "사업자등록", "사업자",
        "BRN", "Business Registration",
    ];
    pub const CRN_KEYWORDS: &[&str] = &[
        "법인번호", "법인등록번호", "법인",
    ];
    pub const DRIVER_LICENSE_KEYWORDS: &[&str] = &[
        "면허", "운전면허", "면허증", "면허번호",
    ];
    pub const PASSPORT_KEYWORDS: &[&str] = &[
        "여권", "여권번호", "Passport",
    ];
    /// "우리", "하나", "국민", "기업" 같은 은행 약칭은 일반 단어("우리 회사", "하나만")와
    /// 겹쳐 오탐을 만들어서 "은행"이 붙은 형태 또는 고유한 이름만 쓴다.
    pub const BANK_ACCOUNT_KEYWORDS: &[&str] = &[
        "계좌", "계좌번호", "예금", "통장", "은행", "입금", "송금", "이체",
        "농협", "카카오뱅크", "토스뱅크", "케이뱅크", "새마을금고", "신협",
    ];
    pub const HEALTH_INSURANCE_KEYWORDS: &[&str] = &[
        "건강보험", "보험증", "건보",
    ];

    /// 주어진 텍스트의 특정 위치 근처(앞뒤 30바이트)에 키워드가 있는지
    pub fn has_context(text: &str, position: usize, keywords: &[&str]) -> bool {
        let window_start = position.saturating_sub(30);
        let window_end = (position + 30).min(text.len());
        // UTF-8 안전한 슬라이스 — 경계가 char boundary 아닐 수 있음
        let safe_start = adjust_to_char_boundary(text, window_start, false);
        let safe_end = adjust_to_char_boundary(text, window_end, true);
        let window = &text[safe_start..safe_end];
        keywords.iter().any(|k| window.contains(k))
    }

    /// 계좌를 주고받는 대화에서는 "계좌번호 알려 주세요"와 번호가 한두 문장 떨어져 있다.
    /// 번호 앞 120바이트, 뒤 60바이트에서 찾되, 바로 앞에 "주문번호" 같은 다른 이름표가 있으면 아니라고 본다.
    pub fn has_bank_context_wide(text: &str, start: usize, end: usize) -> bool {
        let before = &text[adjust_to_char_boundary(text, start.saturating_sub(120), true)..start];
        let after = &text[end..adjust_to_char_boundary(text, end + 60, false)];
        // 080 수신자 부담 번호와 050 안심번호는 계좌가 아니다 ("입금됩니다. 문의는 080-209-2851")
        let number = &text[start..end];
        if ["080-", "080 ", "050"].iter().any(|p| number.starts_with(p)) {
            return false;
        }
        let near = &before[adjust_to_char_boundary(before, before.len().saturating_sub(36), true)..];
        let near = near.replace("계좌번호", "계좌").replace("계좌 번호", "계좌");
        if ["번호", "코드", "주문", "송장", "접수", "예약", "면허", "여권", "카드", "사업자"].iter().any(|k| near.contains(k)) {
            return false;
        }
        ["계좌", "통장", "입금", "송금", "이체", "은행"]
            .iter()
            .any(|k| before.contains(k) || after.contains(k))
    }

    /// UTF-8 char boundary로 인덱스 조정
    fn adjust_to_char_boundary(text: &str, idx: usize, round_up: bool) -> usize {
        if idx >= text.len() {
            return text.len();
        }
        let mut i = idx;
        loop {
            if text.is_char_boundary(i) {
                return i;
            }
            if round_up {
                i += 1;
                if i >= text.len() {
                    return text.len();
                }
            } else {
                if i == 0 {
                    return 0;
                }
                i -= 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_patterns_compile() {
        // default-features = false 환경에서 유니코드 클래스가 섞이면 여기서 panic
        for re in [
            &*RRN_PATTERN, &*ARN_PATTERN, &*BRN_PATTERN, &*CRN_PATTERN,
            &*DRIVER_LICENSE_PATTERN, &*PASSPORT_PATTERN, &*PHONE_MOBILE_PATTERN,
            &*PHONE_LANDLINE_PATTERN, &*CREDIT_CARD_PATTERN, &*BANK_ACCOUNT_PATTERN,
            &*EMAIL_PATTERN, &*IPV4_PATTERN, &*BANK_ACCOUNT_SPACED_PATTERN,
            &*BANK_BEFORE, &*BANK_AFTER, &*DRIVER_LICENSE_STRICT_PATTERN, &*DRIVER_LICENSE_REGION_PATTERN, &*HEALTH_INSURANCE_PATTERN,
        ] {
            let _ = re.is_match("x");
        }
    }

    #[test]
    fn adjacent_matches_are_both_found() {
        let text = "010-1234-5678,010-2222-3333";
        let found = find_bounded(&PHONE_MOBILE_PATTERN, text, Boundary::Digit);
        assert_eq!(found.len(), 2);
    }

    #[test]
    fn digit_boundary_rejects_longer_numbers() {
        let text = "9010-1234-56789";
        assert!(find_bounded(&PHONE_MOBILE_PATTERN, text, Boundary::Digit).is_empty());
    }

    #[test]
    fn email_followed_by_korean_particle() {
        let text = "hong@hospital.kr로 연락";
        let found = find_bounded(&EMAIL_PATTERN, text, Boundary::None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].as_str(), "hong@hospital.kr");
    }

    #[test]
    fn passport_followed_by_korean() {
        let text = "여권번호M12345678입니다";
        let found = find_bounded(&PASSPORT_PATTERN, text, Boundary::AlphaNum);
        assert_eq!(found.len(), 1);
    }
}
