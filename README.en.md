# KrPII Gateway

[한국어 README](./README.md)

KrPII Gateway sits between your applications and the OpenAI, Anthropic or Gemini API. It finds **Korean personal data** (resident registration numbers, phone numbers, bank accounts, cards, names, addresses and more) in each request. Depending on the team's policy it lets the data through, replaces it with a token, or blocks the request. Tokens in the answer are turned back into the original values. Logs hold the type and count of what was found, never the text.

> ⚠️ **This is a learning project.** Detection is not perfect, and masked text can still identify a person through details such as age, gender and district. It does not guarantee legal compliance. Test it on your own data first.

```python
client = OpenAI(api_key="kp_...", base_url="http://localhost:8787/v1")
client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "환자 800101-1000008, 010-2345-6789 진료 요약해줘"}],
)
# The LLM receives: 환자 ${RRN_001}, ${PHONE_MOBILE_001} 진료 요약해줘
# Your app receives the answer with the original values restored.
```

That example assumes a policy of "mask". A new team blocks resident registration numbers by default.

## Install

You need Docker with Compose, and it must be running.

```bash
git clone https://github.com/seoyeon223/krpii.git && cd krpii
./init-secrets.sh                 # creates internal passwords and asks for your LLM API keys
docker compose up -d --wait       # builds the images the first time (a few minutes)
docker compose exec admin python -m app.create_admin admin@example.com   # first administrator; asks for a password
```

The admin screens are in Korean. The labels you need are given in brackets.

1. Sign in at http://localhost:8000. Under **팀과 정책** (Teams and policies), add a team and issue a key (**키 발급**).
2. Within 30 seconds the key works:

   ```bash
   curl http://localhost:8787/v1/chat/completions \
     -H "Authorization: Bearer kp_..." -H "Content-Type: application/json" \
     -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"010-1234-5678로 보낼 안내 문자를 써줘"}]}'
   ```

3. Replace the phone number with `주민번호 800101-1000008` (a fake resident registration number). The request is blocked with 403. Change that policy to **마스킹** (mask), wait 30 seconds and send it again: it goes through. Both requests appear under **요청 기록** (Request log).

Remote access, HTTPS, backups and upgrades are covered in [SETUP.md](./SETUP.md#docker-compose로-설치) (Korean).

## Architecture

```mermaid
flowchart LR
  app[Your app] -- "Bearer kp_..." --> gw
  browser[Admin's browser] --> admin
  subgraph docker [docker compose]
    gw["gateway :8787<br/>detect → policy → mask → restore"]
    internal["internal :8001<br/>not exposed"]
    admin["admin :8000<br/>policies, keys, logs"]
    db[("PostgreSQL<br/>no original text")]
    ret["retention<br/>deletes old logs"]
    gw -- "fetch policies and keys (every 10 s)<br/>send request logs" --> internal
    internal --> db
    admin --> db
    ret --> db
  end
  gw -- "masked request" --> llm[OpenAI / Anthropic / Gemini]
```

- **Detection** runs inside the gateway. A Rust library compiled to WASM handles numbers with patterns, checksums and nearby keywords. In `balanced` mode a small built-in model also finds names and addresses. In `fast` mode, the default, it does not.
- **If policies cannot be fetched, requests are blocked.** The gateway keeps using the last copy for up to five minutes and then answers 503.
- **Three roles**: administrator, team manager (own team only) and auditor (read only). Every role is tested against every API route and page.
- The gateway alone can also run on Cloudflare Workers, without the admin screens.
- The same detection engine also powers a [web page that masks files in the browser](https://seoyeon223.github.io/krpii/) ([krpii-web](./krpii-web/README.md)).

## Measurements

**Accuracy**, as recall / precision. An item counts as found only if every character is masked. ([method, data and comparison with other tools](./benchmark/README.md), Korean)

| Test | Patterns only (`fast`) | With built-in model (`balanced`) |
|---|---|---|
| **K-PII-Bench business documents** (1,000 synthetic documents, the most neutral test) | 45.2% / 100% | **84.6% / 98.0%** |
| Our own synthetic documents (600) | 57.8% / 98.6% | 97.4% / 99.2% |

On K-PII-Bench the built-in model fully masks 77% of names and only **50% of addresses**. Our own documents favour KrPII, because its rules were tuned on them. ko-pii with its optional 143 MB model is more accurate on K-PII-Bench (97.1% / 99.3%); the KrPII model is 15.5 MB.

**Added latency**, measured against a mock LLM and excluding the LLM's own time:

| Mode | Text length | Concurrent requests | Added p50 | Added p95 |
|---|---|---|---|---|
| `fast` | average 61 characters | 1 | 0.8 ms | **1.6** ms |
| `fast` | average 61 characters | 10 | 5.5 ms | 9.8 ms |
| `fast` | about 1,000 characters | 1 | 1.0 ms | 2.9 ms |
| `balanced` | average 61 characters | 1 | 35.4 ms | **45.1** ms |
| `balanced` | average 61 characters | 10 | 102.4 ms | 125.1 ms |
| `balanced` | about 1,000 characters | 1 | 618 ms | 667 ms |

<sub>2 January 2027, Apple M1, in the same container image that the install uses. 1,000 requests per row, or 50 for the 1,000-character rows.</sub>

## Known limits

- **Deliberate evasion is not stopped.** Splitting a number, base64, or writing digits as words gets through. This tool catches data pasted by mistake.
- **Some places are not checked**: images, PDFs, audio, thinking blocks, JSON key names, tool-call IDs and tool names.
- **Policy changes and key revocations are not instant.** They usually take about 10 seconds, or up to five minutes if the admin service is down.
- **Streaming is turned off** for requests that contain masked data. The answer arrives in one piece.
- **One gateway instance is assumed.** With several, each counts the per-minute request limit separately. The Docker version has no daily spending limit.
- **Only Gemini and Anthropic have been checked with real calls** (`gemini-3.5-flash-lite` and `claude-haiku-5-5`, 2 January 2027). Fake personal data was masked on the way out and restored in the answer, with and without streaming. OpenAI has been tested only against a mock. Run `node krpii-gateway/scripts/check-real-llm.mjs` to check with your own keys (see the top of that file).

[SECURITY.md](./SECURITY.md) (Korean) lists every problem found so far, including the ones from attacking a running install, and the risks that remain.

## License

MIT, except the built-in model file, which is CC BY-SA 4.0 ([notice](./krpii-gateway/models/krpii-ner-ko/NOTICE.md)). It is based on [newmean-ai/pii](https://github.com/newmean-ai/pii) (Apache-2.0).
