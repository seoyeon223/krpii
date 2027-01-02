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

## Measurements

**Accuracy** on synthetic Korean business documents with fake data ([method and data](./benchmark/README.md), Korean):

| 600 documents, 1,315 PII items | Numbers only (`fast`) | With built-in model (`balanced`) | Microsoft Presidio with Korean recognizers |
|---|---|---|---|
| Recall | 57.8% | 97.3% | 36.4% |
| Precision | 98.6% | 98.8% | 89.1% |

A new set of 1,000 documents gave 96.6% recall and 98.0% precision in `balanced` mode. These figures favour the built-in model, because it was trained on similar synthetic text. On real news and review sentences it found 69% of personal names and wrongly masked something in 8.8% of sentences that had no name.

**Added latency**, measured against a mock LLM and excluding the LLM's own time:

| Mode | Text length | Concurrent requests | Added p50 | Added p95 |
|---|---|---|---|---|
| `fast` | average 61 characters | 1 | 1.0 ms | **3.3** ms |
| `fast` | average 61 characters | 10 | 7.8 ms | 13.4 ms |
| `fast` | about 1,000 characters | 1 | 1.0 ms | 1.6 ms |
| `balanced` | average 61 characters | 1 | 24.7 ms | **33.1** ms |
| `balanced` | average 61 characters | 10 | 68.8 ms | 103.6 ms |
| `balanced` | about 1,000 characters | 1 | 422 ms | 505 ms |

<sub>2 January 2027, Apple M1, in the same container image that the install uses. 1,000 requests per row, or 50 for the 1,000-character rows.</sub>

## Known limits

- **Deliberate evasion is not stopped.** Splitting a number, base64, or writing digits as words gets through. This tool catches data pasted by mistake.
- **Some places are not checked**: images, PDFs, audio, thinking blocks, JSON key names, tool-call IDs and tool names.
- **Policy changes and key revocations are not instant.** They usually take about 10 seconds, or up to five minutes if the admin service is down.
- **Streaming is turned off** for requests that contain masked data. The answer arrives in one piece.
- **One gateway instance is assumed.** With several, each counts the per-minute request limit separately. The Docker version has no daily spending limit.
- **Real LLM calls are not verified yet.** All tests use a mock. Run `node krpii-gateway/scripts/check-real-llm.mjs` to check with your own keys (see the top of that file).

[SECURITY.md](./SECURITY.md) (Korean) lists every problem found so far, including the ones from attacking a running install, and the risks that remain.

## License

MIT. The built-in name and address model is [newmean-ai/pii](https://github.com/newmean-ai/pii) (Apache-2.0).
