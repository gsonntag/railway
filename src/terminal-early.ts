// Output for a terminal ID no tab has claimed yet: a shell's first prompt can arrive before the
// open() reply that names its terminal. Kept briefly and in bounded amounts, and dropped for a
// terminal whose tab has closed, so late output for a closed tab never piles up.

type Pending = { chunks: string[]; chars: number; at: number };

export class EarlyOutput {
  private pending = new Map<string, Pending>();
  private closedIds = new Set<string>();
  private readonly maxTerminals: number;
  private readonly maxChars: number;
  private readonly maxChunks: number;
  private readonly maxClosed: number;
  private readonly ttlMs: number;

  constructor({ maxTerminals = 32, maxChars = 1024 * 1024, maxChunks = 64, maxClosed = 256, ttlMs = 30_000 } = {}) {
    this.maxTerminals = maxTerminals;
    this.maxChars = maxChars;
    this.maxChunks = maxChunks;
    this.maxClosed = maxClosed;
    this.ttlMs = ttlMs;
  }

  get size() {
    return this.pending.size;
  }

  get closedCount() {
    return this.closedIds.size;
  }

  /** Keeps output for later; false when it was dropped (a closed terminal, or over a limit). */
  add(terminalId: string, data: string, now = Date.now()) {
    if (this.closedIds.has(terminalId)) return false;
    this.expire(now);
    let entry = this.pending.get(terminalId);
    if (!entry) {
      while (this.pending.size >= this.maxTerminals) this.pending.delete(this.pending.keys().next().value as string);
      entry = { chunks: [], chars: 0, at: now };
      this.pending.set(terminalId, entry);
    }
    if (entry.chunks.length >= this.maxChunks || entry.chars + data.length > this.maxChars) return false;
    entry.chunks.push(data);
    entry.chars += data.length;
    return true;
  }

  /** The output kept for a terminal its tab now claims, oldest first; forgotten here. */
  take(terminalId: string, now = Date.now()) {
    this.expire(now);
    const entry = this.pending.get(terminalId);
    this.pending.delete(terminalId);
    return entry?.chunks ?? [];
  }

  /** The terminal's tab closed: drop what is kept and whatever comes later. */
  closed(terminalId: string) {
    this.pending.delete(terminalId);
    this.closedIds.delete(terminalId);
    this.closedIds.add(terminalId);
    while (this.closedIds.size > this.maxClosed) this.closedIds.delete(this.closedIds.values().next().value as string);
  }

  private expire(now: number) {
    for (const [id, entry] of this.pending) if (now - entry.at > this.ttlMs) this.pending.delete(id);
  }
}
