/** 탐지 종류의 한국어 이름과, 표 머리글로 종류를 알아내는 규칙 */

const LABELS: Record<string, string> = {
  PERSON: '이름', ADDRESS: '주소', PHONE: '전화번호', EMAIL: '이메일', RRN: '주민번호', ARN: '외국인번호',
  BIRTH: '생년월일', BANK_ACCOUNT: '계좌번호', CREDIT_CARD: '카드번호', PASSPORT: '여권번호', DRIVER_LICENSE: '면허번호',
  BRN: '사업자번호', CRN: '법인번호', IPV4: 'IP주소', IPV6: 'IP주소', HEALTH_INSURANCE: '건강보험번호', POSTAL_CODE: '우편번호',
  PATIENT_ID: '환자번호', PRESCRIPTION_ID: '처방번호', CLINICAL_TRIAL_ID: '임상시험번호', DIAGNOSIS_CODE: '진단코드',
  LOAN_NUMBER: '대출번호', CRYPTO_WALLET: '지갑주소',
};

export const kindLabel = (type: string): string => LABELS[type] ?? '가림';

/** 휴대전화와 일반전화는 사용자에게 같은 종류로 보인다 */
export const canonicalType = (type: string): string => (type.startsWith('PHONE_') ? 'PHONE' : type);

const NOT_A_PERSON =
  /상품|제품|품목|파일|회사|업체|기관|학교|은행|매장|부서|팀|브랜드|프로젝트|옵션|도메인|서버|모델|시트|강좌|과목|행사|지역|건물|product|file|company|item|bank|team|brand|event|project/;

/** 앞에서부터 처음 맞는 규칙을 쓴다. "이메일 주소"가 주소로 잡히지 않게 주소는 뒤에 둔다 */
const HEADERS: Array<[RegExp, string]> = [
  [/(이메일|메일|e-?mail)(주소|address)?$/, 'EMAIL'],
  [/^ip(주소|address)?$/, 'IPV4'],
  [/(주민(등록)?번호|주민등록)$/, 'RRN'],
  [/외국인(등록)?번호$/, 'ARN'],
  [/(생년월일|생일|birth(day|date)?|dateofbirth|dob)$/, 'BIRTH'],
  [/(계좌|계좌번호|accountn(o|umber))$/, 'BANK_ACCOUNT'],
  [/카드번호$/, 'CREDIT_CARD'],
  [/여권번호$/, 'PASSPORT'],
  [/면허번호$/, 'DRIVER_LICENSE'],
  [/사업자(등록)?번호$/, 'BRN'],
  [/(환자|차트|병록)번호$/, 'PATIENT_ID'],
  [/(우편번호|zipcode|postalcode)$/, 'POSTAL_CODE'],
  [/(전화|휴대폰|휴대전화|핸드폰|연락처|모바일|^hp|phone|^mobile|^tel)(번호|number|no)?$/, 'PHONE'],
  [/(주소|거주지|배송지|address)$/, 'ADDRESS'],
  [/(이름|성명|성함|닉네임|고객명|회원명|환자명|학생명|직원명|사원명|수취인명?|수령인명?|수령자명?|받는분|받는사람|보내는분|보내는사람|주문자명?|구매자명?|예금주명?|신청인명?|신청자명?|담당자명?|보호자명?|대표자명?|작성자명?|참가자명?|참석자명?|계약자명?|입금자명?)$/, 'PERSON'],
  [/^((full|first|last|customer|user|contact|employee|student|patient)?name|user)$/, 'PERSON'],
];

export function headerKind(text: string): string | undefined {
  const t = text.replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/[\s*:：_./-]/g, '').toLowerCase();
  if (t.length < 2 || t.length > 20) return undefined;
  const type = HEADERS.find(([re]) => re.test(t))?.[1];
  return type === 'PERSON' && NOT_A_PERSON.test(t) ? undefined : type;
}

/** 가릴 내용이 없는 칸 */
export const isPlaceholder = (text: string): boolean =>
  !/[\p{L}\p{N}]/u.test(text) || /^(없음|무|미정|미입력|미상|해당\s*없음|비공개|n\/?a|null|none|합계|총계|소계|계|평균|total)$/i.test(text.trim());
