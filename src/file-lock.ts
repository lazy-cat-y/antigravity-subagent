import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_READ_RETRY_DELAYS_MS = [20, 50, 120];
export const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 60, 140, 250];
const PID_LIVENESS_GRACE_MS = 250;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

export function isTransientFsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

export interface ExclusiveFileLockOptions {
  staleMs: number;
  timeoutMs: number;
  isPidAlive?: (pid: number) => boolean;
}

/**
 * Acquires an exclusive cross-process lock file (`wx` + `0o600`), checks holder PID liveness
 * and age on `EEXIST`, uses atomic rename-then-rm to reclaim stale locks without TOCTOU races,
 * and fails CLOSED on timeout (never executes `task()` unlocked).
 */
export async function withExclusiveFileLock<T>(
  lockPath: string,
  options: ExclusiveFileLockOptions,
  task: () => Promise<T>,
): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(10, options.timeoutMs);
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  let lockHandle: fs.FileHandle | null = null;

  while (Date.now() < deadline) {
    try {
      lockHandle = await fs.open(lockPath, 'wx', 0o600);
      await lockHandle.writeFile(`${process.pid}\n`, 'utf8').catch(() => {});
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' && !isTransientFsLockError(err)) {
        throw err;
      }

      if (code === 'EEXIST') {
        try {
          const stat = await fs.stat(lockPath);
          const ageMs = Date.now() - stat.mtimeMs;
          let shouldReclaim = ageMs > options.staleMs;

          if (!shouldReclaim && ageMs >= PID_LIVENESS_GRACE_MS) {
            try {
              const rawPid = (await fs.readFile(lockPath, 'utf8')).trim();
              const holderPid = Number.parseInt(rawPid, 10);
              if (
                Number.isInteger(holderPid) &&
                holderPid > 0 &&
                holderPid !== process.pid &&
                !checkAlive(holderPid)
              ) {
                shouldReclaim = true;
              }
            } catch {
              // Lock disappeared or still being populated; fall through to retry.
            }
          }

          if (shouldReclaim) {
            // Atomic rename-then-unlink prevents deleting a fresh lock acquired by a concurrent contender.
            const stolenPath = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
            try {
              await fs.rename(lockPath, stolenPath);
              await fs.rm(stolenPath, { force: true }).catch(() => {});
              continue;
            } catch {
              // Another contender already reclaimed or released the lock.
            }
          }
        } catch {
          // Lock vanished between open and stat; retry immediately.
          continue;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      const jitter = Math.min(remaining, 12 + Math.floor(Math.random() * 20));
      await new Promise((resolve) => setTimeout(resolve, jitter));
    }
  }

  if (!lockHandle) {
    throw new Error(`Timed out waiting for exclusive file lock (${options.timeoutMs}ms): ${lockPath}`);
  }

  try {
    return await task();
  } finally {
    await lockHandle.close().catch(() => {});
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

/**
 * Reads a UTF-8 file with brief backoff on transient Windows EBUSY/EPERM/EACCES errors.
 * Returns `{ exists: false, raw: null }` ONLY for `ENOENT`; throws on persistent I/O errors
 * so transactional write locks never treat unreadable files as empty and wipe disk state.
 */
export async function readTextFileWithRetry(
  filePath: string,
  retryDelaysMs: number[] = DEFAULT_READ_RETRY_DELAYS_MS,
  readFn: (p: string) => Promise<string> = (p) => fs.readFile(p, 'utf8'),
): Promise<{ exists: boolean; raw: string | null }> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const raw = await readFn(filePath);
      return { exists: true, raw };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return { exists: false, raw: null };
      }
      lastError = err;
      if (!isTransientFsLockError(err) || attempt >= retryDelaysMs.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
    }
  }
  throw lastError;
}
