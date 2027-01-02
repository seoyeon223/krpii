"""
변형 입력, 오탐률, 지연시간 채점: python benchmark/robustness/score.py DIR > benchmark/results/robustness.md

DIR/<시험>.jsonl 과 DIR/<시험>.<도구>.jsonl 을 읽는다. 채점 규칙은 compare/score.py와 같다(글자 하나라도 남으면 실패).
"""

import json
import math
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE.parent / "compare"), str(HERE.parent)]
import score as compare  # noqa: E402  compare/score.py

ZWSP = "\u200b"
SYSTEMS = [("regex", "단순 정규식"), ("stage1", "KrPII 규칙만"), ("krpii_before", "KrPII (제로폭 수정 전)"), ("krpii", "KrPII 내장 모델"), ("kopii", "ko-pii 기본"),
           ("kopii_veil", "ko-pii + Veil"), ("presidio_ko", "Presidio + 한국어"), ("llm", "Qwen3.5 2B")]


# 이름·주소 변형에서만 수정 전 값을 함께 보인다
ALWAYS = [s for s in SYSTEMS if s[0] != "krpii_before"]


def rows(path: Path) -> list[dict]:
    return [json.loads(line) for line in open(path, encoding="utf-8")]


def load(root: Path, test: str, key: str) -> dict:
    p = root / f"{test}.{key}.jsonl"
    return {r["id"]: r for r in rows(p)} if p.exists() else {}


def in_scope(p: dict) -> bool:
    return p["type"].replace("_MOBILE", "").replace("_LANDLINE", "") in compare.TYPES


def covered(d: dict, preds: list[dict]) -> bool:
    mask = {i for p in preds if in_scope(p) for i in range(p["start"], p["end"])}
    return all(i in mask or d["text"][i].isspace() or d["text"][i] == ZWSP
               for s in d["spans"] for i in range(s["start"], s["end"]))


def ci(k: int, n: int) -> str:
    """Wilson 95% 구간"""
    z, p = 1.96, k / n
    c, h = p + z * z / (2 * n), z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return f"{max(0, 100 * (c - h) / (1 + z * z / n)):.1f}~{100 * (c + h) / (1 + z * z / n):.1f}"


def cell(k: int, n: int) -> str:
    return f"{100 * k / n:.0f}% ({k}/{n})" if n else "–"


def table(head: list[str], body: list[list[str]]) -> None:
    print("| " + " | ".join(head) + " |\n|" + "---|" * len(head))
    for r in body:
        print("| " + " | ".join(r) + " |")
    print()


def main() -> None:
    root = Path(sys.argv[1])
    print("<!-- benchmark/robustness/score.py가 만든 파일 -->\n")

    kpb = rows(root / "kpb.jsonl")
    compare.adjust(kpb)
    small = set(load(root, "kpb", "llm"))
    for title, docs in [(f"업무 문서 전체 ({len(kpb):,}건)", kpb),
                        (f"업무 문서 중 LLM도 잰 {len(small)}건", [d for d in kpb if d["id"] in small])]:
        body = []
        for key, name in SYSTEMS:
            preds = load(root, "kpb", key)
            if any(d["id"] not in preds for d in docs):
                continue
            r = compare.score(docs, {i: p["preds"] for i, p in preds.items()}, set(compare.TYPES))
            hit, gold = (sum(x[i] for x in r["per_doc"]) for i in (0, 1))
            rec, pre = hit / gold, r["tp"] / r["total"]
            ms = sorted(preds[d["id"]]["ms"] for d in docs)
            fmt = lambda v: f"{v:.3f}" if v < 1 else f"{v:,.1f}"  # noqa: E731
            t = r["by_type"]
            body.append([name, f"{pre:.1%}", f"{rec:.1%}", f"{2 * pre * rec / (pre + rec):.3f}",
                         *(f"{t[k][0] / t[k][1]:.0%}" for k in ("PERSON", "ADDRESS")),
                         fmt(ms[len(ms) // 2]), fmt(ms[int(len(ms) * .95)])])
        print(f"### {title}\n")
        table(["도구", "정밀도", "재현율", "F1", "이름 재현율", "주소 재현율", "p50 ms", "p95 ms"], body)

    print("### 오탐률: 개인정보가 없는 문장 중 하나라도 가린 비율 (괄호는 95% 구간)\n")
    body = []
    for key, name in ALWAYS:
        line = [name]
        for test, scope in (("kdpii", None), ("klue", {"PERSON"}), ("homographs", None)):
            preds = load(root, test, key)
            clean = [d for d in rows(root / f"{test}.jsonl") if not d["spans"] and d["id"] in preds]
            k = sum(any(in_scope(p) and (scope is None or p["type"] in scope) for p in preds[d["id"]]["preds"]) for d in clean)
            line.append(f"{k / len(clean):.1%} ({ci(k, len(clean))}), {k}/{len(clean):,}" if clean else "재지 않음")
        body.append(line)
    table(["도구", "대화 (KDPII)", "뉴스·리뷰 (KLUE, 이름만)", "헷갈리는 낱말"], body)

    names = [n for _, n in SYSTEMS]
    for test, title in (("names", "이름 변형"), ("addresses", "주소 변형")):
        docs = rows(root / f"{test}.jsonl")
        body = []
        for case in dict.fromkeys(d["case"] for d in docs):
            line = [case]
            for key, _ in SYSTEMS:
                preds = load(root, test, key)
                ds = [d for d in docs if d["case"] == case and d["id"] in preds]
                line.append(cell(sum(covered(d, preds[d["id"]]["preds"]) for d in ds), len(ds)))
            body.append(line)
        print(f"### {title}: 끝까지 가린 비율\n")
        table(["변형", *names], body)

    docs = rows(root / "homographs.jsonl")
    for title, want in (("헷갈리는 낱말: 일반 단어인데 가린 비율 (낮을수록 좋음)", False), ("헷갈리는 낱말: 진짜 이름·주소를 가린 비율", True)):
        body = []
        for case in dict.fromkeys(d["case"] for d in docs):
            line = [case]
            for key, _ in ALWAYS:
                preds = load(root, "homographs", key)
                ds = [d for d in docs if d["case"] == case and bool(d["spans"]) == want and d["id"] in preds]
                k = sum(covered(d, preds[d["id"]]["preds"]) if want else any(map(in_scope, preds[d["id"]]["preds"])) for d in ds)
                line.append(cell(k, len(ds)))
            body.append(line)
        print(f"### {title}\n")
        table(["종류", *names[:2], *names[3:]], body)

    docs = rows(root / "evasion.jsonl")
    print("### 번호·이메일 변형: 끝까지 가린 비율 (주민번호, 휴대전화, 카드번호 합계 / 이메일)\n")
    body = []
    for tech in dict.fromkeys(d["tech"] for d in docs):
        line = [tech]
        for key, _ in ALWAYS:
            preds = load(root, "evasion", key)
            groups = defaultdict(list)
            for d in docs:
                if d["tech"] == tech and d["id"] in preds:
                    groups[d["group"]].append(covered(d, preds[d["id"]]["preds"]))
            mail = [all(v) for g, v in groups.items() if g.startswith("EMAIL")]
            nums = [all(v) for g, v in groups.items() if not g.startswith("EMAIL")]
            line.append(f"{100 * sum(nums) / len(nums):.0f}% / {100 * sum(mail) / len(mail):.0f}%" if nums else "–")
        body.append(line)
    table(["변형", *names[:2], *names[3:]], body)


if __name__ == "__main__":
    main()
