//! 마스킹 / 언마스킹 — 탐지된 PII를 토큰으로 치환하고, 역치환을 위한 매핑 반환.
//!
//! Gateway 동작 흐름:
//! 1) 클라이언트가 보낸 텍스트 → `mask()` → 마스킹된 텍스트 + 매핑
//! 2) 매핑은 요청 처리 동안 메모리에만 보관 (저장하지 않음)
//! 3) LLM 응답 받음 → 매핑으로 `unmask()` → 클라이언트에 원본 복원본 전달

use crate::detector::Detector;
use crate::types::{EntityType, PiiMatch};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// 마스킹 결과
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaskResult {
    /// 마스킹이 적용된 텍스트
    pub text: String,
    /// 토큰 → 원본 매핑 (언마스킹용)
    pub mapping: HashMap<String, String>,
    /// 탐지된 PII 메타데이터 (감사 로그용 — 원본 X)
    pub audit_entries: Vec<AuditEntry>,
}

/// 감사 로그 한 줄 — 원본 PII는 절대 포함 X
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub entity_type: String,
    pub token: String,
    pub start: usize,
    pub end: usize,
    pub confidence: f32,
}

/// 텍스트의 모든 PII를 토큰으로 치환.
///
/// 토큰 형식: `${ENTITY_TYPE_NNN}` (예: `${RRN_001}`, `${EMAIL_002}`)
/// - 같은 원본 PII는 같은 토큰을 받음 (텍스트 내 중복 제거)
pub fn mask(text: &str) -> MaskResult {
    mask_with_detector(text, &Detector::new())
}

/// 같은 값의 다른 출현까지 가리는 최소 길이 (문자 수). 짧은 값까지 쓸면 평범한 단어가 가려진다.
pub const PROPAGATE_MIN_CHARS: usize = 6;

/// 탐지된 값이 텍스트의 다른 곳에도 나오면 그 위치도 같은 타입의 매치로 추가한다.
///
/// 예: `6@8542574-534197 … 42574-534197`에서 뒤쪽은 계좌 모양이라 탐지되지만, 앞쪽은 숫자가
/// 앞에 붙어 패턴에 안 맞는다. 뒤쪽만 가리면 앞쪽에 같은 값이 그대로 남는다 (cargo-fuzz가 발견).
/// 한 번 PII로 판정된 값은 모양과 관계없이 모든 출현을 가린다.
/// 탐지된 구간이 우선이고, 겹치는 후보는 버린다.
pub fn propagate_known_values(text: &str, matches: Vec<PiiMatch>) -> Vec<PiiMatch> {
    let mut kept: Vec<PiiMatch> = matches;
    let mut candidates: Vec<PiiMatch> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in &kept {
        if m.matched_text.chars().count() < PROPAGATE_MIN_CHARS || !seen.insert(m.matched_text.clone()) {
            continue;
        }
        // 겹치는 출현까지 모두 찾는다 (`match_indices`는 겹치는 출현을 건너뛴다 — 퍼저가 발견)
        let mut from = 0;
        while let Some(i) = text[from..].find(m.matched_text.as_str()) {
            let pos = from + i;
            let mut c = m.clone();
            c.start = pos;
            c.end = pos + m.matched_text.len();
            candidates.push(c);
            from = pos + text[pos..].chars().next().map_or(1, char::len_utf8);
        }
    }
    // 앞에서부터, 같은 위치면 긴 값 먼저
    candidates.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    for c in candidates {
        if kept.iter().all(|k| c.end <= k.start || k.end <= c.start) {
            kept.push(c);
        }
    }
    kept.sort_by_key(|m| m.start);
    kept
}

pub fn mask_with_detector(text: &str, detector: &Detector) -> MaskResult {
    let matches = propagate_known_values(text, detector.detect(text));

    // 원본 PII → 토큰 매핑 (중복 제거용)
    let mut value_to_token: HashMap<(EntityType, String), String> = HashMap::new();
    let mut mapping: HashMap<String, String> = HashMap::new();
    let mut counters: HashMap<EntityType, usize> = HashMap::new();
    let mut audit: Vec<AuditEntry> = Vec::with_capacity(matches.len());

    // 끝에서부터 치환 — 인덱스 안 깨지게
    let mut out = text.to_string();
    let mut matches_rev: Vec<&PiiMatch> = matches.iter().collect();
    matches_rev.sort_by(|a, b| b.start.cmp(&a.start));

    for m in &matches_rev {
        let key = (m.entity_type, m.matched_text.clone());
        let token = value_to_token.entry(key).or_insert_with(|| {
            let n = counters.entry(m.entity_type).or_insert(0);
            *n += 1;
            let token = format!("${{{}_{:03}}}", m.entity_type.as_str(), n);
            mapping.insert(token.clone(), m.matched_text.clone());
            token
        });
        out.replace_range(m.start..m.end, token);
    }

    for m in &matches {
        // audit는 정방향 순서로 기록
        let key = (m.entity_type, m.matched_text.clone());
        if let Some(token) = value_to_token.get(&key) {
            audit.push(AuditEntry {
                entity_type: m.entity_type.as_str().to_string(),
                token: token.clone(),
                start: m.start,
                end: m.end,
                confidence: m.score(),
            });
        }
    }

    MaskResult {
        text: out,
        mapping,
        audit_entries: audit,
    }
}

/// 마스킹된 텍스트의 토큰을 원본으로 복원.
///
/// LLM 응답에서 토큰이 그대로 살아 돌아왔을 때 (잘 학습된 LLM이면 보존함) 원본 복원.
///
/// 한 번의 왼쪽→오른쪽 스캔으로 치환한다. 토큰마다 `replace`를 반복하면, 복원된 값 안에
/// 토큰 모양 문자열이 있을 때 그것까지 다시 치환된다 (속성 테스트 `unmask_is_single_pass`가 발견).
pub fn unmask(text: &str, mapping: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("${") {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        if let Some(j) = tail.find('}') {
            if let Some(original) = mapping.get(&tail[..=j]) {
                out.push_str(original);
                rest = &tail[j + 1..];
                continue;
            }
        }
        out.push_str("${");
        rest = &tail[2..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mask_roundtrip_email() {
        let text = "문의: hong@example.com 으로 연락주세요";
        let result = mask(text);
        assert!(result.text.contains("${EMAIL_001}"));
        assert!(!result.text.contains("hong@example.com"));
        let restored = unmask(&result.text, &result.mapping);
        assert_eq!(restored, text);
    }

    #[test]
    fn test_mask_propagates_to_undetected_occurrence() {
        // cargo-fuzz 발견 입력 (fuzz/seeds/regression-propagate)
        let text = "국민<-은행 계좌 6@8542574-534197 h42574-534197 hongo z회신";
        let r = mask(text);
        assert!(!r.text.contains("42574-534197"), "{}", r.text);
        assert_eq!(r.text.matches("${BANK_ACCOUNT_001}").count(), 2);
        assert_eq!(unmask(&r.text, &r.mapping), text);
    }

    #[test]
    fn test_mask_propagates_to_overlapping_occurrence() {
        // cargo-fuzz 발견 입력의 핵심: 같은 값의 두 출현이 한 글자 겹침
        let text = "농협 8888010500000 농협~88880105000000105000000";
        let r = mask(text);
        for v in r.mapping.values() {
            assert!(!r.text.contains(v.as_str()), "{v} 남음: {}", r.text);
        }
        assert_eq!(unmask(&r.text, &r.mapping), text);
    }

    #[test]
    fn test_mask_dedup() {
        // 같은 PII가 두 번 등장하면 같은 토큰을 받아야 함
        let text = "전화 010-1234-5678 또는 010-1234-5678 로";
        let result = mask(text);
        let occurrences = result.text.matches("${PHONE_MOBILE_001}").count();
        assert_eq!(occurrences, 2);
        // 매핑은 1개만
        assert_eq!(result.mapping.len(), 1);
    }

    #[test]
    fn test_mask_multiple_types() {
        let text = "이름 홍길동, 이메일 hong@test.com, 전화 010-1234-5678";
        let result = mask(text);
        assert!(result.text.contains("${EMAIL_001}"));
        assert!(result.text.contains("${PHONE_MOBILE_001}"));
        let restored = unmask(&result.text, &result.mapping);
        assert_eq!(restored, text);
    }

    #[test]
    fn test_audit_no_original_pii() {
        // 감사 로그에는 원본 PII 값이 절대 없어야 함
        let text = "주민번호 800101-1234567 입니다";
        let result = mask(text);
        for entry in &result.audit_entries {
            assert!(
                !serde_json::to_string(entry).unwrap().contains("1234567"),
                "감사 로그에 원본 PII 누출!"
            );
        }
    }
}
