export class RemoteAudio {
  #context: AudioContext | null = null;
  #next = 0;

  async start(): Promise<void> {
    this.#context ??= new AudioContext({ latencyHint: "interactive" });
    await this.#context.resume();
  }

  receive(data: ArrayBuffer): void {
    const context = this.#context;
    if (!context || context.state !== "running" || !data.byteLength || data.byteLength > 9600 || data.byteLength % 2) return;
    const now = context.currentTime;
    if (this.#next > now + 0.2) return;
    const samples = new Int16Array(data);
    const buffer = context.createBuffer(1, samples.length, 24000);
    const channel = buffer.getChannelData(0);
    samples.forEach((sample, index) => { channel[index] = sample / 32768; });
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    if (this.#next < now) this.#next = now + 0.04;
    source.start(this.#next);
    this.#next += buffer.duration;
  }

  close(): void {
    void this.#context?.close().catch(() => {});
    this.#context = null;
    this.#next = 0;
  }
}
