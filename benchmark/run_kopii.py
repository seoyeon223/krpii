"""
ko-pii(https://github.com/Marker-Inc-Korea/ko-pii) 비교 예측 생성.

  kopii      : 기본값. ko_pii.mask()가 실제로 가리는 것 (STRICT 모드의 BLOCK).
  kopii_veil : 공식 선택 기능인 로컬 모델 Veil(143MB)을 켠 설정. 이름·주소는 모델이, 나머지는 규칙이 찾는다.

    pip install 'ko-pii[veil]==1.32.0'
    hf download 1T/veil-pii-ko-lite config.json tokenizer.json model.int8.onnx \\
      --revision a8343030ef774ad78d6f0481a6877a971cef759d --local-dir veil-model
    python benchmark/run_kopii.py                                       # results/preds_kopii.jsonl
    python benchmark/run_kopii.py --veil veil-model                     # results/preds_kopii_veil.jsonl
    python benchmark/run_kopii.py 문장.jsonl 예측.jsonl [--veil veil-model]
"""

from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

from ko_pii import Anonymizer, ProcessingMode

HERE = Path(__file__).parent

# ko-pii 라벨 → 이 벤치마크 타입. 비교하지 않는 라벨(직책, 학력, 나이, URL 등)은 오탐으로 세지 않도록 버린다.
TYPE_MAP = {
    "PERSON": "PERSON", "ADDRESS": "ADDRESS", "PHONE": "PHONE", "FAX": "PHONE", "EMAIL": "EMAIL", "RRN": "RRN",
    "FRN": "ARN", "BUSINESS_REG": "BRN", "CARD": "CREDIT_CARD", "ACCOUNT": "BANK_ACCOUNT",
    "PASSPORT": "PASSPORT", "DRIVER_LICENSE": "DRIVER_LICENSE",
}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("input", nargs="?", type=Path, default=HERE / "data" / "dataset.jsonl")
    ap.add_argument("output", nargs="?", type=Path)
    ap.add_argument("--veil", type=Path, help="Veil 모델 폴더")
    args = ap.parse_args()
    out = args.output or HERE / "results" / f"preds_kopii{'_veil' if args.veil else ''}.jsonl"

    options = {}
    if args.veil:
        from ko_pii.integrations.veil_context import VeilContextAdapter

        detector = VeilContextAdapter(str(args.veil))
        options = dict(secondary_detector=detector, merge_mode="role_split", role_split_labels=detector.labels)
    engine = Anonymizer(mode=ProcessingMode.STRICT, strategy="redact", **options)

    engine.process("워밍업 문장입니다.")
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        for line in open(args.input, encoding="utf-8"):
            d = json.loads(line)
            t0 = time.perf_counter()
            found = engine.process(d["text"]).detections
            ms = (time.perf_counter() - t0) * 1000
            preds = [
                {"type": TYPE_MAP[r.detection.label], "start": r.detection.start, "end": r.detection.end}
                for r in found
                if r.action.value == "BLOCK" and r.detection.label in TYPE_MAP
            ]
            f.write(json.dumps({"id": d["id"], "preds": preds, **({"ms": round(ms, 3)} if os.environ.get("BENCH_MS") else {})}) + "\n")
    print(f"ko-pii done → {out}")


if __name__ == "__main__":
    main()
