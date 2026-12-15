//! # krpii-detect
//!
//! 한국 PII 탐지/마스킹 라이브러리.
//! Cloudflare Workers (WASM) 또는 일반 Rust 서버에서 사용 가능.
//!
//! ## 사용 예
//!
//! ```
//! use krpii_detect::{mask, unmask};
//!
//! let text = "연락처: 010-1234-5678 hong@example.com";
//! let result = mask(text);
//! assert_eq!(result.text, "연락처: ${PHONE_MOBILE_001} ${EMAIL_001}");
//! let restored = unmask(&result.text, &result.mapping);
//! assert_eq!(restored, text);
//! ```

pub mod checksum;
pub mod detector;
pub mod mask;
pub mod normalize;
pub mod patterns;
pub mod types;

pub use detector::Detector;
pub use mask::{mask, mask_with_detector, unmask, AuditEntry, MaskResult};
pub use types::{Confidence, DetectOptions, EntityType, PiiMatch};

use serde::Serialize;

/// JS(게이트웨이)로 넘기는 탐지 결과 한 건.
///
/// Rust 쪽 오프셋은 UTF-8 바이트 단위지만 JS 문자열 인덱스는 UTF-16 코드 유닛 단위라서
/// 그대로 넘기면 한글이 섞인 텍스트에서 마스킹 위치가 어긋난다. 여기서 변환한다.
#[derive(Debug, Serialize)]
pub struct JsMatch {
    pub entity_type: EntityType,
    /// UTF-16 코드 유닛 오프셋 (JS `String.prototype.slice`와 같은 단위)
    pub start: usize,
    pub end: usize,
    pub matched_text: String,
    pub confidence: f32,
    pub checksum_valid: Option<bool>,
}

/// 탐지 결과를 UTF-16 오프셋으로 변환한 JSON 문자열로 반환.
pub fn detect_json_utf16(input: &str) -> String {
    let matches = Detector::new().detect(input);
    let out: Vec<JsMatch> = matches
        .into_iter()
        .map(|m| JsMatch {
            entity_type: m.entity_type,
            start: utf16_offset(input, m.start),
            end: utf16_offset(input, m.end),
            confidence: m.score(),
            checksum_valid: m.checksum_valid,
            matched_text: m.matched_text,
        })
        .collect();
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_string())
}

/// UTF-8 바이트 오프셋 → UTF-16 코드 유닛 오프셋
fn utf16_offset(text: &str, byte_idx: usize) -> usize {
    text[..byte_idx].chars().map(char::len_utf16).sum()
}

// ─────────────────────────────────────────────────────────────
// WASM 바인딩 (feature = "wasm")
// ─────────────────────────────────────────────────────────────

#[cfg(feature = "wasm")]
mod wasm_api {
    use super::*;
    use wasm_bindgen::prelude::*;

    /// 탐지만 수행 (마스킹 X). 게이트웨이가 쓰는 진입점.
    /// 반환: JsMatch 배열 JSON (오프셋은 UTF-16 단위)
    #[wasm_bindgen]
    pub fn detect_text(input: &str) -> String {
        detect_json_utf16(input)
    }

    /// 텍스트의 PII를 마스킹하고 JSON 결과를 반환 (단독 사용용).
    #[wasm_bindgen]
    pub fn mask_text(input: &str) -> String {
        let result = mask(input);
        serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string())
    }

    /// 마스킹된 텍스트와 매핑 JSON을 받아 원본 복원 (단독 사용용).
    #[wasm_bindgen]
    pub fn unmask_text(masked: &str, mapping_json: &str) -> String {
        let mapping: std::collections::HashMap<String, String> =
            serde_json::from_str(mapping_json).unwrap_or_default();
        unmask(masked, &mapping)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_offsets_match_js_indices() {
        // "환자 " = 3 UTF-16 유닛, 바이트로는 7
        let text = "환자 010-1234-5678";
        let json = detect_json_utf16(text);
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v[0]["entity_type"], "PHONE_MOBILE");
        assert_eq!(v[0]["start"], 3);
        assert_eq!(v[0]["end"], 16);
    }

    #[test]
    fn utf16_offsets_with_astral_chars() {
        // 이모지는 UTF-16에서 2유닛
        let text = "😀 010-1234-5678";
        let v: serde_json::Value = serde_json::from_str(&detect_json_utf16(text)).unwrap();
        assert_eq!(v[0]["start"], 3);
    }
}
