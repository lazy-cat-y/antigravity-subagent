import { redactSecrets } from './redact.js';
import type { LogEntry, LogStream } from './types.js';

export const DEFAULT_LOG_CAPACITY = 500;
export const MAX_SINGLE_LOG_LINE_CHARS = 2000;

export class BoundedLogBuffer {
  public readonly capacity: number;
  private readonly entries: LogEntry[] = [];
  private nextSeq = 1;
  private dropped = 0;

  constructor(capacity = DEFAULT_LOG_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`BoundedLogBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.capacity = capacity;
  }

  public push(stream: LogStream, text: string, ts = new Date().toISOString()): LogEntry {
    const redacted = redactSecrets(text);
    const normalized =
      redacted.length > MAX_SINGLE_LOG_LINE_CHARS
        ? `${redacted.slice(0, MAX_SINGLE_LOG_LINE_CHARS - 1)}…`
        : redacted;

    const entry: LogEntry = {
      seq: this.nextSeq++,
      ts,
      stream,
      text: normalized,
    };

    if (this.entries.length >= this.capacity) {
      this.entries.shift();
      this.dropped += 1;
    }
    this.entries.push(entry);
    return entry;
  }

  /**
   * Restores persisted log entries while preserving valid monotonic sequence numbers
   * so cross-window reconciliation and incremental UI cursors stay aligned.
   */
  public seedHistorical(entries: LogEntry[]): void {
    const trimmed = entries.slice(-this.capacity);
    for (const raw of trimmed) {
      if (!raw || typeof raw.text !== 'string') {
        continue;
      }
      const redacted = redactSecrets(raw.text);
      const normalized =
        redacted.length > MAX_SINGLE_LOG_LINE_CHARS
          ? `${redacted.slice(0, MAX_SINGLE_LOG_LINE_CHARS - 1)}…`
          : redacted;
      const validSeq =
        typeof raw.seq === 'number' && Number.isInteger(raw.seq) && raw.seq >= this.nextSeq;
      const seq = validSeq ? raw.seq : this.nextSeq;
      this.nextSeq = seq + 1;

      if (this.entries.length >= this.capacity) {
        this.entries.shift();
        this.dropped += 1;
      }
      this.entries.push({
        seq,
        ts: typeof raw.ts === 'string' && raw.ts ? raw.ts : new Date().toISOString(),
        stream: raw.stream ?? 'system',
        text: normalized,
      });
    }
  }

  public get size(): number {
    return this.entries.length;
  }

  public get totalCount(): number {
    return this.nextSeq - 1;
  }

  public get latestSeq(): number {
    return this.nextSeq - 1;
  }

  public get droppedCount(): number {
    return this.dropped;
  }

  public getAll(): LogEntry[] {
    return this.entries.slice();
  }

  public getAfterSeqWithGap(afterSeq: number): { entries: LogEntry[]; gap: number } {
    if (this.entries.length === 0) {
      return { entries: [], gap: 0 };
    }
    if (afterSeq <= 0) {
      return { entries: this.entries.slice(), gap: 0 };
    }
    const firstSeq = this.entries[0]!.seq;
    const lastSeq = this.entries[this.entries.length - 1]!.seq;
    const gap = afterSeq < firstSeq - 1 ? firstSeq - 1 - afterSeq : 0;
    const isContiguous = lastSeq - firstSeq === this.entries.length - 1;
    if (isContiguous) {
      const startIdx = Math.max(0, afterSeq - firstSeq + 1);
      return {
        entries: startIdx >= this.entries.length ? [] : this.entries.slice(startIdx),
        gap,
      };
    }
    return {
      entries: this.entries.filter((e) => e.seq > afterSeq),
      gap,
    };
  }

  public getAfterSeq(afterSeq: number): LogEntry[] {
    return this.getAfterSeqWithGap(afterSeq).entries;
  }

  public getTail(count: number): LogEntry[] {
    if (count <= 0) {
      return [];
    }
    return this.entries.slice(-count);
  }

  public clear(): void {
    this.entries.length = 0;
  }
}
