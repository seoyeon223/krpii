/**
 * 내장 모델이 이름으로 잘못 찾은 일반 단어 거르기.
 *
 * 놓친 이름은 그대로 LLM으로 나가지만, 잘못 가린 단어는 답변 품질만 떨어뜨린다. 그래서 좁게 거른다:
 *   - 찾은 범위의 모든 어절이 목록에 있을 때만 버린다 (조사는 떼고 비교).
 *   - 실제 이름으로도 쓰이는 말(하나, 지연, 보람, 우리, 지혜 등)은 목록에 넣지 않는다.
 *   - 뒤에 호칭이 오거나 앞에 이름 항목이 있으면 목록에 있어도 가린다.
 * 단어를 더할 때는 benchmark/klue 로 인명 재현율이 떨어지지 않는지 확인할 것.
 */

const COMMON = new Set(
  `영화 드라마 배우 가수 감독 주연 조연 주인공 시나리오 소재 영상 동영상 카메라 라디오 노래 오페라 코미디 코미디언
   개그우먼 탤런트 연인 여왕 영웅 청춘 교훈 평론 카리스마 미니시리즈 힙합 재미 표현 수준 모범 시늉 행진 배경 이미지 모델
   시민 국민 경찰 해경 교수 선수 선수단 취재진 경영자 경영진 임원 소유주 청소년 어린이 평론가 기자 직원 고객 고객님 환자
   보호자 담당자 예금주 수취인 신청인 의사 간호사 상담원 관리자 사용자 개발자
   지진 강진 화재 논란 개혁 혁신 경제 심리 변동 고민 진심 우연 이유 경우 우선 순서 민원 법안 규탄 허가 현지 현지시각 지하
   신규 구현 미구현 재현 재현율 테스트 정규식 탐지 누락 헤드라인 메시지 서버 핸들러 엔진 업그레이드 디스플레이
   더욱 이미 마치 깜짝 펑펑 왠지 이런 다른 어린 최고 최신 오늘 내일 어제 이달 중순 모두 서로 위해 겸 이 그 저
   숨진 전해진 빨라진 나온 지옥같은 흥미진진 흥미진진해서
   미국 영국 북한 한미 러시아 우크라이나 이스라엘 이탈리아 멕시코 프랑스 루마니아 아르헨티나 리비아 아시아 오세아니아
   남아프리카 할리우드 헐리우드 샌프란시스코 루이지애나 뮌헨 후쿠시마 은메달 배드민턴 수영장`.split(/\s+/),
);

/** 개발 문서·로그에 흔한 약어. KIM, LEE처럼 대문자 이름도 있어서 "대문자면 버린다" 같은 규칙은 쓰지 않는다 */
const LATIN = new Set(
  `ner pii llm api sdk url json http sql cpu gpu wasm docker rust python openai anthropic luhn issues zod who noaa iarc`.split(' '),
);

const PARTICLE = /(?:이라는|라는|에서|에게|으로|이랑|까지|부터|은|는|이|가|을|를|의|에|도|로|과|와|만|랑)$/;
const HONORIFIC_AFTER = /^\s*(?:님|씨|군|양|선생|교수|원장|과장|부장|차장|대리|팀장|대표|이사|사원|간호사|의사|환자|고객)(?![가-힣]{2})/;
const NAME_FIELD_BEFORE = /(?:이름|성명|성함|예금주|수취인|신청인|환자명|고객명|담당자명?|보호자)\s*[:：=]\s*$/;

const NAME_CONTEXT_AFTER = /^\s*(?:님|씨|군|양|선생|교수|원장|과장|부장|차장|대리|팀장|대표|이사|사원|간호사|의사|환자|고객|기사|주임|실장)(?![가-힣]{2})/;
const NAME_CONTEXT_BEFORE =
  /(?:이름|성명|성함|예금주|수취인|신청인|환자명?|고객명?|담당|담당자명?|보호자|받는 분|보내는 분|입사자|명의자)\s*[:：=]?\s*$/;
/** 성 + 두 글자 (+ 조사·호칭) */
const FULL_NAME =
  /^[김이박최정강조윤장임한오서신권황안송류유전홍고문양손배백허남심노하곽성차주우구민나진지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용][가-힣]{2}(?:이라는|라는|에게서|에게|한테|에서|이랑|이가|으로|까지|부터|은|는|이|가|을|를|의|에|도|로|과|와|만|랑|씨|님|군|양)?$/;

/**
 * 모델이 찾은 이름을 받아들일 최소 확신(이름표 점수 - O 점수). 이름이 올 자리일수록 낮게 잡는다.
 * 값은 학습에 쓰지 않은 KLUE train 일부와 KDPII valid로 골랐다 (ner-train/README.md).
 */
export function minNameMargin(text: string, start: number, end: number): number {
  if (NAME_CONTEXT_AFTER.test(text.slice(end, end + 8))) return 0;
  if (NAME_CONTEXT_BEFORE.test(text.slice(Math.max(0, start - 12), start))) return 0;
  return FULL_NAME.test(text.slice(start, end)) ? 1 : 2;
}

function isCommon(word: string): boolean {
  return COMMON.has(word) || COMMON.has(word.replace(PARTICLE, '')) || LATIN.has(word.toLowerCase());
}

export function isLikelyCommonWord(text: string, start: number, end: number): boolean {
  if (HONORIFIC_AFTER.test(text.slice(end, end + 8))) return false;
  if (NAME_FIELD_BEFORE.test(text.slice(Math.max(0, start - 12), start))) return false;
  const words = text.slice(start, end).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length > 0 && words.every(isCommon);
}
