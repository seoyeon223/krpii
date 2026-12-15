"""
KoELECTRA NER 모델 로더 + 추론.

성능 목표:
  - 콜드 스타트: ~5초 (모델 다운로드 제외)
  - 추론: ~50-150ms / 1KB 텍스트 (CPU, Fly.io shared-cpu-1x)
  - 메모리: ~150-200MB RSS
"""

import logging
import os
import threading
from dataclasses import dataclass
from typing import Optional

import torch
from transformers import AutoTokenizer, AutoModelForTokenClassification, pipeline

from .labels import MIN_CONFIDENCE, map_label

logger = logging.getLogger(__name__)

DEFAULT_MODEL = "Leo97/KoELECTRA-small-v3-modu-ner"
DEFAULT_REVISION = "bb9d562674e260712d9779f140ff5564a9e44d36"  # 2026-12-15 확인


@dataclass
class NerEntity:
    """NER이 찾은 엔티티 1건"""
    entity_type: str   # "PERSON" | "ADDRESS" | "ORGANIZATION"
    start: int         # 텍스트 내 바이트 단위 시작 (UTF-8)
    end: int           # 바이트 단위 끝 (exclusive)
    text: str          # 매치된 원본
    confidence: float  # 0.0 ~ 1.0


class NerModel:
    """싱글톤 NER 모델. 워커 프로세스당 한 번만 로드."""

    _instance: Optional["NerModel"] = None
    _lock = threading.Lock()

    @classmethod
    def get(cls) -> "NerModel":
        if cls._instance is None:
            with cls._lock:
                if cls._instance is None:
                    cls._instance = cls()
        return cls._instance

    def __init__(self) -> None:
        model_name = os.environ.get("NER_MODEL", DEFAULT_MODEL)
        # 공급망: 모델은 커밋 해시로 고정하고 safetensors만 읽는다.
        # 저장소 main 브랜치가 바뀌어도 검증한 가중치만 쓰고, pickle(pytorch_model.bin)은
        # 로드 시 임의 코드를 실행할 수 있으므로 쓰지 않는다. Dockerfile의 NER_MODEL_REVISION과 같아야 한다.
        revision = os.environ.get("NER_MODEL_REVISION", DEFAULT_REVISION)
        logger.info("Loading NER model: %s@%s", model_name, revision[:12])

        # CPU 사용 강제 — Fly.io shared CPU는 GPU 없음, 메모리 절약
        self.device = torch.device("cpu")
        torch.set_num_threads(int(os.environ.get("TORCH_THREADS", "2")))

        self.tokenizer = AutoTokenizer.from_pretrained(model_name, revision=revision)
        self.model = AutoModelForTokenClassification.from_pretrained(
            model_name, revision=revision, use_safetensors=True
        )
        self.model.eval()
        # PyTorch 2.x — 추론 최적화
        if hasattr(torch, "compile") and os.environ.get("TORCH_COMPILE") == "1":
            self.model = torch.compile(self.model, mode="reduce-overhead")

        # HuggingFace pipeline의 aggregation_strategy="simple"이
        # 토큰을 단어 단위로 묶어주고 BIO 태그 해소까지 처리해줌
        self.pipe = pipeline(
            task="token-classification",
            model=self.model,
            tokenizer=self.tokenizer,
            aggregation_strategy="simple",
            device=-1,  # CPU
        )
        logger.info("NER model loaded successfully")

    @torch.inference_mode()
    def detect(self, text: str) -> list[NerEntity]:
        """텍스트에서 엔티티 추출 → PII 타입만 필터링.

        모델 입력 한계: 512 토큰 (~1500자 한국어). 더 길면 청크 분할.
        """
        if not text or not text.strip():
            return []

        # 긴 텍스트는 청크로 나눠서 처리 (오버랩 50자)
        results: list[NerEntity] = []
        chunk_size = 1400  # 안전 마진
        overlap = 50

        if len(text) <= chunk_size:
            results = self._detect_chunk(text, 0)
        else:
            offset = 0
            while offset < len(text):
                # UTF-8 안전한 청크 자르기
                end = min(offset + chunk_size, len(text))
                chunk = text[offset:end]
                chunk_entities = self._detect_chunk(chunk, offset)
                results.extend(chunk_entities)
                if end >= len(text):
                    break
                offset += chunk_size - overlap

        # 중복 제거 (오버랩 영역에서 중복 가능)
        return _deduplicate(results)

    def _detect_chunk(self, text: str, offset: int) -> list[NerEntity]:
        raw = self.pipe(text)
        entities: list[NerEntity] = []
        for ent in raw:
            # ent: {"entity_group": "PS", "score": 0.99, "word": "홍길동", "start": 5, "end": 8}
            label = ent.get("entity_group") or ent.get("entity")
            if not label:
                continue
            pii_type = map_label(label)
            if pii_type is None:
                continue
            score = float(ent["score"])
            if score < MIN_CONFIDENCE.get(pii_type, 0.75):
                continue
            entities.append(
                NerEntity(
                    entity_type=pii_type,
                    start=offset + int(ent["start"]),
                    end=offset + int(ent["end"]),
                    text=text[int(ent["start"]):int(ent["end"])],
                    confidence=score,
                )
            )
        return entities


def _deduplicate(entities: list[NerEntity]) -> list[NerEntity]:
    """같은 (start, end) 중복 제거 — 신뢰도 높은 것만 남김."""
    seen: dict[tuple[int, int], NerEntity] = {}
    for e in entities:
        key = (e.start, e.end)
        if key not in seen or e.confidence > seen[key].confidence:
            seen[key] = e
    return sorted(seen.values(), key=lambda x: x.start)
