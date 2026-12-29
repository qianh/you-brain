import type { MuseAccount } from "./api.js";
import { MuseVmSuspendedError } from "./errors.js";

const MIN_INTERVAL = 30_000;
const REFUSAL_HOLD = 10 * 60_000;
const MAX_RATE_HOLD = 60 * 60_000;

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/u.test(value)) return Number(value) * 1_000;
  const at = Date.parse(value);
  const server = Date.parse(headers.get("date") ?? "");
  if (Number.isFinite(at)) return at - (Number.isFinite(server) ? server : Date.now());
  return undefined;
}

type Hold = { until: number; refused: boolean; delay: number };

// One policy per pairing. Only wake requests are held back. Discovery and
// reconnection must still work if the VM resumes during a hold.
export class MuseWakePolicy {
  #nextAttempt = 0;
  readonly #holds = new Map<string, Hold>();

  constructor(private readonly now: () => number = Date.now) {}

  async request(account: Pick<MuseAccount, "wakeVM">, id: string, state: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = this.now();
    const previous = this.#holds.get(id);
    if (previous && previous.until > now) throw this.#waiting(id, state, previous);
    if (now < this.#nextAttempt) {
      throw new MuseVmSuspendedError("正在等待 Muse 云端恢复，将自动重连", state, { vmId: id });
    }
    this.#nextAttempt = now + MIN_INTERVAL;
    let response: Awaited<ReturnType<MuseAccount["wakeVM"]>>;
    try {
      response = await account.wakeVM(id, signal);
    } catch {
      signal?.throwIfAborted();
      throw new MuseVmSuspendedError("暂时无法唤醒 Muse，将自动重试", state, { vmId: id });
    }
    signal?.throwIfAborted();
    const { ok, status, headers } = response;
    if (ok) {
      this.#holds.delete(id);
      return;
    }
    // A request rejected by the wake endpoint must never stop discovery.
    const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
    const after = retryAfter(headers);
    if (refused || status === 429 || (status === 503 && after !== undefined)) {
      const lastDelay = previous && !previous.refused ? previous.delay : MIN_INTERVAL;
      const delay = refused ? REFUSAL_HOLD : Math.min(MAX_RATE_HOLD, Math.max(MIN_INTERVAL, after ?? lastDelay * 2));
      const hold = { until: this.now() + delay, refused, delay };
      this.#holds.set(id, hold);
      throw this.#waiting(id, state, hold);
    }
    throw new MuseVmSuspendedError("Muse 唤醒服务暂不可用，将自动重试", state, { vmId: id });
  }

  #waiting(vmId: string, state: string, hold: Hold): MuseVmSuspendedError {
    return new MuseVmSuspendedError(
      hold.refused
        ? "Muse 云端未接受设备唤醒请求，恢复后将自动连接"
        : "Muse 云端限制了唤醒频率，将自动重试",
      state,
      { vmId, wakeRefused: hold.refused, retryAfterMs: hold.until - this.now() },
    );
  }
}
