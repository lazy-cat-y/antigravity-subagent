import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './redact.js';
import type { TurnRecord, WorkerStatus } from './types.js';

export interface ReportData {
  worker_id: string;
  name: string;
  chat_id: string | null;
  chat_name: string | null;
  backend: string;
  model: string | null;
  effort: string | null;
  permission_mode: string;
  cwd: string;
  status: WorkerStatus;
  exit_code: number | null;
  signal: string | null;
  conversation_id: string | null;
  turn_count: number;
  elapsed_ms: number;
  error: string | null;
  turns: TurnRecord[];
  final_response: string;
}

function safeReportId(workerId: string): string {
  return workerId.replace(/[^A-Za-z0-9_-]/g, '');
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export function renderMarkdownReport(data: ReportData): string {
  const lines: string[] = [
    `# Subagent Report: ${data.name} (\`${data.worker_id}\`)`,
    '',
    `- **Status**: \`${data.status}\` (exit code: \`${data.exit_code ?? 'running'}\`, signal: \`${data.signal ?? 'none'}\`)`,
    `- **Model**: \`${data.model ?? 'default'}\`${data.effort ? ` · **Effort**: \`${data.effort}\`` : ''} · **Permission**: \`${data.permission_mode}\``,
    `- **Working Directory**: \`${data.cwd}\``,
  ];

  if (data.chat_id || data.chat_name) {
    const chatLabel =
      data.chat_name && data.chat_id
        ? `${redactSecrets(data.chat_name)} (\`${data.chat_id}\`)`
        : data.chat_name
          ? redactSecrets(data.chat_name)
          : `\`${data.chat_id}\``;
    lines.push(`- **Chat**: ${chatLabel}`);
  }
  if (data.conversation_id) {
    lines.push(`- **Conversation ID**: \`${data.conversation_id}\``);
  }
  lines.push(`- **Turns**: \`${data.turn_count}\` · **Elapsed**: \`${formatElapsed(data.elapsed_ms)}\``);

  if (data.error) {
    lines.push('', `> **Error**: ${redactSecrets(data.error)}`);
  }

  lines.push('', '---');

  if (data.turns.length > 0) {
    for (const turn of data.turns) {
      lines.push(
        '',
        `## Turn ${turn.turn} (\`${turn.status}\` · ${formatElapsed(turn.elapsed_ms)})`,
        '',
        '### Task Prompt',
        '',
        redactSecrets(turn.prompt).trim() || '_(empty prompt)_',
      );

      if (turn.error) {
        lines.push('', `> **Turn Error**: ${redactSecrets(turn.error)}`);
      }
      if (turn.denied_actions.length > 0) {
        const denied = turn.denied_actions
          .map((d) => d.display_name || d.action)
          .join(', ');
        lines.push('', `> **Denied Actions (headless policy)**: ${denied}`);
      }

      lines.push('', '### Response', '');
      lines.push(redactSecrets(turn.response).trimEnd() || '_(no response text)_');
      lines.push('', '---');
    }
  } else {
    lines.push(
      '',
      '## Final Response',
      '',
      redactSecrets(data.final_response).trimEnd() || '_(no response text)_',
    );
  }

  return `${lines.join('\n')}\n`;
}

export class ReportWriter {
  public readonly reportsDir: string;
  // Per-worker FIFO promise chains prevent writeReport / deleteReport races (no ENOENT or resurrection).
  private readonly workerQueues = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    this.reportsDir = path.join(path.resolve(dataDir), 'reports');
  }

  public getReportPath(workerId: string): string {
    return path.join(this.reportsDir, `${safeReportId(workerId)}.md`);
  }

  private enqueue<T>(workerId: string, task: () => Promise<T>): Promise<T> {
    const key = safeReportId(workerId);
    const prev = this.workerQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.workerQueues.set(key, tail);
    void tail.finally(() => {
      if (this.workerQueues.get(key) === tail) {
        this.workerQueues.delete(key);
      }
    });
    return next;
  }

  public async flushAll(): Promise<void> {
    while (this.workerQueues.size > 0) {
      const pending = Array.from(this.workerQueues.values());
      await Promise.allSettled(pending);
      if (pending.length === 0) break;
      // Avoid spinning if nothing changed; map entries self-delete in finally.
      if (Array.from(this.workerQueues.values()).every((p) => pending.includes(p))) {
        break;
      }
    }
  }

  public writeReport(data: ReportData): Promise<string> {
    return this.enqueue(data.worker_id, async () => {
      await fs.mkdir(this.reportsDir, { recursive: true, mode: 0o700 });
      const targetPath = this.getReportPath(data.worker_id);
      const tmpPath = path.join(
        this.reportsDir,
        `.${safeReportId(data.worker_id)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`,
      );
      const markdown = renderMarkdownReport(data);

      await fs.writeFile(tmpPath, markdown, { encoding: 'utf8', mode: 0o600 });
      try {
        await fs.rename(tmpPath, targetPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          await fs.writeFile(targetPath, markdown, { encoding: 'utf8', mode: 0o600 });
          await fs.rm(tmpPath, { force: true }).catch(() => {});
        } else {
          await fs.rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
      }
      return targetPath;
    });
  }

  public deleteReport(workerId: string): Promise<void> {
    return this.enqueue(workerId, async () => {
      const targetPath = this.getReportPath(workerId);
      await fs.rm(targetPath, { force: true }).catch(() => {});
    });
  }

  public async pruneReportsNotIn(
    activeWorkerIds: Set<string>,
    minAgeMs = 0,
  ): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.reportsDir);
    } catch {
      return 0;
    }

    const allowedFileNames = new Set(
      Array.from(activeWorkerIds).map((id) => `${safeReportId(id)}.md`),
    );
    const cutoff = minAgeMs > 0 ? Date.now() - minAgeMs : Number.POSITIVE_INFINITY;

    let removed = 0;
    for (const fileName of entries) {
      if (!fileName.endsWith('.md')) continue;
      if (!allowedFileNames.has(fileName)) {
        const fullPath = path.join(this.reportsDir, fileName);
        if (minAgeMs > 0) {
          try {
            const stat = await fs.stat(fullPath);
            if (stat.mtimeMs > cutoff) {
              continue;
            }
          } catch {
            continue;
          }
        }
        await fs.rm(fullPath, { force: true }).catch(() => {});
        removed += 1;
      }
    }
    return removed;
  }
}
