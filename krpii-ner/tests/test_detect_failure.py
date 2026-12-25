"""
/detect 가 NER 모델 실패를 어떻게 알리는지.

이전에는 모델이 실패해도 도메인 룰 결과만 담아 200으로 돌려줬다. 게이트웨이는 그것을
'이름·주소가 없는 정상 결과'로 받아 마스킹 없이 업스트림에 보냈다. 지금은 503을 돌려준다.

모델(torch/transformers)을 불러오지 않도록 app.ner 를 가짜 모듈로 바꿔 끼운다.
"""

import asyncio
import sys
import types

import pytest

fastapi = pytest.importorskip("fastapi")


class _Entity:
    def __init__(self, entity_type, start, end, text, confidence):
        self.entity_type, self.start, self.end, self.text, self.confidence = (
            entity_type, start, end, text, confidence,
        )


class _FakeModel:
    fail = False

    def detect(self, text):
        if _FakeModel.fail:
            raise RuntimeError("model crashed")
        i = text.find("홍길동")
        return [] if i < 0 else [_Entity("PERSON", i, i + 3, "홍길동", 0.9)]


_fake_ner = types.ModuleType("app.ner")
_fake_ner.NerModel = types.SimpleNamespace(get=lambda: _FakeModel())
sys.modules["app.ner"] = _fake_ner

from app import main  # noqa: E402  (가짜 모듈을 먼저 등록해야 한다)


def _run(coro):
    return asyncio.run(coro)


def test_model_failure_returns_503():
    _FakeModel.fail = True
    try:
        with pytest.raises(fastapi.HTTPException) as e:
            _run(main.detect(main.DetectRequest(text="환자 홍길동 진료비 계좌")))
        assert e.value.status_code == 503
    finally:
        _FakeModel.fail = False


def test_batch_model_failure_returns_503():
    _FakeModel.fail = True
    try:
        with pytest.raises(fastapi.HTTPException) as e:
            _run(main.detect_batch([main.DetectRequest(text="홍길동")]))
        assert e.value.status_code == 503
    finally:
        _FakeModel.fail = False


def test_model_ok_returns_ner_matches():
    res = _run(main.detect(main.DetectRequest(text="환자 홍길동입니다", include_domain=False)))
    assert [(m.entity_type, m.matched_text, m.source) for m in res.matches] == [("PERSON", "홍길동", "ner")]
