"""
소형 LLM으로 개인정보를 찾게 하는 비교 예측 생성 (CPU, llama.cpp, 4비트).

    pip install llama-cpp-python==0.3.38
    curl -L -o q2b.gguf https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf
    python benchmark/run_llm.py q2b.gguf 문장.jsonl 예측.jsonl [앞에서 몇 건]

모델은 원문 속 문자열을 JSON으로 답하고, 그 문자열이 원문에 있는 자리를 모두 가린다. 원문에 없는 답은 버린다.
출력 형식은 문법으로 강제하고 temperature는 0이다. 지시문은 저장소의 합성 문서로만 확인했다.
"""

import json
import sys
import time
from itertools import islice

from llama_cpp import Llama, LlamaGrammar

TYPES = ["PERSON", "ADDRESS", "PHONE", "EMAIL", "RRN", "ARN", "BRN", "CREDIT_CARD", "BANK_ACCOUNT", "PASSPORT", "DRIVER_LICENSE"]
SYSTEM = """한국어 글에서 개인정보를 찾아 JSON으로만 답한다. 원문에 적힌 글자 그대로 옮기고, 없으면 빈 목록을 답한다.
종류: PERSON(사람 이름), ADDRESS(주소), PHONE(전화번호), EMAIL(이메일), RRN(주민등록번호), ARN(외국인등록번호), BRN(사업자등록번호), CREDIT_CARD(카드번호), BANK_ACCOUNT(계좌번호), PASSPORT(여권번호), DRIVER_LICENSE(운전면허번호).
회사 이름, 직책, 날짜, 금액, 주문번호는 개인정보가 아니다."""
SHOTS = [
    ("고객 문지호님(010-0000-1234)이 부산 해운대구 센텀로 12, 3동 401호로 배송을 요청했습니다. 주문번호 20260102-77.",
     [("PERSON", "문지호"), ("PHONE", "010-0000-1234"), ("ADDRESS", "부산 해운대구 센텀로 12, 3동 401호")]),
    ("다음 주 회의는 오후 3시에 시작합니다.", []),
]
GRAMMAR = LlamaGrammar.from_json_schema(json.dumps({
    "type": "object", "required": ["pii"], "properties": {"pii": {"type": "array", "items": {
        "type": "object", "required": ["type", "text"],
        "properties": {"type": {"enum": TYPES}, "text": {"type": "string"}}}}}}), verbose=False)


def answer(items: list) -> str:
    return json.dumps({"pii": [{"type": t, "text": v} for t, v in items]}, ensure_ascii=False)


def prompt(text: str) -> str:
    turns = [("system", SYSTEM)]
    for q, a in SHOTS:
        turns += [("user", q), ("assistant", answer(a))]
    turns.append(("user", text))
    # 마지막의 빈 <think>는 Qwen의 "생각하지 않기" 형식이다
    return "".join(f"<|im_start|>{r}\n{t}<|im_end|>\n" for r, t in turns) + "<|im_start|>assistant\n<think>\n\n</think>\n\n"


def main() -> None:
    model, src, dst = sys.argv[1:4]
    limit = int(sys.argv[4]) if len(sys.argv) > 4 else None
    llm = Llama(model, n_ctx=4096, n_threads=4, verbose=False)
    # 지시문은 한 번만 계산해 두고 문서마다 되돌려 쓴다
    head, tail = prompt("\0").split("\0")
    head = llm.tokenize(head.encode(), special=True, add_bos=False)
    llm.eval(head)
    state = llm.save_state()
    cut = 0
    with open(src, encoding="utf-8") as f, open(dst, "w", encoding="utf-8", newline="\n") as out:
        for line in islice(f, limit):
            d = json.loads(line)
            t0 = time.perf_counter()
            llm.load_state(state)
            body = llm.tokenize((d["text"] + tail).encode(), special=True, add_bos=False)
            r = llm.create_completion(head + body, max_tokens=768, temperature=0, grammar=GRAMMAR)["choices"][0]
            ms = (time.perf_counter() - t0) * 1000
            try:
                items = json.loads(r["text"])["pii"]
            except (ValueError, KeyError):
                items = []
                cut += 1
            preds = []
            for it in items:
                v, i = it["text"].strip(), -1
                while v and (i := d["text"].find(v, i + 1)) >= 0:
                    preds.append({"type": it["type"], "start": i, "end": i + len(v)})
            out.write(json.dumps({"id": d["id"], "preds": preds, "ms": round(ms, 1)}) + "\n")
            out.flush()
    print("llm done, 형식이 깨진 답:", cut)


if __name__ == "__main__":
    main()
