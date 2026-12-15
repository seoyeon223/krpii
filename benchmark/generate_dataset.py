"""
합성 한국 PII 벤치마크 데이터셋 생성기.

- 실제 개인정보는 하나도 쓰지 않는다. 모든 번호는 난수로 만들고, 체크섬이 있는 타입은
  공개된 알고리즘으로 체크섬을 맞춘 "형식상 유효한 가짜"다.
- 이름은 성 + 임의 음절 조합, 주소는 실제 행정구역명 + 임의 도로명/번지 조합.
- 진료 기록 / 금융 상담 / 고객센터(배송) / 인사 문서 같은 실제 같은 문장 템플릿에 섞는다.
- PII처럼 생겼지만 PII가 아닌 숫자(주문번호, 날짜, 송장번호, 바코드 등)를 "decoy"로 함께 넣어
  오탐(false positive)을 따로 측정한다.

재현:
    python benchmark/generate_dataset.py            # seed=20261215, 600건
    python benchmark/generate_dataset.py --seed 1 --n 1000

출력: benchmark/data/dataset.jsonl
  {"id", "domain", "text",
   "spans":  [{"type", "start", "end", "text", "variant"}],   # 정답 PII (오프셋은 문자 단위)
   "decoys": [{"kind", "start", "end", "text"}]}              # PII 아님
"""

from __future__ import annotations

import argparse
import json
import random
from dataclasses import dataclass, field
from pathlib import Path

# ─────────────────────────────────────────────
# 체크섬 맞춘 가짜 번호 생성기
# ─────────────────────────────────────────────

RRN_W = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]


def _date6(rng: random.Random, y0: int, y1: int) -> tuple[str, int]:
    y = rng.randint(y0, y1)
    m = rng.randint(1, 12)
    d = rng.randint(1, 28)
    return f"{y % 100:02d}{m:02d}{d:02d}", y


def fake_rrn(rng: random.Random) -> tuple[str, str]:
    """(번호, variant). variant: 'checksum'(2020.10 이전 체계) | 'post2020'(뒷자리 임의)."""
    head, year = _date6(rng, 1950, 2010)
    g = rng.choice([1, 2]) if year < 2000 else rng.choice([3, 4])
    if rng.random() < 0.7:
        body = [g] + [rng.randint(0, 9) for _ in range(5)]
        digits = [int(c) for c in head] + body
        check = (11 - sum(d * w for d, w in zip(digits, RRN_W)) % 11) % 10
        num, variant = head + "".join(map(str, body)) + str(check), "checksum"
    else:
        # 2020.10 이후 발급/변경분: 성별 자리 뒤 6자리가 임의 → 체크섬 보장 안 됨
        num, variant = head + str(g) + "".join(str(rng.randint(0, 9)) for _ in range(6)), "post2020"
    return fmt_13(rng, num), variant


def fake_arn(rng: random.Random) -> tuple[str, str]:
    head, year = _date6(rng, 1960, 2005)
    g = rng.choice([5, 6]) if year < 2000 else rng.choice([7, 8])
    body = [g] + [rng.randint(0, 9) for _ in range(5)]
    digits = [int(c) for c in head] + body
    check = ((sum(d * w for d, w in zip(digits, RRN_W)) % 11) + 2) % 10
    return fmt_13(rng, head + "".join(map(str, body)) + str(check)), "checksum"


def fmt_13(rng: random.Random, n: str) -> str:
    return n[:6] + ("-" if rng.random() < 0.85 else "") + n[6:]


def fake_brn(rng: random.Random) -> tuple[str, str]:
    w = [1, 3, 7, 1, 3, 7, 1, 3, 5]
    d = [rng.randint(1, 9)] + [rng.randint(0, 9) for _ in range(8)]
    s = sum(a * b for a, b in zip(d, w)) + (d[8] * 5) // 10
    n = "".join(map(str, d)) + str((10 - s % 10) % 10)
    return (f"{n[:3]}-{n[3:5]}-{n[5:]}" if rng.random() < 0.8 else n), "checksum"


def luhn_complete(prefix: str, length: int, rng: random.Random) -> str:
    body = prefix + "".join(str(rng.randint(0, 9)) for _ in range(length - len(prefix) - 1))
    total = 0
    for i, ch in enumerate(reversed(body)):
        n = int(ch)
        if i % 2 == 0:  # 체크 디지트가 붙으면 홀수 자리 → 2배
            n *= 2
            n -= 9 if n > 9 else 0
        total += n
    return body + str((10 - total % 10) % 10)


def fake_card(rng: random.Random) -> tuple[str, str]:
    n = luhn_complete(rng.choice(["4", "5", "9410", "3"]), 16, rng)
    sep = rng.choice(["-", "-", " ", ""])
    return sep.join(n[i:i + 4] for i in range(0, 16, 4)), "luhn"


def fake_mobile(rng: random.Random) -> tuple[str, str]:
    mid = f"{rng.randint(2000, 9999)}"
    end = f"{rng.randint(0, 9999):04d}"
    style = rng.choices(["hyphen", "none", "space", "dot"], [70, 15, 10, 5])[0]
    sep = {"hyphen": "-", "none": "", "space": " ", "dot": "."}[style]
    return f"010{sep}{mid}{sep}{end}", style


def fake_landline(rng: random.Random) -> tuple[str, str]:
    area = rng.choice(["02", "031", "032", "051", "053", "062", "042", "064", "070"])
    mid = f"{rng.randint(200, 999)}" if area == "02" and rng.random() < 0.4 else f"{rng.randint(2000, 9999)}"
    return f"{area}-{mid}-{rng.randint(0, 9999):04d}", "hyphen"


SURNAMES = list("김이박최정강조윤장임한오서신권황안송류홍전고문양손배백허유남심노하곽성차주우구민진나지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용")
GIVEN = list("민서지수현준우영진하은도윤예연호성훈혜정경재승희동혁태원선미유주아은빈채규석건")
ROMAN = ["minji", "seojun", "jiwoo", "hyunwoo", "yerin", "dohyun", "sujin", "jaehyuk", "haeun", "taeyang"]
DOMAINS = ["example.com", "example.co.kr", "mail.example.kr", "test-hospital.kr", "corp.example.org"]


def fake_name(rng: random.Random) -> tuple[str, str]:
    return rng.choice(SURNAMES) + rng.choice(GIVEN) + rng.choice(GIVEN), "name"


def fake_email(rng: random.Random) -> tuple[str, str]:
    user = rng.choice(ROMAN) + rng.choice(["", ".", "_"]) + str(rng.randint(1, 999))
    return f"{user}@{rng.choice(DOMAINS)}", "email"


CITIES = [
    ("서울특별시", ["강남구", "마포구", "송파구", "노원구", "관악구"]),
    ("부산광역시", ["해운대구", "부산진구", "사하구"]),
    ("경기도", ["성남시 분당구", "수원시 영통구", "고양시 일산동구"]),
    ("대구광역시", ["수성구", "달서구"]),
    ("인천광역시", ["연수구", "남동구"]),
]
ROADS = ["한빛로", "새솔길", "푸른숲로", "다온대로", "누리길", "가람로", "별빛로"]


def fake_address(rng: random.Random) -> tuple[str, str]:
    city, gus = rng.choice(CITIES)
    addr = f"{city} {rng.choice(gus)} {rng.choice(ROADS)} {rng.randint(1, 300)}"
    if rng.random() < 0.5:
        addr += f", {rng.randint(101, 120)}동 {rng.randint(1, 25)}0{rng.randint(1, 4)}호"
    return addr, "road"


def fake_account(rng: random.Random) -> tuple[str, str]:
    bank, groups = rng.choice([
        ("국민은행", (6, 2, 6)), ("신한은행", (3, 3, 6)), ("우리은행", (4, 3, 6)),
        ("하나은행", (3, 6, 5)), ("농협", (3, 4, 4, 2)), ("카카오뱅크", (4, 2, 7)),
    ])
    num = "-".join("".join(str(rng.randint(0, 9)) for _ in range(g)) for g in groups)
    return num, bank


def fake_passport(rng: random.Random) -> tuple[str, str]:
    if rng.random() < 0.5:
        return f"M{rng.randint(0, 99999999):08d}", "old"
    # 2021.12 이후 차세대 여권: M + 숫자3 + 영문1 + 숫자4
    return f"M{rng.randint(0, 999):03d}{rng.choice('ABCDEFGH')}{rng.randint(0, 9999):04d}", "new2021"


GEN = {
    "RRN": fake_rrn, "ARN": fake_arn, "BRN": fake_brn, "CREDIT_CARD": fake_card,
    "PHONE_MOBILE": fake_mobile, "PHONE_LANDLINE": fake_landline, "EMAIL": fake_email,
    "PERSON": fake_name, "ADDRESS": fake_address, "BANK_ACCOUNT": fake_account,
    "PASSPORT": fake_passport,
}

# ─────────────────────────────────────────────
# decoy (PII 아님) 생성기
# ─────────────────────────────────────────────


def d_digits(rng: random.Random, n: int) -> str:
    return "".join(str(rng.randint(0, 9)) for _ in range(n))


DECOY = {
    "주문번호": lambda r: f"{r.randint(2023, 2026)}{r.randint(1, 12):02d}{r.randint(1, 28):02d}-{d_digits(r, 7)}",
    "주문번호_16자리": lambda r: d_digits(r, 16),
    "날짜": lambda r: r.choice(["{y}-{m:02d}-{d:02d}", "{y}.{m:02d}.{d:02d}", "{y}년 {m}월 {d}일"]).format(
        y=r.randint(2020, 2026), m=r.randint(1, 12), d=r.randint(1, 28)),
    "송장번호": lambda r: d_digits(r, 12),
    "바코드(EAN-13)": lambda r: "880" + d_digits(r, 10),
    "고객번호_10자리": lambda r: d_digits(r, 10),
    "금액": lambda r: f"{r.randint(1, 9999) * 100:,}원",
    "사건번호": lambda r: f"{r.randint(2020, 2026)}가합{r.randint(1000, 99999)}",
    "예약번호": lambda r: f"R{r.randint(2023, 2026)}{d_digits(r, 9)}",
    "검사수치": lambda r: r.choice([f"혈압 {r.randint(100, 160)}/{r.randint(60, 100)}",
                                    f"공복혈당 {r.randint(70, 200)}mg/dL", f"BMI {r.randint(18, 35)}.{r.randint(0, 9)}"]),
    "버전": lambda r: f"v{r.randint(1, 9)}.{r.randint(0, 20)}.{r.randint(0, 99)}",
    "IP처럼 생긴 버전": lambda r: f"{r.randint(1, 9)}.{r.randint(0, 9)}.{r.randint(0, 9)}.{r.randint(0, 999)}",
}

# ─────────────────────────────────────────────
# 문장 템플릿 — {TYPE} 는 PII, {@kind} 는 decoy
# ─────────────────────────────────────────────

TEMPLATES = {
    "진료기록": [
        "환자 {PERSON}(주민번호 {RRN})님, {@날짜} 외래 내원. {@검사수치}, 경과 관찰 예정.",
        "{@날짜} 입원. 보호자 {PERSON} 연락처 {PHONE_MOBILE}. 주소 {ADDRESS}.",
        "외국인 환자 {PERSON}, 외국인등록번호 {ARN}, 여권 {PASSPORT}. 통역 필요.",
        "{PERSON} 환자 퇴원 안내문을 {EMAIL}로 발송함. 다음 예약 {@예약번호}.",
        "주치의 소견: {@검사수치}. 보호자({PERSON}, {PHONE_MOBILE})에게 설명 완료.",
        "진료비 영수증 재발급 요청. 환자 주민등록번호 {RRN}, 연락처 {PHONE_LANDLINE}.",
        "{@날짜} 검사 결과 {@검사수치}. 환자 {PERSON}님께 문자 안내({PHONE_MOBILE}).",
    ],
    "금융상담": [
        "고객 {PERSON}님 카드({CREDIT_CARD}) 분실 신고 접수. 회신 번호 {PHONE_MOBILE}.",
        "환불 계좌: {BANK_ACCOUNT} (예금주 {PERSON}). 처리 예정일 {@날짜}, 금액 {@금액}.",
        "사업자등록번호 {BRN} 법인카드 한도 상향 요청, 담당자 {PERSON} {EMAIL}.",
        "대출 상담 고객 {PERSON}, 주민번호 {RRN}, 자택 {ADDRESS}.",
        "카드번호 {CREDIT_CARD} 결제 취소 요청, 고객번호 {@고객번호_10자리}.",
        "{PERSON} 고객이 {@금액} 이체 오류 문의. 연락처 {PHONE_MOBILE}.",
    ],
    "고객센터": [
        "주문번호 {@주문번호} 배송 문의. 받는 분 {PERSON}, {ADDRESS}, {PHONE_MOBILE}.",
        "송장번호 {@송장번호} 배송 지연. 고객 이메일 {EMAIL}.",
        "상품 바코드 {@바코드(EAN-13)} 교환 요청. 주문번호 {@주문번호_16자리}.",
        "고객 {PERSON}님 문의: 결제 금액 {@금액}, 주문번호 {@주문번호}. 회신 {EMAIL}",
        "앱 버전 {@버전}에서 로그인 오류. 회원 연락처 {PHONE_MOBILE}, 빌드 {@IP처럼 생긴 버전}.",
        "예약번호 {@예약번호} 변경 요청, 예약자 {PERSON} {PHONE_LANDLINE}.",
    ],
    "인사문서": [
        "신규 입사자 {PERSON}, 주민등록번호 {RRN}, 급여 계좌 {BANK_ACCOUNT}.",
        "{PERSON} 사원 주소 변경: {ADDRESS}. 비상연락처 {PHONE_MOBILE}.",
        "외주 계약 업체 사업자번호 {BRN}, 담당자 {PERSON}({EMAIL}). 계약일 {@날짜}.",
        "법무팀 {@사건번호} 관련 자료, 담당 {PERSON} {PHONE_LANDLINE}.",
    ],
}

# 계좌번호는 앞쪽에 은행명이 있어야 자연스러우므로 템플릿 치환 시 은행명을 붙인다.


@dataclass
class Doc:
    id: str
    domain: str
    text: str = ""
    spans: list = field(default_factory=list)
    decoys: list = field(default_factory=list)


def render(rng: random.Random, doc_id: str, domain: str, template: str) -> Doc:
    doc = Doc(id=doc_id, domain=domain)
    out = []
    pos = 0
    i = 0
    while i < len(template):
        if template[i] == "{":
            j = template.index("}", i)
            key = template[i + 1:j]
            if key.startswith("@"):
                kind = key[1:]
                val = DECOY[kind](rng)
                doc.decoys.append({"kind": kind, "start": pos, "end": pos + len(val), "text": val})
            else:
                val, variant = GEN[key](rng)
                if key == "BANK_ACCOUNT":
                    prefix = variant + " "
                    out.append(prefix)
                    pos += len(prefix)
                doc.spans.append({"type": key, "start": pos, "end": pos + len(val), "text": val, "variant": variant})
            out.append(val)
            pos += len(val)
            i = j + 1
        else:
            out.append(template[i])
            pos += 1
            i += 1
    doc.text = "".join(out)
    for s in doc.spans + doc.decoys:
        assert doc.text[s["start"]:s["end"]] == s["text"]
    return doc


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=20261215)
    ap.add_argument("--n", type=int, default=600)
    ap.add_argument("--out", default=str(Path(__file__).parent / "data" / "dataset.jsonl"))
    args = ap.parse_args()

    rng = random.Random(args.seed)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    domains = list(TEMPLATES)
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        for k in range(args.n):
            domain = domains[k % len(domains)]
            doc = render(rng, f"d{k:04d}", domain, rng.choice(TEMPLATES[domain]))
            f.write(json.dumps(doc.__dict__, ensure_ascii=False) + "\n")
    print(f"wrote {args.n} docs → {args.out}")


if __name__ == "__main__":
    main()
