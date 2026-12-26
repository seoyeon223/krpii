"""
외부 데이터 비교 채점: python benchmark/compare/score.py DIR > benchmark/results/compare.md

DIR/<시험>.jsonl 과 DIR/<시험>.<도구>.jsonl 을 읽는다 (만드는 법은 benchmark/README.md의 "다른 도구와 비교").

채점 규칙은 benchmark/score.py와 같고, 세 가지를 더한다. 모든 도구에 똑같이 적용한다.
  - 번호 정답에 은행명·카드사·지역명이 섞여 있으면(KDPII) 숫자 부분만 본다.
  - 존재할 수 없는 번호(미래에 태어난 주민번호, Luhn이 틀린 카드번호)는 뺀다. 검증하는 도구에 불리하기 때문이다.
  - 비교하지 않는 유형(회사명, 별명 등)의 정답과 겹친 예측은 오탐으로 세지 않는다.
"""

import datetime
import json
import random
import sys
from pathlib import Path

SYSTEMS = [("krpii", "KrPII 내장 모델"), ("krpii_server", "KrPII NER 서버"), ("kopii", "ko-pii 기본"),
           ("kopii_veil", "ko-pii + Veil 모델"), ("presidio_ko", "Presidio + 한국어 모델"), ("presidio_default", "Presidio 기본")]
TESTS = [("kpb", "K-PII-Bench 업무 문서"), ("kdpii", "KDPII 대화"), ("klue_names", "KLUE 일반인 이름"), ("klue", "KLUE 원문 이름")]
TYPES = {"PERSON": "이름", "ADDRESS": "주소", "PHONE": "전화", "EMAIL": "이메일", "RRN": "주민번호", "ARN": "외국인번호",
         "BRN": "사업자번호", "CREDIT_CARD": "카드", "BANK_ACCOUNT": "계좌", "PASSPORT": "여권", "DRIVER_LICENSE": "운전면허"}
NUMBERS = {"PHONE", "RRN", "ARN", "BRN", "CREDIT_CARD", "BANK_ACCOUNT", "DRIVER_LICENSE"}
TODAY = datetime.date(2026, 12, 26)  # 측정일로 고정


def rows(path: Path) -> list[dict]:
    return [json.loads(line) for line in open(path, encoding="utf-8")]


def possible(kind: str, value: str) -> bool:
    n = [int(c) for c in value if c.isdigit()]
    if kind == "CREDIT_CARD":
        return sum(sum(divmod(x * 2, 10)) if i % 2 else x for i, x in enumerate(reversed(n))) % 10 == 0
    if kind in ("RRN", "ARN"):
        if len(n) != 13 or n[6] in (0, 9):
            return False
        century = 1900 if n[6] in (1, 2, 5, 6) else 2000
        try:
            return datetime.date(century + n[0] * 10 + n[1], n[2] * 10 + n[3], n[4] * 10 + n[5]) <= TODAY
        except ValueError:
            return False
    return True


def adjust(docs: list[dict]) -> None:
    for d in docs:
        for g in d["spans"]:
            if g["type"] in NUMBERS:
                digits = [i for i in range(g["start"], g["end"]) if d["text"][i].isdigit()]
                if digits:
                    g["start"], g["end"] = digits[0], digits[-1] + 1
                if not possible(g["type"], d["text"][g["start"]:g["end"]]):
                    g["type"] = "~" + g["type"]


def score(docs: list[dict], preds: dict, scope: set[str]) -> dict:
    by_type, per_doc = {}, []
    tp = total = clean = clean_wrong = 0
    for d in docs:
        ps = [p for p in preds[d["id"]] if p["type"].replace("_MOBILE", "").replace("_LANDLINE", "") in scope]
        mask = {i for p in ps for i in range(p["start"], p["end"])}
        hit = n = 0
        for g in d["spans"]:
            if g["type"][0] == "~":
                continue
            ok = all(i in mask or d["text"][i].isspace() for i in range(g["start"], g["end"]))
            t = by_type.setdefault(g["type"], [0, 0])
            t[0] += ok; t[1] += 1; hit += ok; n += 1
        right = sum(any(p["start"] < g["end"] and g["start"] < p["end"] for g in d["spans"]) for p in ps)
        tp += right; total += len(ps)
        if not d["spans"]:
            clean += 1; clean_wrong += bool(ps)
        per_doc.append((hit, n))
    return {"by_type": by_type, "tp": tp, "total": total, "clean": clean, "clean_wrong": clean_wrong, "per_doc": per_doc}


def interval(docs: list[dict], a: dict, b: dict) -> tuple[float, float]:
    """재현율 차이의 95% 구간. 문서 단위(K-PII-Bench는 문장 틀 단위) 부트스트랩"""
    groups: dict = {}
    for d, (ha, n), (hb, _) in zip(docs, a["per_doc"], b["per_doc"]):
        g = groups.setdefault(d.get("group", d["id"]), [0, 0])
        g[0] += ha - hb; g[1] += n
    values, rng, diffs = list(groups.values()), random.Random(0), []
    for _ in range(2000):
        s = rng.choices(values, k=len(values))
        diffs.append(100 * sum(x[0] for x in s) / max(1, sum(x[1] for x in s)))
    diffs.sort()
    return diffs[50], diffs[1949]


def main() -> None:
    root = Path(sys.argv[1])
    print("<!-- benchmark/compare/score.py가 만든 파일 -->\n")
    for test, title in TESTS:
        docs = rows(root / f"{test}.jsonl")
        adjust(docs)
        scope = {"PERSON"} if test.startswith("klue") else set(TYPES)
        res = {k: score(docs, {r["id"]: r["preds"] for r in rows(root / f"{test}.{k}.jsonl")}, scope) for k, _ in SYSTEMS}
        base = res["krpii"]
        gold = sum(n for _, n in base["per_doc"])
        types = [t for t in TYPES if t in base["by_type"]]
        print(f"### {title} (문서 {len(docs):,}건, 정답 {gold:,}개)\n")
        extra = " 개인정보 없는 문장 중 잘못 가린 비율 |" if base["clean"] else ""
        print("| 도구 | 재현율 | 정밀도 | 잘못 가린 곳 | KrPII 내장 모델과의 재현율 차이 (95% 구간) |" + extra)
        print("|---|---|---|---|---|" + ("---|" if extra else ""))
        for k, name in SYSTEMS:
            r = res[k]
            hit = sum(h for h, _ in r["per_doc"])
            lo, hi = interval(docs, r, base)
            diff = "–" if k == "krpii" else f"{lo:+.1f} ~ {hi:+.1f}%p"
            tail = f" {r['clean_wrong'] / r['clean']:.1%} |" if extra else ""
            print(f"| {name} | {hit / gold:.1%} | {r['tp'] / r['total']:.1%} | {r['total'] - r['tp']} | {diff} |{tail}")
        if len(types) > 1:
            print("\n유형별 재현율:\n\n| 유형 | 건수 | " + " | ".join(n for _, n in SYSTEMS) + " |\n|" + "---|" * (len(SYSTEMS) + 2))
            for t in types:
                print(f"| {TYPES[t]} | {base['by_type'][t][1]} | "
                      + " | ".join(f"{res[k]['by_type'][t][0] / res[k]['by_type'][t][1]:.0%}" for k, _ in SYSTEMS) + " |")
        print()


if __name__ == "__main__":
    main()
