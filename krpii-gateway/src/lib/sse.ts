/**
 * SSE 도우미.
 *
 * - formatAnthropicSse: PII 때문에 비스트리밍으로 강등한 Anthropic 응답을
 *   실제 Messages 스트림과 같은 이벤트 순서로 다시 만든다.
 * - observeSseUsage: 패스스루 스트림을 바꾸지 않고 흘려보내면서 usage(토큰 수)만 읽는다.
 *   일일 예산과 감사 로그의 토큰 수를 스트리밍 요청에서도 채우기 위해 쓴다.
 */

import type { Upstream } from '../types';

function event(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Anthropic Messages 스트림 형식:
 *   message_start → (content_block_start → content_block_delta* → content_block_stop)* →
 *   message_delta(stop_reason, usage) → message_stop
 * SDK는 이 이벤트들을 이어 붙여 최종 메시지를 만든다. 예전 구현은 message_start 하나에
 * 완성된 content를 실어 보냈는데, SDK는 message_start의 content를 무시하고 delta만 누적하므로
 * 클라이언트에서는 빈 응답이 됐다.
 */
export function formatAnthropicSse(msg: any): string {
  if (!msg || msg.type !== 'message' || !Array.isArray(msg.content)) {
    // 예상 밖 형식: 원문을 흘리지 않고 스트림 오류 이벤트로 알린다
    return event('error', { type: 'error', error: { type: 'api_error', message: 'unexpected upstream response' } });
  }
  const usage = msg.usage ?? {};
  const out: string[] = [];
  out.push(
    event('message_start', {
      type: 'message_start',
      message: {
        ...msg,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 0 },
      },
    }),
  );

  msg.content.forEach((block: any, index: number) => {
    switch (block?.type) {
      case 'text': {
        const { text, ...rest } = block;
        out.push(event('content_block_start', { type: 'content_block_start', index, content_block: { ...rest, text: '' } }));
        if (text) {
          out.push(event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } }));
        }
        break;
      }
      case 'tool_use':
      case 'server_tool_use': {
        const { input, ...rest } = block;
        out.push(event('content_block_start', { type: 'content_block_start', index, content_block: { ...rest, input: {} } }));
        out.push(
          event('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(input ?? {}) },
          }),
        );
        break;
      }
      case 'thinking': {
        const { thinking, signature, ...rest } = block;
        out.push(
          event('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { ...rest, thinking: '', signature: '' },
          }),
        );
        if (thinking) {
          out.push(event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } }));
        }
        if (signature) {
          out.push(event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } }));
        }
        break;
      }
      default:
        // redacted_thinking, web_search_tool_result 등: 스트림에서도 블록 전체가 start에 실린다
        out.push(event('content_block_start', { type: 'content_block_start', index, content_block: block }));
    }
    out.push(event('content_block_stop', { type: 'content_block_stop', index }));
  });

  out.push(
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: msg.stop_reason ?? null, stop_sequence: msg.stop_sequence ?? null },
      usage: { output_tokens: usage.output_tokens ?? 0 },
    }),
  );
  out.push(event('message_stop', { type: 'message_stop' }));
  return out.join('');
}

export interface StreamUsage {
  tokens_in?: number;
  tokens_out?: number;
}

/** Anthropic usage의 입력 토큰. 캐시 토큰도 합산한다 (예산 추정은 크게 잡는 쪽이 안전) */
export function anthropicTokensIn(usage: any): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].filter(
    (n): n is number => typeof n === 'number',
  );
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

/**
 * OpenAI 형식 usage의 출력 토큰.
 * Gemini의 OpenAI 호환 응답은 completion_tokens에 사고(thinking) 토큰이 빠지고 total_tokens에만 들어가는
 * 경우가 있는데, 사고 토큰도 출력 단가로 과금된다. 그래서 total - prompt와 비교해 큰 쪽을 쓴다.
 */
export function openaiTokensOut(upstream: Upstream, usage: any): number | undefined {
  const out = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined;
  if (upstream !== 'gemini' || typeof usage?.total_tokens !== 'number' || typeof usage?.prompt_tokens !== 'number') {
    return out;
  }
  return Math.max(out ?? 0, usage.total_tokens - usage.prompt_tokens);
}

/** SSE 한 줄의 data JSON에서 usage를 읽어 acc에 반영 */
function readUsage(upstream: Upstream, data: any, acc: StreamUsage) {
  if (!data || typeof data !== 'object') return;
  if (upstream !== 'anthropic') {
    if (data.usage && typeof data.usage === 'object') {
      if (typeof data.usage.prompt_tokens === 'number') acc.tokens_in = data.usage.prompt_tokens;
      const tout = openaiTokensOut(upstream, data.usage);
      if (tout !== undefined) acc.tokens_out = tout;
    }
    return;
  }
  if (data.type === 'message_start') {
    const tin = anthropicTokensIn(data.message?.usage);
    if (tin !== undefined) acc.tokens_in = tin;
  } else if (data.type === 'message_delta' && typeof data.usage?.output_tokens === 'number') {
    acc.tokens_out = data.usage.output_tokens;
  }
}

/**
 * 스트림 바이트는 그대로 통과시키고, 끝나면 onDone(usage)를 부른다.
 * 반환값: [클라이언트에 줄 스트림, onDone이 끝나면 resolve되는 Promise(waitUntil용)]
 */
export function observeSseUsage(
  body: ReadableStream<Uint8Array>,
  upstream: Upstream,
  onDone: (usage: StreamUsage) => Promise<void>,
): [ReadableStream<Uint8Array>, Promise<void>] {
  const decoder = new TextDecoder();
  const acc: StreamUsage = {};
  let buf = '';
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));

  const scanLines = (final: boolean) => {
    const lines = buf.split(/\r?\n/);
    buf = final ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        readUsage(upstream, JSON.parse(payload), acc);
      } catch {
        /* 관찰만 하므로 파싱 실패는 무시 */
      }
    }
  };

  const finish = async (usage: StreamUsage) => {
    try {
      await onDone(usage);
    } catch (err) {
      console.error('stream usage accounting failed', err);
    } finally {
      resolveDone();
    }
  };

  // TransformStream의 flush는 정상 종료 때만 불린다. 클라이언트가 끊거나 업스트림이 도중에 실패해도
  // 기록이 남도록 직접 읽어서 넘긴다. 그때는 usage를 모르는 것으로 본다 (예산은 예약액 전체로 정산).
  const reader = body.getReader();
  let finished = false;
  const finishOnce = async (usage: StreamUsage) => {
    if (finished) return;
    finished = true;
    await finish(usage);
  };
  const observed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch (err) {
        await finishOnce({});
        throw err;
      }
      if (chunk.done) {
        buf += decoder.decode();
        scanLines(true);
        await finishOnce(acc);
        controller.close();
        return;
      }
      controller.enqueue(chunk.value!);
      buf += decoder.decode(chunk.value, { stream: true });
      scanLines(false);
    },
    async cancel(reason) {
      await Promise.allSettled([reader.cancel(reason), finishOnce({})]);
    },
  });
  return [observed, done];
}

/** 응답을 보낸 뒤에도 기록이 끝나도록 Workers에 알린다 (테스트 환경엔 executionCtx가 없을 수 있음) */
export function waitUntil(c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }, p: Promise<unknown>) {
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    /* executionCtx 없음: 스트림이 끝날 때 기록된다 */
  }
}
