import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import type { GatewayStores } from "../src/server.js";
import {
  MemoryApprovalStore,
  MemoryAuditSink,
  MemoryRateLimiterStore,
  MemorySessionStore,
} from "../src/stores/memory.js";
import {
  createPgPool,
  PostgresApprovalStore,
  PostgresAuditSink,
  runMigrations,
} from "../src/stores/postgres.js";
import {
  createRedisClient,
  RedisRateLimiterStore,
  RedisSessionStore,
} from "../src/stores/redis.js";

function registerContractSuite(name: string, factory: () => Promise<GatewayStores>) {
  describe(`Store Contract Suite: ${name}`, () => {
    it("enforces exact sliding-window ceiling N=10 across 20 concurrent calls", async () => {
      const stores = await factory();
      try {
        const key = `contract-rl-${crypto.randomUUID()}`;
        await stores.rateLimiter.resetKey(key);
        const now = Date.now();
        const decisions = await Promise.all(
          Array.from({ length: 20 }, () => stores.rateLimiter.check(key, 10, 60_000, now)),
        );
        const allowed = decisions.filter((d) => d.allowed).length;
        const denied = decisions.filter((d) => !d.allowed).length;
        assert.equal(allowed, 10);
        assert.equal(denied, 10);
      } finally {
        await stores.sessions.close();
        await stores.audit.close();
        await stores.rateLimiter.close();
        await stores.approvals.close();
      }
    });

    it("creates, shares, touches, and deletes sessions cleanly", async () => {
      const stores = await factory();
      try {
        const sess = await stores.sessions.create("principal-admin", "admin", 60_000);
        const loaded = await stores.sessions.get(sess.sessionId);
        assert.ok(loaded);
        assert.equal(loaded.principalId, "principal-admin");
        await stores.sessions.touch(sess.sessionId, 120_000);
        assert.equal(await stores.sessions.delete(sess.sessionId), true);
        assert.equal(await stores.sessions.get(sess.sessionId), null);
      } finally {
        await stores.sessions.close();
        await stores.audit.close();
        await stores.rateLimiter.close();
        await stores.approvals.close();
      }
    });

    it("allows strictly 1 winner in 25-way concurrent approval consume race and blocks tampering", async () => {
      const stores = await factory();
      try {
        const args = { service: "billing-api", tag: `v1-${crypto.randomUUID().slice(0, 6)}` };
        const req = await stores.approvals.requestApproval(
          "principal-admin",
          "deploy_preview",
          args,
          60_000,
        );
        const approved = await stores.approvals.approve(
          req.approvalId,
          req.challengeCode,
          "op-secret",
          "op-secret",
          "lead-op",
        );
        assert.equal(approved.ok, true);

        const tampered = await stores.approvals.consumeApproval(
          req.approvalId,
          "deploy_preview",
          { ...args, tag: "tampered-tag" },
          "pod-tamper",
        );
        assert.equal(tampered.ok, false);
        assert.equal(tampered.code, "PAYLOAD_HASH_MISMATCH");

        const race = await Promise.all(
          Array.from({ length: 25 }, (_, i) =>
            stores.approvals.consumeApproval(
              req.approvalId,
              "deploy_preview",
              args,
              `pod-${(i % 3) + 1}`,
            ),
          ),
        );
        const winners = race.filter((r) => r.ok);
        const replays = race.filter((r) => !r.ok && r.code === "ALREADY_CONSUMED");
        assert.equal(winners.length, 1);
        assert.equal(replays.length, 24);
      } finally {
        await stores.sessions.close();
        await stores.audit.close();
        await stores.rateLimiter.close();
        await stores.approvals.close();
      }
    });

    it("keeps SHA-256 audit hash chain intact under 20 concurrent multi-pod appends", async () => {
      const stores = await factory();
      try {
        await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            stores.audit.append({
              event: "contract.concurrent_write",
              principalId: "principal-admin",
              podId: `pod-${(i % 3) + 1}`,
              outcome: "allowed",
              details: { idx: i },
            }),
          ),
        );
        const verified = await stores.audit.verifyChain();
        assert.equal(verified.ok, true);
        assert.ok(verified.entries >= 20);
        assert.equal(verified.tipHash.length, 64);
      } finally {
        await stores.sessions.close();
        await stores.audit.close();
        await stores.rateLimiter.close();
        await stores.approvals.close();
      }
    });
  });
}

registerContractSuite("In-Memory", async () => ({
  rateLimiter: new MemoryRateLimiterStore(),
  sessions: new MemorySessionStore(),
  approvals: new MemoryApprovalStore(),
  audit: new MemoryAuditSink(),
}));

const redisUrl = process.env["REDIS_URL"];
const databaseUrl = process.env["DATABASE_URL"];

if (redisUrl && databaseUrl) {
  registerContractSuite("Distributed Redis 7 + PostgreSQL 16", async () => {
    const redis = createRedisClient(redisUrl);
    const pool = createPgPool(databaseUrl);
    await runMigrations(pool);
    return {
      rateLimiter: new RedisRateLimiterStore(redis),
      sessions: new RedisSessionStore(redis),
      approvals: new PostgresApprovalStore(pool),
      audit: new PostgresAuditSink(pool),
    };
  });
}
