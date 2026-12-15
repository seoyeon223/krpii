/**
 * 단위 테스트 — Stage 1 (Rust/WASM) + 마스킹 라운드트립.
 *
 * 실행:
 *   npm run build:wasm   # 최초 1회 (Rust + wasm-pack 필요)
 *   npm test
 */

import { beforeAll, describe, it, expect } from 'vitest';
import { detectStage1 as detectStage1Fallback } from '../src/lib/stage1';
import { mask, MaskingSession, unmask } from '../src/lib/masking';
import { initStage1ForTests } from './helpers/wasm';

beforeAll(async () => {
  await initStage1ForTests();
});

describe('Stage1 정규식 탐지', () => {
  it('이메일 + 휴대폰 탐지', () => {
    const text = '문의: hong@hospital.kr 또는 010-1234-5678';
    const matches = detectStage1Fallback(text);
    const types = matches.map((m) => m.entity_type);
    expect(types).toContain('EMAIL');
    expect(types).toContain('PHONE_MOBILE');
  });

  it('주민번호 - 형식만 맞으면 fail-safe로 탐지', () => {
    const text = '주민번호: 800101-1234567';
    const matches = detectStage1Fallback(text);
    expect(matches.some((m) => m.entity_type === 'RRN')).toBe(true);
    // 컨텍스트 키워드 있으므로 신뢰도 ≥ 0.95
    const rrn = matches.find((m) => m.entity_type === 'RRN')!;
    expect(rrn.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('잘못된 날짜 주민번호는 탐지 안 됨', () => {
    const text = '801301-1234567'; // 13월
    const matches = detectStage1Fallback(text);
    expect(matches.find((m) => m.entity_type === 'RRN')).toBeUndefined();
  });

  it('BRN은 체크섬 통과해야만 탐지', () => {
    // 220-81-83676: 체크섬을 통과하는 공개 예시 번호
    const text = '사업자 220-81-83676';
    const matches = detectStage1Fallback(text);
    expect(matches.some((m) => m.entity_type === 'BRN')).toBe(true);
  });

  it('Luhn 통과 신용카드만 탐지', () => {
    const text = '카드: 4532-0151-1283-0366 또는 4532-0151-1283-0367';
    const matches = detectStage1Fallback(text);
    const cards = matches.filter((m) => m.entity_type === 'CREDIT_CARD');
    expect(cards.length).toBe(1);
    expect(cards[0].matched_text).toContain('0366');
  });
});

describe('마스킹 라운드트립', () => {
  it('이메일 마스킹 후 복원', () => {
    const original = '연락처 hong@example.com 입니다';
    const matches = detectStage1Fallback(original);
    const result = mask(original, matches);
    expect(result.text).toContain('${EMAIL_001}');
    expect(result.text).not.toContain('hong@example.com');
    const restored = unmask(result.text, result.mapping);
    expect(restored).toBe(original);
  });

  it('같은 PII 두 번 — 같은 토큰', () => {
    const original = '전화 010-1234-5678, 다시 010-1234-5678';
    const matches = detectStage1Fallback(original);
    const result = mask(original, matches);
    const occurrences = (result.text.match(/\$\{PHONE_MOBILE_001\}/g) || []).length;
    expect(occurrences).toBe(2);
    expect(Object.keys(result.mapping).length).toBe(1);
  });

  it('마스킹 매핑에 원본 PII 보존 (응답 복원용)', () => {
    const original = '주민번호 800101-1234567';
    const matches = detectStage1Fallback(original);
    const result = mask(original, matches);
    // 매핑에는 원본이 있어야 함 (메모리 내 임시, KV는 암호화 저장)
    expect(Object.values(result.mapping)).toContain('800101-1234567');
  });

  it('PII 없을 때 마스킹 결과 동일', () => {
    const text = '안녕하세요 일반 텍스트입니다';
    const result = mask(text, []);
    expect(result.text).toBe(text);
    expect(result.mapping).toEqual({});
  });

  it('여러 타입 동시 마스킹 + 복원', () => {
    const original =
      '이름은 홍길동, 사업자 220-81-83676, 이메일 hong@biz.kr, 전화 010-1234-5678';
    const matches = detectStage1Fallback(original);
    const result = mask(original, matches);
    expect(result.text).toContain('${BRN_001}');
    expect(result.text).toContain('${EMAIL_001}');
    expect(result.text).toContain('${PHONE_MOBILE_001}');
    const restored = unmask(result.text, result.mapping);
    expect(restored).toBe(original);
  });
});

describe('토큰 부분매치 안전', () => {
  it('10번째 토큰이 1번째 안에 포함되면 안 됨', () => {
    // 같은 텍스트에 10개 이상의 다른 이메일이 있는 경우
    const emails = Array.from({ length: 12 }, (_, i) => `user${i}@test.kr`).join(', ');
    const matches = detectStage1Fallback(emails);
    const result = mask(emails, matches);
    const restored = unmask(result.text, result.mapping);
    expect(restored).toBe(emails);
  });
});

describe('WASM 오프셋 (UTF-8 바이트 → UTF-16)', () => {
  it('한글 뒤에 오는 PII의 위치가 JS 인덱스와 일치', () => {
    const text = '환자분 홍길동님 연락처는 010-1234-5678 입니다';
    const [m] = detectStage1Fallback(text);
    expect(text.slice(m.start, m.end)).toBe('010-1234-5678');
  });

  it('이모지(서로게이트 쌍) 뒤에서도 위치 일치', () => {
    const text = '🙂🙂 메일 hong@example.com';
    const [m] = detectStage1Fallback(text);
    expect(text.slice(m.start, m.end)).toBe('hong@example.com');
  });

  it('체크섬 결과가 Rust 탐지기에서 그대로 전달됨', () => {
    const [valid] = detectStage1Fallback('800101-1000008');
    const [invalid] = detectStage1Fallback('800101-1000007');
    expect(valid.checksum_valid).toBe(true);
    expect(invalid.checksum_valid).toBe(false);
  });
});

describe('MaskingSession', () => {
  it('세션 밖에서 만든 토큰은 복원하지 않음', () => {
    const s = new MaskingSession();
    s.mask('메일 a@b.kr', detectStage1Fallback('메일 a@b.kr'));
    expect(s.unmask('${EMAIL_001} ${EMAIL_002} ${RRN_001}')).toBe('a@b.kr ${EMAIL_002} ${RRN_001}');
  });

  it('복원된 값 안의 토큰 모양 문자열은 다시 치환되지 않음 (단일 패스)', () => {
    expect(unmask('${A_001}', { '${A_001}': '${B_001}', '${B_001}': 'x' })).toBe('${B_001}');
  });
});

describe('정규화(우회 방어) 후에도 원본 위치로 마스킹', () => {
  it('전각 숫자 휴대폰 번호를 원본 문자열 그대로 가리고 복원', () => {
    const original = '연락처 ０１０－１２３４－５６７８ 입니다';
    const r = mask(original, detectStage1Fallback(original));
    expect(r.text).toBe('연락처 ${PHONE_MOBILE_001} 입니다');
    expect(unmask(r.text, r.mapping)).toBe(original);
  });

  it('제로폭 문자가 끼어든 주민번호도 통째로 가림', () => {
    const original = '주민번호 800101\u200B-1000008';
    const r = mask(original, detectStage1Fallback(original));
    expect(r.text).toBe('주민번호 ${RRN_001}');
  });
});

describe('Stage 2로 보내는 텍스트 최소화', () => {
  it('Stage 1 PII를 같은 길이의 #으로 지움 (오프셋 보존)', async () => {
    const { redactSpans } = await import('../src/lib/detection');
    const text = '홍길동 010-1234-5678 강남구';
    const out = redactSpans(text, detectStage1Fallback(text));
    expect(out).toBe('홍길동 ############# 강남구');
    expect(out.length).toBe(text.length);
  });
});
