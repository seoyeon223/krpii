"""
예측 파일들을 채점해서 마크다운 표로 출력.

    python benchmark/score.py > benchmark/results/tables.md
    python benchmark/score.py <dataset.jsonl> <예측 폴더>     # 다른 데이터셋. summary.json도 그 폴더에 쓴다

채점 규칙
  재현율(recall): 정답 PII 스팬의 (공백 제외) 모든 글자가 예측 스팬들로 덮이면 탐지 성공.
                  일부만 가리면 나머지가 LLM으로 새어 나가므로 실패로 친다.
                  라벨은 보지 않는다 — 어떤 타입으로든 가려졌으면 보호된 것.
  정밀도(precision): 예측 스팬이 정답 PII 스팬과 한 글자라도 겹치면 TP, 아니면 FP(과잉 마스킹).
  decoy 오탐률: PII처럼 생겼지만 아닌 숫자(주문번호 등) 중 예측과 겹친 비율.

  Presidio 예측은 비교 대상 타입(아래 PRESIDIO_SCOPE)만 남긴다. DATE_TIME, URL 등은
  Presidio 설계상 의도된 탐지라 과잉 마스킹으로 세지 않기 위함 (Presidio에 유리한 설정).
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).parent

SYSTEMS = [
    ("stage1", "KrPII Stage 1 (Rust/WASM)"),
    ("stage1_ner", "KrPII Stage 1 + NER"),
    ("stage1_ner_local", "KrPII Stage 1 + 내장 모델"),
    ("presidio_default", "Presidio (기본)"),
    ("presidio_ko", "Presidio + 한국어 모델"),
    ("kopii", "ko-pii (기본)"),
    ("kopii_veil", "ko-pii + Veil 모델"),
]
PRESIDIO_SCOPE = {"RRN", "ARN", "BRN", "PASSPORT", "DRIVER_LICENSE", "CREDIT_CARD", "PHONE",
                  "EMAIL", "PERSON", "ADDRESS", "BANK_ACCOUNT", "IPV4"}
TYPE_ORDER = ["RRN", "ARN", "BRN", "CREDIT_CARD", "BANK_ACCOUNT", "PASSPORT", "PHONE_MOBILE",
              "PHONE_LANDLINE", "EMAIL", "PERSON", "ADDRESS"]
KO = {"RRN": "주민등록번호", "ARN": "외국인등록번호", "BRN": "사업자등록번호", "CREDIT_CARD": "신용카드",
      "BANK_ACCOUNT": "계좌번호", "PASSPORT": "여권번호", "PHONE_MOBILE": "휴대전화",
      "PHONE_LANDLINE": "일반전화", "EMAIL": "이메일", "PERSON": "인명", "ADDRESS": "주소"}


def load(path: Path) -> dict:
    out = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line:
            r = json.loads(line)
            out[r["id"]] = r
    return out


def covered(text: str, span: dict, preds: list[dict]) -> bool:
    mask = [False] * len(text)
    for p in preds:
        for i in range(max(0, p["start"]), min(len(text), p["end"])):
            mask[i] = True
    return all(mask[i] or text[i].isspace() for i in range(span["start"], span["end"]))


def overlaps(a: dict, b: dict) -> bool:
    return a["start"] < b["end"] and b["start"] < a["end"]


def pct(n: int, d: int) -> str:
    return "–" if d == 0 else f"{100 * n / d:.1f}%"


def main() -> None:
    data, RES = (Path(p) for p in sys.argv[1:3]) if len(sys.argv) > 2 else (HERE / "data" / "dataset.jsonl", HERE / "results")
    docs = load(data)
    systems = [(k, name) for k, name in SYSTEMS if (RES / f"preds_{k}.jsonl").exists()]
    preds = {}
    for k, _ in systems:
        p = load(RES / f"preds_{k}.jsonl")
        if k.startswith("presidio"):
            for r in p.values():
                r["preds"] = [x for x in r["preds"] if x["type"] in PRESIDIO_SCOPE]
        preds[k] = p

    # 집계
    rec = {k: defaultdict(lambda: [0, 0]) for k, _ in systems}        # type → [hit, total]
    var = {k: defaultdict(lambda: [0, 0]) for k, _ in systems}        # (type, variant) → ...
    prec = {k: defaultdict(lambda: [0, 0]) for k, _ in systems}       # pred type → [tp, total]
    dec = {k: defaultdict(lambda: [0, 0]) for k, _ in systems}        # decoy kind → [hit, total]
    fp_examples = {k: defaultdict(list) for k, _ in systems}

    for did, d in docs.items():
        for k, _ in systems:
            ps = preds[k][did]["preds"]
            for s in d["spans"]:
                hit = covered(d["text"], s, ps)
                rec[k][s["type"]][0] += hit
                rec[k][s["type"]][1] += 1
                var[k][(s["type"], s["variant"])][0] += hit
                var[k][(s["type"], s["variant"])][1] += 1
            for p in ps:
                tp = any(overlaps(p, s) for s in d["spans"])
                prec[k][p["type"]][0] += tp
                prec[k][p["type"]][1] += 1
                if not tp and len(fp_examples[k][p["type"]]) < 3:
                    fp_examples[k][p["type"]].append(d["text"][p["start"]:p["end"]])
            for x in d["decoys"]:
                hit = any(overlaps(p, x) for p in ps)
                dec[k][x["kind"]][0] += hit
                dec[k][x["kind"]][1] += 1

    w = sys.stdout.write
    head = "| " + " | ".join(name for _, name in systems) + " |"
    sep = "|" + "---|" * (len(systems) + 2)

    # 1) 전체
    w("### 전체 (micro)\n\n| 지표 | " + head[2:] + "\n" + "|---|" + "---|" * len(systems) + "\n")
    rows = {"재현율 (PII를 다 가린 비율)": [], "정밀도 (가린 것 중 실제 PII)": [], "F1": [], "decoy 오탐률": []}
    for k, _ in systems:
        h = sum(v[0] for v in rec[k].values()); t = sum(v[1] for v in rec[k].values())
        tp = sum(v[0] for v in prec[k].values()); pt = sum(v[1] for v in prec[k].values())
        dh = sum(v[0] for v in dec[k].values()); dt = sum(v[1] for v in dec[k].values())
        r = h / t if t else 0; p = tp / pt if pt else 0
        rows["재현율 (PII를 다 가린 비율)"].append(f"{100 * r:.1f}% ({h}/{t})")
        rows["정밀도 (가린 것 중 실제 PII)"].append(f"{100 * p:.1f}% ({tp}/{pt})")
        rows["F1"].append(f"{(2 * p * r / (p + r) if p + r else 0):.3f}")
        rows["decoy 오탐률"].append(f"{pct(dh, dt)} ({dh}/{dt})")
    for name, vals in rows.items():
        w(f"| {name} | " + " | ".join(vals) + " |\n")

    # 2) 타입별 재현율
    w("\n### PII 유형별 재현율\n\n| 유형 | 건수 | " + head[2:] + "\n" + sep + "\n")
    for t in TYPE_ORDER:
        total = rec[systems[0][0]][t][1]
        if total == 0:
            continue
        w(f"| {KO[t]} (`{t}`) | {total} | " + " | ".join(pct(*rec[k][t]) for k, _ in systems) + " |\n")

    # 3) 변형별 재현율
    w("\n### 형식 변형별 재현율\n\n| 유형 / 변형 | 건수 | " + head[2:] + "\n" + sep + "\n")
    interesting = [("RRN", "checksum"), ("RRN", "post2020"), ("PASSPORT", "old"), ("PASSPORT", "new2021"),
                   ("PHONE_MOBILE", "hyphen"), ("PHONE_MOBILE", "none"), ("PHONE_MOBILE", "space"),
                   ("PHONE_MOBILE", "dot")]
    interesting += sorted(k for k in var[systems[0][0]] if k[0] == "BANK_ACCOUNT")
    for key in interesting:
        total = var[systems[0][0]][key][1]
        if total == 0:
            continue
        w(f"| {KO[key[0]]} / {key[1]} | {total} | " + " | ".join(pct(*var[k][key]) for k, _ in systems) + " |\n")

    # 4) decoy
    w("\n### 오탐: PII처럼 생긴 숫자를 가린 비율 (낮을수록 좋음)\n\n| decoy | 건수 | " + head[2:] + "\n" + sep + "\n")
    for kind in sorted(dec[systems[0][0]], key=lambda x: -dec[systems[0][0]][x][1]):
        total = dec[systems[0][0]][kind][1]
        w(f"| {kind} | {total} | " + " | ".join(pct(*dec[k][kind]) for k, _ in systems) + " |\n")

    # 5) 예측 타입별 정밀도 (KrPII만)
    for k, name in systems:
        if k.startswith("presidio"):
            continue
        w(f"\n### 예측 타입별 정밀도 — {name}\n\n| 예측 타입 | 예측 수 | 정밀도 | 오탐 예시 |\n|---|---|---|---|\n")
        for t, (tp, tot) in sorted(prec[k].items(), key=lambda x: -x[1][1]):
            ex = ", ".join(f"`{e}`" for e in fp_examples[k][t])
            w(f"| `{t}` | {tot} | {pct(tp, tot)} | {ex} |\n")

    summary = {k: {"recall": {t: v for t, v in rec[k].items()}, "decoy": {t: v for t, v in dec[k].items()}}
               for k, _ in systems}
    (RES / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
