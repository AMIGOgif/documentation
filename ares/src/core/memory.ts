/**
 * Project memory.
 *
 * Stores the durable record of a project: decisions taken, results produced,
 * errors encountered, and review verdicts. Records are persisted as JSON so a
 * restarted system retains its history, and are searchable with a real
 * tokenizer + TF-IDF-ish scoring (no embedding service required).
 *
 * Retrieval powers the `context pack` handed to the reasoning provider, so
 * agents genuinely reuse past results instead of re-deriving them.
 */
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EventBus } from "./events.js";

export type MemoryKind = "decision" | "result" | "error" | "verdict" | "note";

export interface MemoryRecord {
  id: string;
  ts: string;
  kind: MemoryKind;
  /** Free-form title, e.g. "chose TAP parser for test reports". */
  title: string;
  /** Full body of the record. */
  body: string;
  taskId?: string;
  stepId?: string;
  agentId?: string;
  /** Arbitrary structured payload (kept verbatim). */
  data?: Record<string, unknown>;
  tags?: string[];
}

export interface MemorySearchHit {
  record: MemoryRecord;
  score: number;
}

export interface MemoryOptions {
  bus?: EventBus;
  /** File backing the memory. Omit for in-memory-only (tests). */
  file?: string;
}

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "is", "it", "for", "on", "with",
  "as", "by", "at", "be", "this", "that", "was", "are", "from", "not", "but",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

export class ProjectMemory {
  private readonly bus?: EventBus;
  private readonly file?: string;
  private records: MemoryRecord[] = [];
  private seq = 1;

  constructor(options: MemoryOptions = {}) {
    this.bus = options.bus;
    this.file = options.file;
    this.load();
  }

  /** Append a record; persists immediately when a file is configured. */
  add(record: Omit<MemoryRecord, "id" | "ts">): MemoryRecord {
    const full: MemoryRecord = {
      id: `mem-${this.seq++}`,
      ts: new Date().toISOString(),
      ...record,
    };
    this.records.push(full);
    this.persist();
    this.bus?.emit("memory.written", `memory[${full.kind}]: ${full.title}`, {
      level: "debug",
      taskId: full.taskId,
      stepId: full.stepId,
      agentId: full.agentId,
      data: { id: full.id, kind: full.kind },
    });
    return full;
  }

  get(id: string): MemoryRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  /** Chronological listing, optionally filtered. */
  list(filter: { kind?: MemoryKind; taskId?: string; limit?: number } = {}): MemoryRecord[] {
    let out = this.records;
    if (filter.kind) out = out.filter((r) => r.kind === filter.kind);
    if (filter.taskId) out = out.filter((r) => r.taskId === filter.taskId);
    if (filter.limit) out = out.slice(-filter.limit);
    return [...out];
  }

  /**
   * Keyword search with TF-IDF scoring over title + body + tags.
   * Returns ranked hits; empty query returns the most recent records.
   */
  search(query: string, limit = 10): MemorySearchHit[] {
    const terms = tokenize(query);
    if (terms.length === 0) {
      return this.records
        .slice(-limit)
        .reverse()
        .map((record) => ({ record, score: 0 }));
    }

    // Document frequency over the corpus.
    const df = new Map<string, number>();
    const docs = this.records.map((r) => {
      const tokens = tokenize(`${r.title} ${r.body} ${(r.tags ?? []).join(" ")}`);
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
      return { record: r, tf, size: Math.max(tokens.length, 1) };
    });

    const n = this.records.length;
    const hits: MemorySearchHit[] = [];
    for (const { record, tf, size } of docs) {
      let score = 0;
      for (const term of terms) {
        const termTf = tf.get(term) ?? 0;
        if (termTf === 0) continue;
        const idf = Math.log(1 + n / (1 + (df.get(term) ?? 0)));
        score += (termTf / size) * idf;
      }
      if (score > 0) hits.push({ record, score });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /**
   * Build a compact context pack for the reasoning provider:
   * most relevant records for `query`, truncated to `maxChars`.
   */
  contextPack(query: string, maxChars = 4000): string {
    const hits = this.search(query, 8);
    if (hits.length === 0) return "";
    const parts: string[] = [];
    let used = 0;
    for (const { record } of hits) {
      const prefix = `- [${record.kind}] ${record.title}: `;
      const remaining = maxChars - used - prefix.length;
      if (remaining < 40) break;
      const body = record.body.slice(0, Math.min(400, remaining));
      parts.push(prefix + body);
      used += prefix.length + body.length;
      if (used >= maxChars) break;
    }
    return parts.join("\n");
  }

  /** Convenience wrappers used by agents. */
  recordDecision(title: string, body: string, meta: Partial<MemoryRecord> = {}): MemoryRecord {
    return this.add({ kind: "decision", title, body, ...meta });
  }
  recordResult(title: string, body: string, meta: Partial<MemoryRecord> = {}): MemoryRecord {
    return this.add({ kind: "result", title, body, ...meta });
  }
  recordError(title: string, body: string, meta: Partial<MemoryRecord> = {}): MemoryRecord {
    return this.add({ kind: "error", title, body, ...meta });
  }
  recordVerdict(title: string, body: string, meta: Partial<MemoryRecord> = {}): MemoryRecord {
    return this.add({ kind: "verdict", title, body, ...meta });
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as MemoryRecord[];
      this.records = raw;
      this.seq = raw.length + 1;
    } catch {
      // Corrupt file: keep it aside instead of silently discarding data.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        renameSync(this.file, backup);
      } catch { /* ignore */ }
      this.records = [];
    }
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.records, null, 2), "utf8");
    renameSync(tmp, this.file); // atomic replace
  }

  get size(): number {
    return this.records.length;
  }
}
