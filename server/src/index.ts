import "./infra/http/install-fetch-guard";
import { parseBatchCommand, runBatchCommand } from "./batch";
import { RuntimeConfig } from "./config";
import { createContext } from "./context";
import { closeDatabase, initDatabase } from "./infra/db";
import { createLogger } from "./infra/logger";
import { startTracing, stopTracing } from "./infra/tracing/start";
import { createApp } from "./presentation";

// 何よりも先に始める。後から呼ぶと、それまでのスパンが送られない。
startTracing();

const logger = createLogger();
const batchCommand = parseBatchCommand(process.argv);
const config = RuntimeConfig.fromEnvironment();
const db = initDatabase(logger, config.database, {
  applicationName: batchCommand ? `fighter-${batchCommand}` : "fighter-runtime",
});
const ctx = createContext(db, logger, { config });

async function shutdown() {
  // 溜まっているぶんを送り切る。これが無いと落ちる直前の — いちばん見たい —
  // スパンが失われる。
  await Promise.all([closeDatabase(db), stopTracing()]);
  process.exit(0);
}

if (batchCommand) {
  try {
    if (!(await runBatchCommand(batchCommand, ctx))) process.exitCode = 1;
  } finally {
    await Promise.all([closeDatabase(db), stopTracing()]);
  }
} else {
  const { port } = config;
  const app = createApp(ctx);

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  Bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch: app.fetch,
    idleTimeout: 120,
  });
  logger.info(`Server running on http://localhost:${port}`);
}
