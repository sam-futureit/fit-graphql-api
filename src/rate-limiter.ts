/**
 * Simple FIFO rate limiter for outbound API calls.
 * Enforces a minimum interval between consecutive requests.
 */

interface QueuedRequest {
  execute: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  enqueuedAt: number;
}

export class RateLimiter {
  private queue: QueuedRequest[] = [];
  private lastRequestAt = 0;
  private processing = false;
  private readonly minIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly timeoutMs: number;

  constructor(opts: {
    callsPerSecond?: number;
    maxQueueSize?: number;
    timeoutMs?: number;
  } = {}) {
    this.minIntervalMs = 1000 / (opts.callsPerSecond ?? 1);
    this.maxQueueSize = opts.maxQueueSize ?? 50;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.queue.length >= this.maxQueueSize) {
        reject(new Error('Rate limiter queue full'));
        return;
      }

      this.queue.push({
        execute: fn as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
        enqueuedAt: Date.now(),
      });

      if (!this.processing) this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.processing = true;

    while (this.queue.length > 0) {
      const wait = this.minIntervalMs - (Date.now() - this.lastRequestAt);
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }

      const req = this.queue.shift();
      if (!req) break;

      if (Date.now() - req.enqueuedAt > this.timeoutMs) {
        req.reject(new Error('Request timed out in rate limiter queue'));
        continue;
      }

      try {
        this.lastRequestAt = Date.now();
        req.resolve(await req.execute());
      } catch (err) {
        req.reject(err);
      }
    }

    this.processing = false;
  }
}

// CIPP: conservative — 1 call per 5 seconds (0.2/s)
export const cippLimiter = new RateLimiter({
  callsPerSecond: 0.2,
  maxQueueSize: 100,
  timeoutMs: 30_000,
});

// ConnectWise Manage: 1 call per second
export const connectWiseLimiter = new RateLimiter({
  callsPerSecond: 1,
  maxQueueSize: 50,
  timeoutMs: 30_000,
});
