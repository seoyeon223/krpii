"""
Microsoft Presidio 비교 예측 생성.

두 가지 설정을 돌린다:
  presidio_default : AnalyzerEngine() 기본값 (language="en", en_core_web_lg).
                     "그냥 설치해서 쓰면" 얻는 결과.
  presidio_kr      : 기본값 + Presidio에 포함된 한국 인식기
                     (KrRrn/KrFrn/KrBrn/KrPassport/KrDriverLicense)를 직접 등록.
                     Presidio로 한국 PII를 잡으려고 최선을 다한 설정.

Presidio 쪽 한국어 spaCy 모델(ko_core_news_*)은 쓰지 않았다. 그 경우 인명/주소 결과는 달라질 수 있다.

    pip install presidio-analyzer && python -m spacy download en_core_web_lg
    python benchmark/run_presidio.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from presidio_analyzer import AnalyzerEngine
from presidio_analyzer.predefined_recognizers import (
    KrBrnRecognizer,
    KrDriverLicenseRecognizer,
    KrFrnRecognizer,
    KrPassportRecognizer,
    KrRrnRecognizer,
)

HERE = Path(__file__).parent

# Presidio 엔티티 → 이 벤치마크 타입
TYPE_MAP = {
    "PHONE_NUMBER": "PHONE",
    "CREDIT_CARD": "CREDIT_CARD",
    "EMAIL_ADDRESS": "EMAIL",
    "PERSON": "PERSON",
    "LOCATION": "ADDRESS",
    "KR_RRN": "RRN",
    "KR_FRN": "ARN",
    "KR_BRN": "BRN",
    "KR_PASSPORT": "PASSPORT",
    "KR_DRIVER_LICENSE": "DRIVER_LICENSE",
    # US_BANK_NUMBER(8~17자리 아무 숫자, score 0.05)와 IBAN은 미국/유럽 전용이라 매핑하지 않는다.
    # 매핑하면 주문번호·송장번호 대부분이 오탐으로 잡혀 Presidio에 불리해진다.
    "IP_ADDRESS": "IPV4",
}


def build(kr: bool) -> AnalyzerEngine:
    engine = AnalyzerEngine()
    if kr:
        for cls in (KrRrnRecognizer, KrFrnRecognizer, KrBrnRecognizer,
                    KrPassportRecognizer, KrDriverLicenseRecognizer):
            engine.registry.add_recognizer(cls(supported_language="en"))
    return engine


def run(name: str, engine: AnalyzerEngine, docs: list[dict]) -> None:
    out = HERE / "results" / f"preds_{name}.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        for d in docs:
            res = engine.analyze(text=d["text"], language="en")
            preds = [
                # Presidio 기본 score_threshold=0 — 기본 동작 그대로 (임계값 조정 없음)
                {"type": TYPE_MAP.get(r.entity_type, r.entity_type), "start": r.start, "end": r.end}
                for r in res
            ]
            f.write(json.dumps({"id": d["id"], "preds": preds}, ensure_ascii=False) + "\n")
    print(f"{name} done → {out}")


def main() -> None:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "data" / "dataset.jsonl"
    docs = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]
    run("presidio_default", build(kr=False), docs)
    run("presidio_kr", build(kr=True), docs)


if __name__ == "__main__":
    main()
