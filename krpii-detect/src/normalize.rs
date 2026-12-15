//! 탐지 전 텍스트 정규화 — 값싼 우회 기법 무력화.
//!
//! 벤치마크(benchmark/evasion.py)에서 아래 기법은 정규화 전 탐지율 0%였다.
//!   - 제로폭 문자 삽입 (U+200B 등)
//!   - 전각 숫자/하이픈 (`０１０－…`), 대시 변형 (`–`, `—`, `‐` …)
//!   - 숫자 사이 구분자 변경 (`/`, `~`, `·`)
//!   - 숫자 한 글자마다 띄어쓰기 (`0 1 0 - 1 2 3 4 …`)
//!
//! 정규화된 텍스트에서 탐지하고, 오프셋 매핑으로 **원본 텍스트 위치**를 돌려준다.
//! 마스킹·복원은 언제나 원본 문자열 기준이다.
//!
//! 의도적으로 하지 않는 것 (SECURITY.md 참고):
//!   - 유사 문자(O→0, l→1): 일반 영문 단어를 숫자로 바꿔 오탐을 만든다
//!   - 한글 숫자(공일공…): "일이 있어서" 같은 일반 문장과 구분이 어렵다
//!   - base64 등 인코딩 해제: 인코딩 종류가 끝이 없다

/// 정규화 결과. `starts[i]`/`ends[i]`는 정규화 텍스트의 바이트 위치 i에 대응하는 원본 바이트 위치.
pub struct Normalized {
    pub text: String,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

impl Normalized {
    /// 정규화 텍스트의 [start, end) → 원본 텍스트의 [start, end)
    ///
    /// 빈 구간은 원본에서도 빈 구간(위치 `starts[start]`)으로 돌려준다. 그렇지 않으면
    /// 제거된 문자(제로폭)만 있는 입력에서 start > end 가 된다 (속성 테스트가 발견).
    pub fn to_original(&self, start: usize, end: usize) -> (usize, usize) {
        if start >= end {
            let p = self.starts[start];
            return (p, p);
        }
        (self.starts[start], self.ends[end])
    }
}

#[derive(Clone, Copy)]
struct Ch {
    c: char,
    o_start: usize,
    o_end: usize,
    keep: bool,
}

fn is_zero_width(c: char) -> bool {
    matches!(c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}' | '\u{FEFF}' | '\u{00AD}')
}

fn fold(c: char) -> char {
    match c {
        '\u{FF10}'..='\u{FF19}' => char::from(b'0' + (c as u32 - 0xFF10) as u8), // 전각 숫자
        '\u{FF0D}' | '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
        | '\u{2212}' | '\u{FE63}' => '-',
        '\u{FF0E}' => '.',
        '\u{FF20}' => '@',
        '\u{3000}' => ' ',
        _ => c,
    }
}

fn is_alt_digit_sep(c: char) -> bool {
    matches!(c, '/' | '~' | '·' | '・' | '∙' | '•' | '_')
}

pub fn normalize(orig: &str) -> Normalized {
    let mut v: Vec<Ch> = orig
        .char_indices()
        .map(|(i, c)| Ch { c: fold(c), o_start: i, o_end: i + c.len_utf8(), keep: !is_zero_width(c) })
        .collect();
    let kept: Vec<usize> = (0..v.len()).filter(|&i| v[i].keep).collect();

    // 숫자 사이의 대체 구분자 → '-'
    for w in kept.windows(3) {
        let (a, b, c) = (v[w[0]].c, v[w[1]].c, v[w[2]].c);
        if a.is_ascii_digit() && c.is_ascii_digit() && is_alt_digit_sep(b) {
            v[w[1]].c = '-';
        }
    }

    // 한 글자씩 띄운 숫자열: [숫자|-] (공백 [숫자|-]) 가 9개 이상 이어지면 공백 제거
    fn is_unit(v: &[Ch], kept: &[usize], k: usize) -> bool {
        v[kept[k]].c.is_ascii_digit() || v[kept[k]].c == '-'
    }
    let mut i = 0;
    while i < kept.len() {
        if !is_unit(&v, &kept, i) {
            i += 1;
            continue;
        }
        let mut j = i;
        let mut units = 1;
        while j + 2 < kept.len() && v[kept[j + 1]].c == ' ' && is_unit(&v, &kept, j + 2) {
            j += 2;
            units += 1;
        }
        if units >= 9 {
            let mut k = i + 1;
            while k < j {
                v[kept[k]].keep = false;
                k += 2;
            }
        }
        i = j + 1;
    }

    let mut text = String::with_capacity(orig.len());
    let mut starts = Vec::with_capacity(orig.len() + 1);
    let mut ends = vec![0usize];
    for ch in v.iter().filter(|c| c.keep) {
        let len = ch.c.len_utf8();
        for _ in 0..len {
            starts.push(ch.o_start);
        }
        ends.extend(std::iter::repeat(ch.o_end).take(len));
        text.push(ch.c);
    }
    starts.push(orig.len());
    Normalized { text, starts, ends }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip(orig: &str, needle: &str) -> String {
        let n = normalize(orig);
        let s = n.text.find(needle).expect("needle in normalized");
        let (os, oe) = n.to_original(s, s + needle.len());
        orig[os..oe].to_string()
    }

    #[test]
    fn plain_text_unchanged() {
        let t = "환자 010-1234-5678 hong@a.kr";
        assert_eq!(normalize(t).text, t);
    }

    #[test]
    fn zero_width_removed_and_mapped_back() {
        let orig = "번호 0\u{200B}1\u{200B}0-1234-5678 끝";
        assert_eq!(roundtrip(orig, "010-1234-5678"), "0\u{200B}1\u{200B}0-1234-5678");
    }

    #[test]
    fn fullwidth_digits() {
        assert_eq!(normalize("０１０－１２３４－５６７８").text, "010-1234-5678");
        assert_eq!(roundtrip("x ０１０－１２３４－５６７８ y", "010-1234-5678"), "０１０－１２３４－５６７８");
    }

    #[test]
    fn alt_separators_between_digits_only() {
        assert_eq!(normalize("800101/1234567").text, "800101-1234567");
        assert_eq!(normalize("010·1234·5678").text, "010-1234-5678");
        assert_eq!(normalize("A/B 테스트").text, "A/B 테스트");
    }

    #[test]
    fn spaced_digits_collapsed_only_when_long() {
        assert_eq!(normalize("0 1 0 - 1 2 3 4 - 5 6 7 8").text, "010-1234-5678");
        assert_eq!(normalize("1 2 3 단계").text, "1 2 3 단계");
    }
}
