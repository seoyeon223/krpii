//! 속성 기반 테스트 (proptest).
//!
//! 예시 몇 개가 아니라 "어떤 입력에서도 성립해야 하는 불변식"을 무작위 입력 수백~수천 개로 검사한다.
//! 실패하면 proptest가 입력을 최소 반례로 줄여서 보여주고, `proptest-regressions/`에 저장해
//! 다음 실행부터 항상 다시 검사한다.
//!
//!   cargo test --test properties
//!   PROPTEST_CASES=20000 cargo test --release --test properties   # 더 오래

use krpii_detect::{detect_json_utf16, mask, normalize::normalize, unmask, Detector};
use proptest::prelude::*;
use std::collections::HashMap;

// ─────────────────────────────────────────────
// 입력 생성기
// ─────────────────────────────────────────────

/// 탐지기를 괴롭히기 좋은 문자 위주로 섞은 문자열.
/// 숫자·구분자·제로폭·전각·한글·이모지·결합 문자를 높은 확률로 넣는다.
fn tricky_char() -> impl Strategy<Value = char> {
    prop_oneof![
        4 => proptest::char::range('0', '9'),
        2 => prop::sample::select(vec!['-', ' ', '.', '/', '~', '·', '@', '_', '$', '{', '}', '\n']),
        2 => prop::sample::select(vec!['\u{200B}', '\u{200D}', '\u{FEFF}', '\u{00AD}']),
        2 => (0xFF10u32..=0xFF19).prop_map(|c| char::from_u32(c).unwrap()),
        1 => prop::sample::select(vec!['－', '–', '—', '−', '\u{3000}']),
        2 => proptest::char::range('가', '힣'),
        1 => proptest::char::range('a', 'z'),
        1 => prop::sample::select(vec!['M', 'S', 'R', 'O', 'D', 'G', 'A']),
        1 => prop::sample::select(vec!['😀', '𝟘', '\u{0301}', 'é', '\u{FFFD}']),
        1 => any::<char>(),
    ]
}

fn tricky_string() -> impl Strategy<Value = String> {
    prop::collection::vec(tricky_char(), 0..120).prop_map(|v| v.into_iter().collect())
}

fn any_text() -> impl Strategy<Value = String> {
    prop_oneof![3 => tricky_string(), 1 => any::<String>()]
}

/// 숫자·하이픈·`$`가 없는 "주변 문장" — 삽입한 PII와 합쳐져 다른 숫자가 되지 않게.
fn filler() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            proptest::char::range('가', '힣'),
            proptest::char::range('a', 'z'),
            prop::sample::select(vec![' ', ',', '(', ')', ':', '\n', '😀', '\u{200B}', '은', '로']),
        ],
        0..30,
    )
    .prop_map(|v| v.into_iter().collect())
}

fn digits(n: usize) -> impl Strategy<Value = String> {
    prop::collection::vec(0u8..10, n).prop_map(|v| v.iter().map(|d| (b'0' + d) as char).collect())
}

/// 체크섬이 맞는 가짜 주민등록번호 (YYMMDD-GNNNNNC)
fn valid_rrn() -> impl Strategy<Value = String> {
    (0u32..100, 1u32..13, 1u32..29, 1u32..5, digits(5)).prop_map(|(y, m, d, g, rest)| {
        let body = format!("{y:02}{m:02}{d:02}{g}{rest}");
        const W: [u32; 12] = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
        let sum: u32 = body.bytes().zip(W).map(|(b, w)| (b - b'0') as u32 * w).sum();
        let check = (11 - sum % 11) % 10;
        format!("{}-{}{}", &body[..6], &body[6..], check)
    })
}

fn valid_mobile() -> impl Strategy<Value = String> {
    (2000u32..10000, 0u32..10000).prop_map(|(a, b)| format!("010-{a}-{b:04}"))
}

/// Luhn이 맞는 16자리 카드번호 (4-4-4-4)
fn valid_card() -> impl Strategy<Value = String> {
    digits(15).prop_map(|body| {
        let mut sum = 0;
        for (i, b) in body.bytes().rev().enumerate() {
            let mut n = (b - b'0') as u32;
            if i % 2 == 0 {
                n *= 2;
                if n > 9 {
                    n -= 9;
                }
            }
            sum += n;
        }
        let full = format!("{body}{}", (10 - sum % 10) % 10);
        format!("{}-{}-{}-{}", &full[0..4], &full[4..8], &full[8..12], &full[12..16])
    })
}

// ─────────────────────────────────────────────
// 불변식
// ─────────────────────────────────────────────

proptest! {
    #![proptest_config(ProptestConfig { cases: 1024, ..ProptestConfig::default() })]

    /// 어떤 입력에서도 패닉하지 않고, 오프셋은 원문 안의 char 경계이며,
    /// matched_text는 정확히 원문의 그 구간이고, 결과는 정렬·비중첩이다.
    #[test]
    fn detect_offsets_are_valid(text in any_text()) {
        let matches = Detector::new().detect(&text);
        let mut prev_end = 0;
        for m in &matches {
            prop_assert!(m.start < m.end, "빈 매치: {m:?}");
            prop_assert!(m.end <= text.len());
            prop_assert!(text.is_char_boundary(m.start) && text.is_char_boundary(m.end));
            prop_assert_eq!(&text[m.start..m.end], m.matched_text.as_str());
            prop_assert!(m.start >= prev_end, "겹치거나 정렬 안 됨: {matches:?}");
            prev_end = m.end;
        }
    }

    /// 마스킹한 뒤 같은 매핑으로 복원하면 원문으로 돌아온다.
    /// (원문에 이미 토큰 모양 문자열 `${...}`가 있는 경우는 아래 별도 테스트)
    #[test]
    fn mask_unmask_roundtrip(text in any_text().prop_filter("토큰 모양 제외", |t| !t.contains("${"))) {
        let r = mask(&text);
        prop_assert_eq!(unmask(&r.text, &r.mapping), text);
    }

    /// 마스킹 결과에는 탐지된 원본 값이 남지 않는다.
    #[test]
    fn masked_text_has_no_detected_values(text in any_text()) {
        let r = mask(&text);
        let mut values: Vec<&String> = r.mapping.values().collect();
        values.sort_by_key(|v| std::cmp::Reverse(v.len()));
        for v in values {
            // 매핑 값이 다른 토큰 안에 우연히 들어가는 경우(예: 숫자 한 자리)는 없음 — 최소 PII 길이 > 토큰 숫자
            prop_assert!(!r.text.contains(v.as_str()), "원본 {v:?}가 마스킹 결과에 남음: {:?}", r.text);
        }
    }

    /// 같은 값이 한 번은 탐지되는 모양으로, 한 번은 앞뒤에 숫자·문자가 붙어 탐지되지 않는 모양으로
    /// 나와도 두 곳 모두 가려져야 한다. (cargo-fuzz가 찾은 누출: `6@8542574-534197 … 42574-534197`)
    #[test]
    fn every_occurrence_of_detected_value_is_masked(
        v in prop_oneof![valid_rrn(), valid_mobile(), valid_card()],
        pre in "[0-9A-Za-z]{1,3}", post in "[0-9A-Za-z]{0,3}",
        a in filler(), b in filler(),
    ) {
        let text = format!("{a} {v} {b} {pre}{v}{post}");
        let r = mask(&text);
        prop_assert!(!r.text.contains(v.as_str()), "값 {v:?}가 남음: {:?}", r.text);
        prop_assert_eq!(unmask(&r.text, &r.mapping), text);
    }

    /// 복원은 단일 패스여야 한다: 복원된 값 안의 토큰 모양 문자열을 다시 치환하면 안 된다.
    #[test]
    fn unmask_is_single_pass(n in 1usize..5) {
        let mut mapping = HashMap::new();
        for i in 1..=n {
            // ${A_001} → "${A_002}", ${A_002} → "${A_003}" ... 연쇄
            mapping.insert(format!("${{A_{i:03}}}"), format!("${{A_{:03}}}", i + 1));
        }
        let out = unmask("${A_001}", &mapping);
        prop_assert_eq!(out, "${A_002}");
    }

    /// 주변 문장이 무엇이든, 그 안에 넣은 유효한 PII는 전부 가려진다 (재현율 불변식).
    #[test]
    fn embedded_pii_is_always_detected(
        pre in filler(), post in filler(),
        pii in prop_oneof![valid_rrn(), valid_mobile(), valid_card()],
    ) {
        let text = format!("{pre}{pii}{post}");
        let at = pre.len();
        let covered = Detector::new()
            .detect(&text)
            .iter()
            .any(|m| m.start <= at && m.end >= at + pii.len());
        prop_assert!(covered, "놓침: {text:?}");
    }

    /// 전각·제로폭·대시 변형으로 바꿔 써도 같은 PII로 탐지된다 (정규화 불변식).
    #[test]
    fn obfuscated_pii_is_detected(pii in prop_oneof![valid_rrn(), valid_mobile()], style in 0u8..3) {
        let obf: String = match style {
            0 => pii.chars().map(|c| match c {
                '0'..='9' => char::from_u32(0xFF10 + (c as u32 - '0' as u32)).unwrap(),
                '-' => '－',
                c => c,
            }).collect(),
            1 => pii.chars().flat_map(|c| [c, '\u{200B}']).collect(),
            _ => pii.replace('-', "–"),
        };
        let text = format!("번호 {obf} 입니다");
        let m = Detector::new().detect(&text);
        prop_assert_eq!(m.len(), 1, "{:?} → {:?}", text, m);
        let core = obf.trim_end_matches('\u{200B}');
        let found = m[0].matched_text.contains(core);
        prop_assert!(found, "원본 {:?} 대신 {:?}", core, m[0].matched_text);
    }

    /// 정규화 → 원본 오프셋 매핑: 정규화 텍스트 전체는 원본 전체에 대응하고 범위를 벗어나지 않는다.
    #[test]
    fn normalize_maps_back_into_bounds(text in any_text()) {
        let n = normalize(&text);
        let (s, e) = n.to_original(0, n.text.len());
        prop_assert!(s <= e && e <= text.len());
        prop_assert!(text.is_char_boundary(s) && text.is_char_boundary(e));
    }

    /// JS로 넘기는 UTF-16 오프셋으로 자르면 matched_text와 정확히 같다.
    #[test]
    fn utf16_offsets_slice_correctly(text in any_text()) {
        let units: Vec<u16> = text.encode_utf16().collect();
        let v: serde_json::Value = serde_json::from_str(&detect_json_utf16(&text)).unwrap();
        for m in v.as_array().unwrap() {
            let s = m["start"].as_u64().unwrap() as usize;
            let e = m["end"].as_u64().unwrap() as usize;
            prop_assert!(s < e && e <= units.len());
            prop_assert_eq!(String::from_utf16(&units[s..e]).unwrap(), m["matched_text"].as_str().unwrap());
        }
    }
}

/// 알려진 한계를 문서화하는 테스트: 원문에 이미 `${EMAIL_001}` 같은 문자열이 있으면,
/// 같은 요청에서 발급된 토큰과 이름이 겹쳐 복원 시 그 자리에 PII가 들어간다.
/// 같은 요청·같은 클라이언트 안의 값이라 테넌트 간 유출은 아니다 (SECURITY.md "남는 위험").
#[test]
fn literal_token_in_input_collides_known_limitation() {
    let text = "참고: ${EMAIL_001} / 실제 메일 a@b.kr";
    let r = mask(text);
    assert_eq!(r.text, "참고: ${EMAIL_001} / 실제 메일 ${EMAIL_001}");
}
