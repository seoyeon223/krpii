"""krpii-ner의 KoELECTRA로 예측: python benchmark/klue/run_koelectra.py 문장.jsonl 예측.jsonl"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[2] / "krpii-ner"))
from app.ner import NerModel  # noqa: E402

model = NerModel.get()
with open(sys.argv[2], "w", encoding="utf-8") as out:
    for line in open(sys.argv[1], encoding="utf-8"):
        d = json.loads(line)
        preds = [{"type": e.entity_type, "start": e.start, "end": e.end} for e in model.detect(d["text"])]
        out.write(json.dumps({"id": d["id"], "preds": preds}) + "\n")
