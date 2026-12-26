/**
 * 의료·금융 도메인 규칙. krpii-ner/app/domain_rules.py 와 같은 규칙이다.
 * 내장 모델을 쓰면 NER 서버를 거치지 않으므로 여기서도 같은 유형을 찾는다. 한쪽을 고치면 다른 쪽도 고칠 것.
 */

import type { PiiMatch } from '../types';

const RULES: Array<[RegExp, string, number]> = [
  [/(?:환자\s*(?:ID|번호|식별번호)|차트\s*번호|병록\s*번호|MRN)\s*[:：]?\s*([A-Z]?-?\d{4,12}(?:-\d{1,6})?)/dgi, 'PATIENT_ID', 0.95],
  [/(?:처방전?\s*(?:번호|ID)|Rx\s*#?)\s*[:：]?\s*(\d{6,15})/dgi, 'PRESCRIPTION_ID', 0.95],
  [/(?<![\p{L}\p{N}_])(NCT\d{8}|KCT\d{7})(?![\p{L}\p{N}_])/dgu, 'CLINICAL_TRIAL_ID', 0.99],
  [/(?:건강보험증\s*번호|건보\s*번호|보험\s*증\s*번호)\s*[:：]?\s*(\d{10,12})/dg, 'HEALTH_INSURANCE', 0.99],
  [/(?:대출\s*(?:번호|계좌)|약정\s*번호)\s*[:：]?\s*([A-Z0-9-]{8,20})/dg, 'LOAN_NUMBER', 0.95],
  [/(?<![\p{L}\p{N}_])(0x[a-fA-F0-9]{40})(?![\p{L}\p{N}_])/dgu, 'CRYPTO_WALLET', 0.95],
  [/(?<![\p{L}\p{N}_])([13][a-km-zA-HJ-NP-Z1-9]{25,34})(?![\p{L}\p{N}_])/dgu, 'CRYPTO_WALLET', 0.85],
];

const DIAGNOSIS = /(?<![\p{L}\p{N}_])([A-Z]\d{2}(?:\.\d{1,2})?)(?![\p{L}\p{N}_])/dgu;
const MEDICAL = /환자|처방|투약|진단|수술|외래|입원|퇴원|병원|의원|클리닉|병동|진료과|주치의/;

export function detectDomainPatterns(text: string): PiiMatch[] {
  const out: PiiMatch[] = [];
  const add = (m: RegExpMatchArray, entity_type: string, confidence: number) => {
    const [start, end] = m.indices![1];
    out.push({ entity_type, start, end, matched_text: text.slice(start, end), confidence, source: 'ner' });
  };
  for (const [re, type, conf] of RULES) for (const m of text.matchAll(re)) add(m, type, conf);
  for (const m of text.matchAll(DIAGNOSIS)) {
    const [s, e] = m.indices![1];
    if (MEDICAL.test(text.slice(Math.max(0, s - 50), e + 50))) add(m, 'DIAGNOSIS_CODE', 0.85);
  }
  return out;
}
