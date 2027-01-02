"""
Microsoft Presidio 비교 예측 생성.

두 가지 설정을 돌린다:
  presidio_default : AnalyzerEngine() 기본값 (language="en", en_core_web_lg). "그냥 설치해서 쓰면" 얻는 결과.
  presidio_ko      : 한국어 spaCy 모델(ko_core_news_lg)로 이름·주소를 찾고, Presidio에 포함된 한국 인식기 5종과
                     전화 지역 KR을 켠 설정. 코드를 새로 만들지 않고 한국어용으로 맞출 수 있는 최선.

ko_core_news_lg는 KLUE로도 학습됐다. KLUE 결과는 이 설정에 유리하다.

    pip install presidio-analyzer
    python -m spacy download en_core_web_lg && python -m spacy download ko_core_news_lg
    python benchmark/run_presidio.py                                    # results/ 에 두 설정 모두
    python benchmark/run_presidio.py 문장.jsonl 예측.jsonl [ko|default]  # 다른 문장, 설정 하나
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

from presidio_analyzer import AnalyzerEngine, RecognizerRegistry
from presidio_analyzer.nlp_engine import NlpEngineProvider
from presidio_analyzer.predefined_recognizers import (
    CreditCardRecognizer,
    EmailRecognizer,
    KrBrnRecognizer,
    KrDriverLicenseRecognizer,
    KrFrnRecognizer,
    KrPassportRecognizer,
    KrRrnRecognizer,
    PhoneRecognizer,
    SpacyRecognizer,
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


def build_ko() -> AnalyzerEngine:
    nlp = NlpEngineProvider(nlp_configuration={
        "nlp_engine_name": "spacy",
        "models": [{"lang_code": "ko", "model_name": "ko_core_news_lg"}],
        "ner_model_configuration": {
            "model_to_presidio_entity_mapping": {
                "PS": "PERSON", "LC": "LOCATION", "OG": "ORGANIZATION", "DT": "DATE_TIME", "TI": "DATE_TIME",
            },
            "labels_to_ignore": ["QT"],
            "low_score_entity_names": [],
        },
    }).create_engine()
    registry = RecognizerRegistry(supported_languages=["ko"])
    for cls in (KrRrnRecognizer, KrFrnRecognizer, KrBrnRecognizer, KrPassportRecognizer,
                KrDriverLicenseRecognizer, EmailRecognizer, CreditCardRecognizer):
        registry.add_recognizer(cls(supported_language="ko"))
    registry.add_recognizer(PhoneRecognizer(supported_language="ko", supported_regions=("KR",)))
    registry.add_recognizer(SpacyRecognizer(
        supported_language="ko", supported_entities=["PERSON", "LOCATION", "ORGANIZATION", "DATE_TIME"]))
    return AnalyzerEngine(registry=registry, nlp_engine=nlp, supported_languages=["ko"])


BUILD = {"default": (AnalyzerEngine, "en"), "ko": (build_ko, "ko")}


def run(config: str, docs: list[dict], out: Path) -> None:
    make, language = BUILD[config]
    engine = make()
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        engine.analyze(text="워밍업 문장입니다.", language=language)
        for d in docs:
            t0 = time.perf_counter()
            found = engine.analyze(text=d["text"], language=language)
            ms = (time.perf_counter() - t0) * 1000
            preds = [
                # score_threshold는 기본값 0 그대로 (임계값 조정 없음)
                {"type": TYPE_MAP.get(r.entity_type, r.entity_type), "start": r.start, "end": r.end}
                for r in found
            ]
            f.write(json.dumps({"id": d["id"], "preds": preds, **({"ms": round(ms, 3)} if os.environ.get("BENCH_MS") else {})}, ensure_ascii=False) + "\n")
    print(f"presidio_{config} done → {out}")


def main() -> None:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "data" / "dataset.jsonl"
    docs = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]
    if len(sys.argv) > 2:
        run(sys.argv[3] if len(sys.argv) > 3 else "ko", docs, Path(sys.argv[2]))
        return
    for config in BUILD:
        run(config, docs, HERE / "results" / f"preds_presidio_{config}.jsonl")


if __name__ == "__main__":
    main()
