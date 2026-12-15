//! 마스킹 퍼징: 마스킹 → 복원이 원문을 그대로 되돌리고, 마스킹 결과에 원본 값이 남지 않아야 한다.
#![no_main]
use krpii_detect::{mask, unmask};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };
    // 원문에 토큰 모양 문자열이 있으면 이름이 겹치는 알려진 한계 (tests/properties.rs 참고)
    if text.contains("${") {
        return;
    }
    let r = mask(text);
    assert_eq!(unmask(&r.text, &r.mapping), text);
    for v in r.mapping.values() {
        assert!(!r.text.contains(v.as_str()), "value left in masked text");
    }
});
