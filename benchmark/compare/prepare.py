"""
외부 데이터로 비교하기 위한 준비. 문장은 저장소에 넣지 않는다.

    curl -L -o kpb.jsonl https://huggingface.co/datasets/woohyun212/k-pii-bench/resolve/844f92f7beba98fa964f957ba324017e82451701/data/test_track_a.jsonl
    curl -L -o kdpii.json https://raw.githubusercontent.com/Marker-Inc-Korea/ko-pii/5a88525e2b7fa6ea9cc669a98150a03d4eec95b8/data/kdpii/test.json
    python benchmark/klue/prepare.py validation.parquet KLUE_DIR
    python benchmark/compare/prepare.py kpb.jsonl kdpii.json KLUE_DIR OUT_DIR

OUT_DIR에 kpb, kdpii, klue_names, klue .jsonl을 만든다. 이 벤치마크에서 비교하지 않는 유형은 이름 앞에 ~를 붙여
남긴다 (그 자리를 가린 것은 오탐으로 세지 않는다).
"""

import hashlib
import json
import sys
from pathlib import Path

KPB = {
    "PERSON": "PERSON", "EMAIL_ADDRESS": "EMAIL", "KR_PHONE_NUMBER": "PHONE", "KR_RRN": "RRN",
    "KR_BANK_ACCOUNT": "BANK_ACCOUNT", "KR_DRIVER_LICENSE": "DRIVER_LICENSE", "KR_PASSPORT": "PASSPORT",
    "KR_LOCATION": "ADDRESS", "CREDIT_CARD": "CREDIT_CARD",
}
KDPII = {
    "PS_NAME": "PERSON", "TMI_EMAIL": "EMAIL", "QT_PHONE": "PHONE", "QT_MOBILE": "PHONE", "QT_RESIDENT_NUMBER": "RRN",
    "QT_ALIEN_NUMBER": "ARN", "QT_ACCOUNT_NUMBER": "BANK_ACCOUNT", "QT_DRIVER_NUMBER": "DRIVER_LICENSE",
    "QT_PASSPORT_NUMBER": "PASSPORT", "LC_ADDRESS": "ADDRESS", "QT_CARD_NUMBER": "CREDIT_CARD",
}
# doc_id의 SHA-256 순서로 고른 1,000건. ko-pii가 공개 기록에서 쓴 순위(0~5000대, 17000대, 20000대)와 겹치지 않는다.
KPB_RANKS = slice(23000, 24000)


def main() -> None:
    kpb, kdpii, klue, out = map(Path, sys.argv[1:5])

    def write(name: str, docs: list[dict]) -> None:
        (out / f"{name}.jsonl").write_text(
            "".join(json.dumps(d, ensure_ascii=False) + "\n" for d in docs), encoding="utf-8")
        print(name, len(docs))

    rows = [json.loads(line) for line in open(kpb, encoding="utf-8")]
    rows.sort(key=lambda r: (hashlib.sha256(r["doc_id"].encode()).hexdigest(), r["doc_id"]))
    write("kpb", [
        {"id": r["doc_id"], "text": r["text"], "group": r["template_id"],
         "spans": [{"type": KPB.get(e["type"], "~" + e["type"]), "start": e["start"], "end": e["end"]}
                   for e in r["entities"]]}
        for r in rows[KPB_RANKS]])
    write("kdpii", [
        {"id": r["sent_idx"], "text": r["sentence"],
         "spans": [{"type": KDPII.get(p["label"], "~" + p["label"]), "start": p["begin"], "end": p["end"]}
                   for p in r["PII_set"]]}
        for r in json.loads(kdpii.read_text(encoding="utf-8"))])
    for name in ("klue_names", "klue"):
        docs = [json.loads(line) for line in open(klue / f"{name}.jsonl", encoding="utf-8")]
        write(name, [{"id": d["id"], "text": d["text"],
                      "spans": [{"type": "PERSON", "start": s, "end": e} for s, e in d["persons"]]} for d in docs])


if __name__ == "__main__":
    main()
