// Adapted from Meta's muse-gadget-sdk and wong2/muse-client (Apache-2.0).
import { MuseError, MuseHttpError, MuseNetworkError, MuseProtocolError } from "./errors.js";
import { museProxy } from "./proxy.js";

export interface DeviceCredentials {
  accessToken: string;
  refreshToken: string;
  /** The node_id used during pairing, e.g. homelink-123abc. */
  deviceId: string;
  sdkToken?: string | undefined;
  /** First 12 characters of the SDK token used when this device paired. */
  sdkTokenHint?: string | undefined;
  apiUrl?: string | undefined;
  noiseHost?: string | undefined;
  savedAt?: number | undefined;
}

export interface MuseVM {
  id: string;
  name: string;
  url: string;
  authToken: string;
  isDefault: boolean;
  state?: string | undefined;
}

export interface AccountOptions {
  credentials: DeviceCredentials;
  /** Must durably save rotated tokens before resolving. */
  onCredentials?: ((credentials: DeviceCredentials) => Promise<void> | void) | undefined;
  /** Non-fatal configuration warnings; never contains a full token. */
  onWarning?: ((message: string) => void) | undefined;
  fetch?: typeof globalThis.fetch | undefined;
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MuseProtocolError("预期 JSON 对象");
  }
  return value as Record<string, unknown>;
}

export function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) {
    throw new MuseProtocolError(`缺少字段：${label}`);
  }
  return value;
}

export class MuseAccount {
  #current: DeviceCredentials;
  #refreshing: Promise<DeviceCredentials> | undefined;

  constructor(private readonly options: AccountOptions) {
    this.#current = { ...options.credentials };
    requiredString(this.#current.accessToken, "access token");
    requiredString(this.#current.deviceId, "device ID");
    if (
      this.#current.sdkTokenHint &&
      this.#current.sdkToken &&
      this.#current.sdkTokenHint !== this.#current.sdkToken.trim().slice(0, 12)
    ) {
      options.onWarning?.(
        "当前 SDK Token 与设备配对时使用的不一致；如需更换 SDK Token，请先解除配对后重新配对。",
      );
    }
  }

  get credentials(): DeviceCredentials {
    return { ...this.#current };
  }

  async #request(path: string, token: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    const root = new URL(this.#current.apiUrl || "https://api.muse.ai");
    if (root.protocol !== "https:" || root.username || root.password) {
      throw new MuseError("Muse API 必须使用 HTTPS");
    }
    const url = new URL(path, root);
    const proxy = this.options.fetch ? undefined : await museProxy(url);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(15_000);
    return (this.options.fetch ?? globalThis.fetch)(url, {
      ...(proxy ? { proxy } : {}),
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-API-Version": "1.0.0",
        "User-Agent": "muse-client/0.5.0",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    }).catch((error: unknown) => {
      if (signal?.aborted) throw signal.reason ?? new MuseError("连接已取消");
      throw new MuseNetworkError("无法连接 Muse 账号服务，请检查网络或代理");
    });
  }

  async #call(path: string, token: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#request(path, token, body, signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new MuseHttpError(response.status, path);
    }
    return response.json();
  }

  /** One device-authenticated wake attempt. A refusal must not trigger credential rotation. */
  async wakeVM(vmId: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; headers: Headers }> {
    const timeout = AbortSignal.timeout(10_000);
    const response = await this.#request(
      "/vm/wake",
      this.#current.accessToken,
      { vm_id: requiredString(vmId, "VM ID") },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    void response.body?.cancel().catch(() => {});
    return { ok: response.ok, status: response.status, headers: response.headers };
  }

  refresh(signal?: AbortSignal): Promise<DeviceCredentials> {
    signal?.throwIfAborted();
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = this.#rotate(signal).finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #rotate(signal?: AbortSignal): Promise<DeviceCredentials> {
    signal?.throwIfAborted();
    const raw = requiredString(this.#current.refreshToken, "refresh token").split(":").at(-1)!;
    const result = object(
      await this.#call(
        "/device_token/refresh",
        `hatch_refresh:${raw}`,
        {
          device_id: this.#current.deviceId,
          ...(this.#current.sdkToken ? { sdk_token: this.#current.sdkToken } : {}),
        },
        signal,
      ),
    );
    const data = object(result.payload ?? result);
    const next: DeviceCredentials = {
      ...this.#current,
      accessToken: requiredString(data.access_token, "refreshed access token"),
      refreshToken: requiredString(data.refresh_token, "refreshed refresh token"),
      savedAt: Math.floor(Date.now() / 1_000),
    };
    this.#current = next;
    await this.options.onCredentials?.({ ...next });
    return { ...next };
  }

  async listVMs(signal?: AbortSignal): Promise<MuseVM[]> {
    signal?.throwIfAborted();
    if (
      this.#current.savedAt &&
      Date.now() / 1_000 - this.#current.savedAt >= 10_800 &&
      this.#current.refreshToken
    ) {
      await this.refresh(signal);
    }
    let result: unknown;
    try {
      result = await this.#call("/fetch_vms", this.#current.accessToken, undefined, signal);
    } catch (error) {
      if (!(error instanceof MuseHttpError) || error.status !== 401 || !this.#current.refreshToken) {
        throw error;
      }
      await this.refresh(signal);
      result = await this.#call("/fetch_vms", this.#current.accessToken, undefined, signal);
    }
    const data = object(result);
    if (!Array.isArray(data.vm_list)) throw new MuseProtocolError("Muse 响应缺少 vm_list");
    return data.vm_list.map((entry: unknown) => {
      const vm = object(entry);
      return {
        id: requiredString(vm.vm_id, "VM ID"),
        name: typeof vm.vm_name === "string" ? vm.vm_name : "",
        url: requiredString(vm.vm_ws_url ?? vm.vm_url, "VM URL"),
        authToken: requiredString(vm.vm_auth_token, "VM token"),
        isDefault: vm.default === true,
        ...(typeof vm.vm_state === "string" && vm.vm_state ? { state: vm.vm_state } : {}),
      };
    });
  }
}
