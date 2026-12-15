"""
scripts/demo.mjs 의 실제 터미널 출력(ANSI 색상 포함)을 애니메이션 SVG로 변환.
GitHub README에서 <img>로 넣으면 줄이 순서대로 나타난다.

    cd krpii-gateway && node scripts/demo.mjs | python ../docs/demo/render_svg.py > ../docs/demo/demo.svg
"""

import html
import re
import sys

COLORS = {"31": "#d1242f", "32": "#1a7f37", "33": "#9a6700", "36": "#0969da"}
PROMPT = "$ node scripts/demo.mjs"


def spans(line: str) -> str:
    out, color, bold, dim = [], None, False, False
    for part in re.split(r"(\x1b\[[0-9;]*m)", line):
        m = re.fullmatch(r"\x1b\[([0-9;]*)m", part)
        if m:
            code = m.group(1)
            if code in ("0", ""):
                color, bold, dim = None, False, False
            elif code == "1":
                bold = True
            elif code == "2":
                dim = True
            elif code in COLORS:
                color = COLORS[code]
            continue
        if not part:
            continue
        attrs = []
        if color:
            attrs.append(f'fill="{color}"')
        if bold:
            attrs.append('font-weight="700"')
        if dim:
            attrs.append('fill-opacity="0.55"')
        out.append(f"<tspan {' '.join(attrs)}>{html.escape(part)}</tspan>" if attrs else html.escape(part))
    return "".join(out)


def visual_width(s: str) -> float:
    plain = re.sub(r"\x1b\[[0-9;]*m", "", s)
    return sum(15.0 if ord(ch) > 0x2E80 else 8.4 for ch in plain)


def main() -> None:
    lines = [PROMPT] + sys.stdin.read().rstrip("\n").split("\n")
    lh, top, left = 24, 52, 22
    width = int(max(visual_width(l) for l in lines) + 2 * left)
    height = top + lh * len(lines) + 20
    body, step, t = [], 0, 0.0
    for i, line in enumerate(lines):
        if line.strip() and not line.startswith(" "):
            step += 1
            t = 0.4 + (step - 1) * 1.1  # 섹션 제목 단위로 순차 등장
        y = top + i * lh
        body.append(f'<text x="{left}" y="{y}" class="l s{step}">{spans(line)}</text>')
    total = t + 4
    # 모든 줄이 같은 주기를 공유하고, 단계마다 등장 시점(%)만 다르게 — 반복해도 어긋나지 않음
    frames = "".join(
        f"@keyframes k{k}{{0%,{p:.1f}%{{opacity:0}}{p + 1.5:.1f}%,92%{{opacity:1}}100%{{opacity:0}}}}"
        f".s{k}{{animation:k{k} {total:.1f}s infinite}}"
        for k in range(1, step + 1)
        for p in [100 * (0.4 + (k - 1) * 1.1) / total]
    )
    print(f'''<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="img" aria-label="KrPII 마스킹 → LLM → 복원 데모">
<style>
.l{{font-family:"D2Coding","Noto Sans Mono CJK KR","Malgun Gothic",ui-monospace,Menlo,Consolas,monospace;font-size:14px;fill:#1f2328;opacity:0}}
{frames}
</style>
<rect width="100%" height="100%" rx="10" fill="#f6f8fa" stroke="#d0d7de"/>
<circle cx="22" cy="20" r="6" fill="#ff5f57"/><circle cx="42" cy="20" r="6" fill="#febc2e"/><circle cx="62" cy="20" r="6" fill="#28c840"/>
{chr(10).join(body)}
</svg>''')


if __name__ == "__main__":
    main()
