import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AgyBackendAdapter } from './backend/agy-adapter.js';
import { ChatRegistry } from './chat-registry.js';
import { resolveDataDir } from './config.js';
import { createSubagentHubServer } from './mcp-server.js';
import { ReportWriter } from './report-writer.js';
import { FileWorkerStore } from './store.js';
import { WorkerManager } from './worker-manager.js';

async function main(): Promise<void> {
  const dataDir = resolveDataDir(process.argv.slice(2), process.env);
  const reportWriter = dataDir ? new ReportWriter(dataDir) : undefined;
  const chatRegistry = dataDir ? new ChatRegistry(dataDir) : undefined;
  const store = dataDir
    ? new FileWorkerStore(dataDir, 'workers.json', {
        onEvictedWorkers: async (evictedIds) => {
          if (reportWriter) {
            // Delete ONLY explicitly evicted/deleted IDs through per-worker FIFO queues so
            // sibling windows' freshly written reports are never pruned mid-coalesce (P1-5).
            await Promise.allSettled(evictedIds.map((id) => reportWriter.deleteReport(id)));
          }
        },
      })
    : undefined;

  const adapter = new AgyBackendAdapter({ runtimeDir: dataDir });
  await adapter.cleanupStaleSessionFiles().catch(() => {});

  const manager = new WorkerManager(adapter, { store, reportWriter, chatRegistry });
  await manager.syncChatRegistry().catch(() => {});

  if (store) {
    const loaded = await manager.loadPersistedWorkers();
    if (loaded > 0) {
      process.stderr.write(
        `[subagent-hub] Restored ${loaded} persisted worker record(s) from ${store.filePath}\n`,
      );
    }
    if (reportWriter) {
      // One-time startup sweep for orphaned reports older than 10 minutes.
      await reportWriter.pruneReportsNotIn(manager.getActiveWorkerIds(), 10 * 60_000).catch(() => {});
    }
  }

  const server = createSubagentHubServer({ manager });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const handleShutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const watchdog = setTimeout(() => {
      process.stderr.write('[subagent-hub] Shutdown timed out; forcing exit.\n');
      process.exit(1);
    }, 6000);
    watchdog.unref();

    process.stderr.write(`[subagent-hub] Shutting down (${reason}); cleaning up active subagents...\n`);
    try {
      await manager.shutdownAll();
    } catch (err) {
      process.stderr.write(
        `[subagent-hub] Cleanup warning: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    try {
      await server.close();
    } catch {
      // Ignore close errors during exit.
    }
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void handleShutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void handleShutdown('SIGTERM');
  });
  process.stdin.once('end', () => {
    void handleShutdown('stdin-end');
  });
  process.stdin.once('close', () => {
    void handleShutdown('stdin-close');
  });
  transport.onclose = () => {
    void handleShutdown('transport-close');
  };

  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[subagent-hub] Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
