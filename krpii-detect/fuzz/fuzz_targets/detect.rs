//! 탐지기 퍼징: 어떤 바이트열(UTF-8로 해석)을 넣어도
//! 패닉 없이, 오프셋이 유효하고, UTF-16 변환 결과가 원문과 일치해야 한다.
#![no_main]
use krpii_detect::{detect_json_utf16, Detector};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };

    let matches = Detector::new().detect(text);
    let mut prev_end = 0;
    for m in &matches {
        assert!(m.start < m.end && m.end <= text.len());
        assert!(text.is_char_boundary(m.start) && text.is_char_boundary(m.end));
        assert_eq!(&text[m.start..m.end], m.matched_text);
        assert!(m.start >= prev_end, "overlap");
        prev_end = m.end;
    }

    let units: Vec<u16> = text.encode_utf16().collect();
    let v: serde_json::Value = serde_json::from_str(&detect_json_utf16(text)).unwrap();
    for m in v.as_array().unwrap() {
        let s = m["start"].as_u64().unwrap() as usize;
        let e = m["end"].as_u64().unwrap() as usize;
        assert_eq!(String::from_utf16(&units[s..e]).unwrap(), m["matched_text"].as_str().unwrap());
    }
});
