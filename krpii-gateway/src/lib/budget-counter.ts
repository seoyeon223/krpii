/**
 * 가상키 하나의 하루 사용액을 관리하는 Durable Object.
 *
 * 이전 구현은 KV에 "읽기 → 더하기 → 쓰기"로 누적했다. KV는 원자적 증가가 없어서 동시에 끝난
 * 요청끼리 합산이 빠졌고, 요청 전에는 "이미 넘었는가"만 봐서 진행 중인 요청만큼 한도를 넘었다.
 *
 * 지금은 가상키마다 인스턴스 하나(idFromName(vkeyId))가 모든 요청을 순서대로 처리한다.
 *   reserve : 요청 전에 이 요청의 최대 비용을 예약한다. spent + reserved + amount > limit 이면 거절.
 *   settle  : 응답 후 예약을 풀고 실제 비용을 spent에 더한다.
 * 확인과 증가는 await 없이 한 번에 일어나므로(같은 이벤트 안), 동시 요청이 사이에 끼어들 수 없다.
 * 그래서 하루 동안 spent + reserved는 limit을 넘지 않는다 (실제 비용이 예약액 이하라는 전제).
 *
 * 상태는 하루(KST) 단위다. 날짜가 바뀌면 spent·reserved를 0으로 시작한다.
 */

export interface BudgetState {
  day: string;
  spent: number;
  reserved: number;
}

export type BudgetOp =
  | { op: 'reserve'; day: string; amount: number; limit: number }
  | { op: 'settle'; day: string; reserved: number; actual: number }
  | { op: 'get'; day: string };

export interface ReserveResult {
  ok: boolean;
  /** 예약이 기록된 날짜. 정산할 때 이 값을 넘긴다 */
  day: string;
  spent: number;
  reserved: number;
}

/** Durable Object 상태 저장소 중 이 클래스가 쓰는 부분 */
export interface BudgetStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

export interface BudgetObjectState {
  storage: BudgetStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

const STATE_KEY = 'state';

export class BudgetCounter {
  private state: BudgetState = { day: '', spent: 0, reserved: 0 };

  constructor(private readonly ctx: BudgetObjectState, _env?: unknown) {
    // 첫 요청보다 먼저 저장된 상태를 읽는다 (그동안 다른 요청은 들어오지 않는다)
    void ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get<BudgetState>(STATE_KEY);
      if (saved) this.state = saved;
    });
  }

  async fetch(request: Request): Promise<Response> {
    let op: BudgetOp;
    try {
      op = (await request.json()) as BudgetOp;
    } catch {
      return new Response('bad request', { status: 400 });
    }
    // ── 여기서부터 확인·변경은 await 없이 끝낸다 (원자적) ──
    const result = this.apply(op);
    if (result === null) return new Response('bad request', { status: 400 });
    if (op.op !== 'get') await this.ctx.storage.put(STATE_KEY, this.state);
    return Response.json(result);
  }

  /** 상태를 바꾸고 결과를 돌려준다. 동기 함수라 중간에 다른 요청이 끼어들지 않는다. */
  apply(op: BudgetOp): ReserveResult | BudgetState | null {
    if (typeof op?.day !== 'string' || !op.day) return null;
    // 날짜가 바뀌었다: 어제 사용액과 예약은 버리고 새로 시작한다.
    // 더 이전 날짜로 온 요청(Worker 사이 시계 차이)은 현재 날짜 상태에 그대로 반영한다.
    if (op.day > this.state.day) this.state = { day: op.day, spent: 0, reserved: 0 };
    switch (op.op) {
      case 'reserve': {
        if (!isAmount(op.amount) || !isAmount(op.limit)) return null;
        const ok = this.state.spent + this.state.reserved + op.amount <= op.limit;
        if (ok) this.state.reserved += op.amount;
        return { ok, day: this.state.day, spent: this.state.spent, reserved: this.state.reserved };
      }
      case 'settle': {
        if (!isAmount(op.reserved) || !isAmount(op.actual)) return null;
        // 어제 시작한 요청의 정산이면 예약은 이미 없어졌다. 실제 비용만 오늘에 더한다.
        if (this.state.day === op.day) this.state.reserved = Math.max(0, this.state.reserved - op.reserved);
        this.state.spent += op.actual;
        return { ok: true, day: this.state.day, spent: this.state.spent, reserved: this.state.reserved };
      }
      case 'get':
        return { ...this.state };
      default:
        return null;
    }
  }
}

function isAmount(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}
