# 내장 모델 추가 학습

`models/krpii-ner-ko`를 만든 과정이다. newmean-ai/pii large(v1.1.0, q4e)를 한국어 문장 약 6만 개로 3 epoch 추가 학습했다. CPU 4코어로 약 50분 걸렸다.

## 데이터

| 데이터 | 쓴 부분 | 라이선스 |
|---|---|---|
| [KLUE-NER](https://huggingface.co/datasets/klue/klue) | train 19,507문장 + 이름을 바꾼 사본 | CC BY-SA 4.0 |
| [ko-pii-ner-100k](https://huggingface.co/datasets/seongyeon1/ko-pii-ner-100k) (KDPII, ai4privacy 재가공 + 합성) | train 중 30,489건 | CC BY 4.0 |
| [ko-pii-ner-legal-l5](https://huggingface.co/datasets/seongyeon1/ko-pii-ner-legal-l5) | train 2,400건 | CC BY 4.0 |

- KLUE validation과 KDPII test는 학습에 쓰지 않았다. KDPII는 대화 ID와 문장이 겹치지 않는 것을 확인했다.
- 이름·주소가 아닌 유형은 원래 모델의 예측을 목표로 삼아 유지한다.
- KoELECTRA 등 다른 이름 모델의 출력은 쓰지 않았다.

## 확신 기준 (`src/lib/name-filter.ts`의 `minNameMargin`)

KLUE train에서 뗀 1,500문장과 KDPII valid로 골랐다. 시험 데이터로는 조정하지 않았다.

## 실행

```bash
pip install torch onnx tokenizers pyarrow
mkdir work && cd work
HF=https://huggingface.co
for s in train validation; do curl -L -o $s.parquet $HF/datasets/klue/klue/resolve/main/ner/$s-00000-of-00001.parquet; done
for s in train test_kdpii; do curl -L -o k_$s.jsonl $HF/datasets/seongyeon1/ko-pii-ner-100k/resolve/main/$s.jsonl; done
curl -L -o l5_train.jsonl $HF/datasets/seongyeon1/ko-pii-ner-legal-l5/resolve/main/train.jsonl
for f in tokenizer.json onnx/model_q4e.onnx; do curl -L --create-dirs -o large/$f $HF/newmean-ai/pii-large/resolve/v1.1.0/$f; done
python ../data.py
python ../teacher.py large/onnx/model_q4e.onnx
python ../train.py large/onnx/model_q4e.onnx model_q4e.onnx 3 2e-4
```

결과를 `models/krpii-ner-ko/`에 넣고 `scripts/build-ner.mjs`의 `MODEL` 크기와 SHA-256을 바꾼다. 부동소수점 차이 때문에 다시 학습한 파일은 글자 그대로 같지 않을 수 있다.
