"""
KLUE-NER(실제 뉴스·리뷰 문장, 인명 정답 포함)로 인명 탐지를 재기 위한 준비.

    pip install pyarrow
    curl -L -o validation.parquet https://huggingface.co/datasets/klue/klue/resolve/main/ner/validation-00000-of-00001.parquet
    python benchmark/klue/prepare.py validation.parquet OUT_DIR

OUT_DIR/klue.jsonl       원문 1,500문장 (배우·정치인·외국인·캐릭터 이름이 많다)
OUT_DIR/klue_names.jsonl 이름이 모두 한국식 세 글자인 문장만 골라 임의의 이름으로 바꾼 것.
                         게이트웨이가 만날 일반인 이름에 더 가깝다.

KLUE는 CC BY-SA 4.0이라 문장은 저장소에 넣지 않는다.
"""

import json
import random
import re
import sys
from pathlib import Path

import pyarrow.parquet as pq

SUR = "김김김김이이이박박최최정정강조윤장임한오서신권황안송류전홍고문양손배백허남심노하곽성차주우구민나진지엄채원천방공현함변염여추도소석선설마길"
FIRST = "민서지하예도준현수은영정재성승태경상동혜유윤시주진종광병기명미선연인희원보소다가나채규찬건"
SECOND = "준우호현민영수진희경아연은정석훈철식섭환혁빈율윤서원린하나림주미숙자순옥재성규태찬"
NAME = re.compile(f"^[{SUR}국맹모어육금왕봉표][가-힣]{{2}}$")


def main() -> None:
    table = pq.read_table(sys.argv[1])
    tags = json.loads(table.schema.metadata[b"huggingface"])["info"]["features"]["ner_tags"]["feature"]["names"]
    rows = table.to_pylist()
    random.Random(1).shuffle(rows)
    docs = []
    for r in rows:
        spans, pos, cur = [], 0, None
        for ch, tag in zip(r["tokens"], (tags[t] for t in r["ner_tags"])):
            if tag.startswith("B-"):
                cur = [tag[2:], pos, pos + len(ch)]
                spans.append(cur)
            elif tag.startswith("I-") and cur:
                cur[2] = pos + len(ch)
            else:
                cur = None
            pos += len(ch)
        docs.append({"text": "".join(r["tokens"]), "persons": [s[1:] for s in spans if s[0] == "PS"]})

    rng = random.Random(7)
    replaced = []
    for d in docs:
        if not d["persons"] or not all(NAME.match(d["text"][s:e]) for s, e in d["persons"]):
            continue
        chars, names = list(d["text"]), {}
        for s, e in d["persons"]:
            chars[s:e] = names.setdefault(d["text"][s:e], rng.choice(SUR) + rng.choice(FIRST) + rng.choice(SECOND))
        replaced.append({"text": "".join(chars), "persons": d["persons"]})

    out = Path(sys.argv[2])
    for name, data in (("klue", docs[:1500]), ("klue_names", replaced)):
        lines = [json.dumps({"id": i, **d}, ensure_ascii=False) for i, d in enumerate(data)]
        (out / f"{name}.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(name, len(data), "문장,", sum(len(d["persons"]) for d in data), "이름")


if __name__ == "__main__":
    main()
