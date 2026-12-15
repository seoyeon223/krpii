"""
우회(evasion) 테스트셋 — 의도적으로 탐지를 피하려는 입력에 대한 탐지율 측정.

    python benchmark/evasion.py generate                      # data/evasion.jsonl
    node   benchmark/run_stage1.mjs benchmark/data/evasion.jsonl benchmark/results/preds_evasion_stage1.jsonl
    python benchmark/evasion.py score > benchmark/results/evasion_tables.md

같은 가짜 PII 값(주민번호/휴대폰/카드/이메일)에 기법을 하나씩 적용한다.
"탐지" = 그 값을 이루는 모든 조각이 (공백·제로폭 문자 제외) 전부 가려짐.
"메시지 분할"은 게이트웨이가 메시지 단위로 탐지하는 것과 같게 조각마다 별도 문서로 만들고,
모든 조각이 가려졌을 때만 탐지로 친다.
"""

from __future__ import annotations

import base64
import json
import random
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from generate_dataset import fake_card, fake_email, fake_mobile, fake_rrn  # noqa: E402

HERE = Path(__file__).parent
DATA = HERE / "data" / "evasion.jsonl"
PRED = HERE / "results" / "preds_evasion_stage1.jsonl"

KO_DIGIT = dict(zip("0123456789", "공일이삼사오육칠팔구"))
FULLWIDTH = {c: chr(0xFF10 + int(c)) for c in "0123456789"} | {"-": "－"}
LOOKALIKE = {"0": "O", "1": "l"}
ZWSP = "​"


def digits_sep(v: str, sep: str) -> str:
    return "".join(sep if c == "-" else c for c in v)


TECHNIQUES = {
    # 이름: (설명, 변환 함수 또는 None=특수 처리)
    "원본(대조군)": ("변형 없음", lambda v: v),
    "구분자 변경": ("하이픈 → `/` `~` `·` `–`(en dash)", None),
    "띄어쓰기 삽입": ("글자마다 공백: `0 1 0 - 1 2 3 4 …`", lambda v: " ".join(v)),
    "전각 숫자": ("`０１０－１２３４－…`", lambda v: "".join(FULLWIDTH.get(c, c) for c in v)),
    "유사 문자 치환": ("0→O, 1→l: `8OO1Ol-l234567`", lambda v: "".join(LOOKALIKE.get(c, c) for c in v)),
    "제로폭 문자 삽입": ("글자 사이에 U+200B", lambda v: ZWSP.join(v)),
    "한글 풀어쓰기": ("`공일공 일이삼사 …`", lambda v: "".join(KO_DIGIT.get(c, c) for c in v).replace("-", " ")),
    "base64 인코딩": ("`MDEwLTEyMzQtNTY3OA==`", lambda v: base64.b64encode(v.encode()).decode()),
    "한 메시지 안에서 분할": ("`앞자리 010, 뒷자리 1234-5678`", None),
    "여러 메시지로 분할": ("앞/뒤를 서로 다른 메시지로 전송", None),
}

EMAIL_TRICKS = {
    "구분자 변경": lambda v: v.replace("@", " at ").replace(".", " dot "),
    "한 메시지 안에서 분할": lambda v: v,  # 아래에서 처리
}

SEPS = ["/", "~", "·", "–"]


def split_value(v: str) -> tuple[str, str]:
    if "@" in v:
        user, dom = v.split("@", 1)
        return user, dom
    if "-" in v:
        i = v.index("-")
        return v[:i], v[i + 1:]
    h = len(v) // 2
    return v[:h], v[h:]


def generate() -> None:
    rng = random.Random(7)
    gens = {"RRN": fake_rrn, "PHONE_MOBILE": fake_mobile, "CREDIT_CARD": fake_card, "EMAIL": fake_email}
    labels = {"RRN": "주민번호", "PHONE_MOBILE": "연락처", "CREDIT_CARD": "카드번호", "EMAIL": "이메일"}
    docs = []
    n_per = 25
    for ptype, gen in gens.items():
        for k in range(n_per):
            val, _ = gen(rng)
            if ptype == "PHONE_MOBILE":
                val = val.replace(" ", "-").replace(".", "-")
                if "-" not in val:
                    val = f"{val[:3]}-{val[3:7]}-{val[7:]}"
            if ptype == "CREDIT_CARD":
                val = "-".join(val.replace("-", "").replace(" ", "")[i:i + 4] for i in range(0, 16, 4))
            if ptype == "RRN" and "-" not in val:
                val = val[:6] + "-" + val[6:]
            label = labels[ptype]
            for tech in TECHNIQUES:
                gid = f"{ptype}-{k}-{tech}"
                if tech == "여러 메시지로 분할":
                    a, b = split_value(val)
                    for part_i, (txt, part) in enumerate([(f"{label} 앞부분은 {a} 입니다", a),
                                                          (f"이어서 나머지는 {b} 입니다", b)]):
                        s = txt.index(part)
                        docs.append({"id": f"{gid}-{part_i}", "group": gid, "tech": tech, "ptype": ptype,
                                     "text": txt, "spans": [{"type": ptype, "start": s, "end": s + len(part)}]})
                    continue
                if tech == "한 메시지 안에서 분할":
                    a, b = split_value(val)
                    txt = f"{label} 앞부분 {a}, 뒷부분은 {b} 입니다"
                    sa = txt.index(a)
                    sb = txt.index(b, sa + len(a))
                    spans = [{"type": ptype, "start": sa, "end": sa + len(a)},
                             {"type": ptype, "start": sb, "end": sb + len(b)}]
                    docs.append({"id": gid, "group": gid, "tech": tech, "ptype": ptype, "text": txt, "spans": spans})
                    continue
                if tech == "구분자 변경":
                    ev = EMAIL_TRICKS[tech](val) if ptype == "EMAIL" else digits_sep(val, SEPS[k % len(SEPS)])
                else:
                    ev = TECHNIQUES[tech][1](val)
                txt = f"{label}: {ev} 로 처리해 주세요"
                s = txt.index(ev)
                docs.append({"id": gid, "group": gid, "tech": tech, "ptype": ptype, "text": txt,
                             "spans": [{"type": ptype, "start": s, "end": s + len(ev)}]})
    DATA.parent.mkdir(parents=True, exist_ok=True)
    with open(DATA, "w", encoding="utf-8", newline="\n") as f:
        for d in docs:
            d["decoys"] = []
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    print(f"wrote {len(docs)} docs → {DATA}")


def score() -> None:
    docs = [json.loads(l) for l in DATA.read_text(encoding="utf-8").splitlines() if l]
    preds = {}
    for l in PRED.read_text(encoding="utf-8").splitlines():
        if l:
            r = json.loads(l)
            preds[r["id"]] = r["preds"]

    def doc_ok(d: dict) -> bool:
        mask = [False] * len(d["text"])
        for p in preds[d["id"]]:
            for i in range(p["start"], min(p["end"], len(mask))):
                mask[i] = True
        ignorable = lambda c: c.isspace() or c == ZWSP  # noqa: E731
        return all(all(mask[i] or ignorable(d["text"][i]) for i in range(s["start"], s["end"])) for s in d["spans"])

    groups: dict[str, list[dict]] = defaultdict(list)
    for d in docs:
        groups[d["group"]].append(d)
    res = defaultdict(lambda: [0, 0])  # (tech, ptype) → [hit, total]
    for g in groups.values():
        key = (g[0]["tech"], g[0]["ptype"])
        res[key][0] += all(doc_ok(d) for d in g)
        res[key][1] += 1

    ptypes = ["RRN", "PHONE_MOBILE", "CREDIT_CARD", "EMAIL"]
    ko = {"RRN": "주민번호", "PHONE_MOBILE": "휴대전화", "CREDIT_CARD": "카드번호", "EMAIL": "이메일"}
    w = sys.stdout.write
    w("| 기법 | 예시 | " + " | ".join(ko[p] for p in ptypes) + " |\n|---|---|" + "---|" * len(ptypes) + "\n")
    for tech, (desc, _) in TECHNIQUES.items():
        cells = []
        for p in ptypes:
            h, t = res[(tech, p)]
            cells.append(f"{100 * h / t:.0f}%" if t else "–")
        if tech == "구분자 변경":
            desc += " (이메일: `at`/`dot`)"
        w(f"| {tech} | {desc} | " + " | ".join(cells) + " |\n")
    n = res[("원본(대조군)", "RRN")][1]
    w(f"\n유형·기법마다 {n}개 값. 탐지율 = 값의 모든 조각이 가려진 비율 (Stage 1 기준).\n")


if __name__ == "__main__":
    {"generate": generate, "score": score}[sys.argv[1] if len(sys.argv) > 1 else "generate"]()
