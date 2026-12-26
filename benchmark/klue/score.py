"""
인명 채점: python benchmark/klue/score.py 문장.jsonl 예측.jsonl

내장 모델 예측은 `node benchmark/run_ner_local.mjs 문장.jsonl 예측.jsonl`,
KoELECTRA 예측은 `python benchmark/klue/run_koelectra.py 문장.jsonl 예측.jsonl` 로 만든다.
예측 중 PERSON만 본다 (다른 유형은 KLUE 정답과 기준이 다르다).
"""

import json
import sys


def rows(path: str) -> list[dict]:
    return [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]


preds = {r["id"]: [(p["start"], p["end"]) for p in r["preds"] if p["type"] == "PERSON"] for r in rows(sys.argv[2])}
names = hit = found = right = clean = wrong = 0
for d in rows(sys.argv[1]):
    ps = preds[d["id"]]
    covered = {i for s, e in ps for i in range(s, e)}
    names += len(d["persons"])
    hit += sum(all(i in covered for i in range(s, e)) for s, e in d["persons"])
    found += len(ps)
    right += sum(any(s < b and a < e for a, b in d["persons"]) for s, e in ps)
    if not d["persons"]:
        clean += 1
        wrong += bool(ps)
print(f"인명 재현율 {hit / names:.1%} ({hit}/{names}), 정밀도 {right / found:.1%} ({right}/{found})"
      + (f", 이름 없는 문장 중 잘못 가린 비율 {wrong / clean:.1%} ({wrong}/{clean})" if clean else ""))
