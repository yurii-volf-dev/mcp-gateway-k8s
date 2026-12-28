import { loadConfig } from "./config.js";
import { createDistributedGateway, type GatewayStores } from "./server.js";
import {
  MemoryApprovalStore,
  MemoryAuditSink,
  MemoryRateLimiterStore,
  MemorySessionStore,
} from "./stores/memory.js";
import {
  createPgPool,
  PostgresApprovalStore,
  PostgresAuditSink,
  runMigrations,
} from "./stores/postgres.js";
import {
  createRedisClient,
  RedisRateLimiterStore,
  RedisSessionStore,
} from "./stores/redis.js";

async function main(): Promise<void> {
  const config = loadConfig();
  let stores: GatewayStores;

  if (config.storeBackend === "distributed") {
    const redis = createRedisClient(config.redisUrl);
    const pool = createPgPool(config.databaseUrl);
    await runMigrations(pool);
    stores = {
      rateLimiter: new RedisRateLimiterStore(redis),
      sessions: new RedisSessionStore(redis),
      approvals: new PostgresApprovalStore(pool),
      audit: new PostgresAuditSink(pool),
    };
  } else {
    stores = {
      rateLimiter: new MemoryRateLimiterStore(),
      sessions: new MemorySessionStore(),
      approvals: new MemoryApprovalStore(),
      audit: new MemoryAuditSink(),
    };
  }

  const gateway = createDistributedGateway(config, stores);
  const { host, port } = await gateway.start();
  process.stderr.write(
    `${JSON.stringify({
      event: "gateway.started",
      podId: config.podId,
      backend: config.storeBackend,
      host,
      port,
    })}\n`,
  );

  let shuttingDown = false;
  const onSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`${JSON.stringify({ event: "gateway.draining", signal, podId: config.podId })}\n`);
    void gateway.shutdown().finally(() => process.exit(0));
  };

  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ event: "gateway.fatal", error: String(err) })}\n`);
  process.exit(1);
});
