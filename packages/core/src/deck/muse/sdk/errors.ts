// Adapted from Meta's muse-gadget-sdk and wong2/muse-client (Apache-2.0).

export class MuseError extends Error {
  override name = "MuseError";
}

export class MuseNetworkError extends MuseError {
  override name = "MuseNetworkError";
}

export interface MuseVmSuspendedOptions {
  vmId?: string | undefined;
  wakeRefused?: boolean | undefined;
  retryAfterMs?: number | undefined;
}

export class MuseVmSuspendedError extends MuseNetworkError {
  override name = "MuseVmSuspendedError";
  readonly vmId: string | undefined;
  readonly wakeRefused: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    public readonly vmState: string,
    options: MuseVmSuspendedOptions = {},
  ) {
    super(message);
    this.vmId = options.vmId;
    this.wakeRefused = options.wakeRefused === true;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class MuseHttpError extends MuseError {
  override name = "MuseHttpError";

  constructor(
    public readonly status: number,
    public readonly endpoint: string,
  ) {
    super(`Muse ${endpoint} 返回 HTTP ${status}`);
  }
}

export class MuseProtocolError extends MuseError {
  override name = "MuseProtocolError";
}
