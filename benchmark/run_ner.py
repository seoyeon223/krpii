"""
Stage 2 (krpii-ner) 예측 생성 + Stage 1과 병합.

게이트웨이와 똑같이, Stage 1이 찾은 영역을 같은 길이의 '#'로 지운 텍스트를 NER에 넣는다
(detection.ts redactSpans). --raw 를 주면 원문을 그대로 넣는다 (비교용).

krpii-ner 서비스가 /detect 에서 하는 일(KoELECTRA NER + 의료/금융 도메인 룰 + 겹침 해소)을
프로세스 안에서 그대로 실행한다. 그 뒤 게이트웨이 detection.ts 의 mergeMatches 와 같은 규칙으로
Stage 1 예측과 합쳐서 balanced 모드 결과를 만든다.

    pip install torch --index-url https://download.pytorch.org/whl/cpu
    pip install transformers fastapi pydantic
    node benchmark/run_stage1.mjs          # 먼저 Stage 1 예측 생성
    python benchmark/run_ner.py
    python benchmark/run_ner.py 문장.jsonl STAGE1_예측.jsonl 병합_예측.jsonl   # 다른 문장
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent / "krpii-ner"))

from app.main import MatchOut, _resolve_overlaps  # noqa: E402
from app.domain_rules import detect_domain_patterns  # noqa: E402
from app.ner import NerModel  # noqa: E402

# Stage 1 신뢰도는 예측 파일에 없으므로 게이트웨이 병합과 같은 결과가 나오도록
# "겹치면 Stage 1 우선"(체크섬 기반 신뢰도 0.95~0.99 ≥ NER 대부분) 규칙으로 합친다.


def ner_detect(model: NerModel, text: str) -> list[MatchOut]:
    matches = [
        MatchOut(entity_type=e.entity_type, start=e.start, end=e.end, matched_text=e.text,
                 confidence=e.confidence, source="ner")
        for e in model.detect(text)
    ]
    matches += [
        MatchOut(entity_type=d.entity_type, start=d.start, end=d.end, matched_text=d.text,
                 confidence=d.confidence, source="domain")
        for d in detect_domain_patterns(text)
    ]
    return _resolve_overlaps(matches)


def merge(stage1: list[dict], stage2: list[dict]) -> list[dict]:
    kept = list(stage1)
    for m in sorted(stage2, key=lambda x: x["start"]):
        if not any(m["start"] < s["end"] and s["start"] < m["end"] for s in stage1):
            kept.append(m)
    return sorted(kept, key=lambda x: x["start"])


def main() -> None:
    custom = [Path(a) for a in sys.argv[1:] if not a.startswith("--")]
    in_path, s1_path, bal_path = custom or (
        HERE / "data" / "dataset.jsonl", HERE / "results" / "preds_stage1.jsonl", HERE / "results" / "preds_stage1_ner.jsonl")
    docs = [json.loads(l) for l in in_path.read_text(encoding="utf-8").splitlines() if l]
    s1 = {}
    for l in s1_path.read_text(encoding="utf-8").splitlines():
        if l:
            r = json.loads(l)
            s1[r["id"]] = r["preds"]

    model = NerModel.get()
    model.detect("워밍업 문장입니다. 홍길동님은 서울에 삽니다.")

    times = []
    out_ner = None if custom else open(HERE / "results" / "preds_ner_only.jsonl", "w", encoding="utf-8", newline="\n")
    out_bal = open(bal_path, "w", encoding="utf-8", newline="\n")
    raw = "--raw" in sys.argv
    for d in docs:
        text = d["text"]
        if not raw:
            chars = list(text)
            for p in s1[d["id"]]:
                for i in range(p["start"], min(p["end"], len(chars))):
                    chars[i] = "#"
            text = "".join(chars)
        t0 = time.perf_counter()
        ms = ner_detect(model, text)
        times.append((time.perf_counter() - t0) * 1000)
        s2 = [{"type": m.entity_type, "start": m.start, "end": m.end} for m in ms]
        if out_ner:
            out_ner.write(json.dumps({"id": d["id"], "preds": s2}, ensure_ascii=False) + "\n")
        out_bal.write(json.dumps({"id": d["id"], "preds": merge(s1[d["id"]], s2)}, ensure_ascii=False) + "\n")
    out_bal.close()
    if out_ner is None:
        print("ner done", bal_path)
        return
    out_ner.close()

    times.sort()
    q = lambda p: round(times[min(len(times) - 1, int(p * len(times)))], 1)  # noqa: E731
    lat = {"docs": len(docs), "p50_ms": q(0.5), "p95_ms": q(0.95), "p99_ms": q(0.99),
           "note": "로컬 CPU, 프로세스 내 추론 (네트워크 왕복 제외)"}
    (HERE / "results" / "latency_ner.json").write_text(json.dumps(lat, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("ner done", lat)


if __name__ == "__main__":
    main()
