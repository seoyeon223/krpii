# krpii-ner-ko

newmean-ai/pii large v1.1.0(Apache-2.0, Copyright 2026 newmean.ai)의 가중치를 고친 모델이다. KrPII가 한국어 문장으로 추가 학습했다.

**이 폴더의 모델 파일은 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)으로 배포한다.** 학습 데이터 KLUE가 CC BY-SA 4.0이라 같은 조건을 따랐다. 상업적으로 쓸 수 있다. 고친 모델을 배포할 때는 출처를 밝히고 같은 라이선스를 붙여야 한다. KrPII 코드의 라이선스는 바뀌지 않는다. 원본의 Apache-2.0 고지는 @newmean-ai/pii 패키지의 LICENSE와 NOTICE를 따른다.

학습 데이터 출처:

- KLUE-NER — Park et al., "KLUE: Korean Language Understanding Evaluation", 2021. CC BY-SA 4.0. https://github.com/KLUE-benchmark/KLUE
- KDPII — "KDPII: A New Korean Dialogic Dataset for the Deidentification of Personally Identifiable Information", IEEE Access, 2024. CC BY 4.0. https://doi.org/10.5281/zenodo.10968609
- pii-masking-openpii-1.5m — Copyright (c) 2026 Ai Suisse SA. CC BY 4.0. https://huggingface.co/datasets/ai4privacy/pii-masking-openpii-1.5m
- ko-pii-ner-100k, ko-pii-ner-legal-l5 — seongyeon1. CC BY 4.0. https://huggingface.co/seongyeon1

만든 방법: `krpii-gateway/ner-train/README.md`
