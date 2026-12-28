import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GatewayConfig } from "../src/config.js";
import { createDistributedGateway } from "../src/server.js";
import {
  MemoryApprovalStore,
  MemoryAuditSink,
  MemoryRateLimiterStore,
  MemorySessionStore,
} from "../src/stores/memory.js";

describe("Distributed Gateway HTTP Streamable MCP Flow", () => {
  it("handles initialize, RBAC, approval lifecycle, metrics, and audit verification", async () => {
    const cfg: GatewayConfig = {
      host: "127.0.0.1",
      port: 0,
      podId: "test-pod-1",
      storeBackend: "memory",
      redisUrl: "",
      databaseUrl: "",
      readonlyToken: "ro-tok",
      adminToken: "ad-tok",
      operatorSecret: "op-sec",
      allowedOrigins: [],
      maxBodyBytes: 65_536,
      rateLimitMax: 5,
      rateLimitWindowMs: 60_000,
      sessionTtlMs: 60_000,
      approvalTtlMs: 60_000,
      shutdownDrainMs: 1_000,
    };
    const gw = createDistributedGateway(cfg, {
      rateLimiter: new MemoryRateLimiterStore(),
      sessions: new MemorySessionStore(),
      approvals: new MemoryApprovalStore(),
      audit: new MemoryAuditSink(),
    });
    const { port } = await gw.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      const ready = await fetch(`${base}/readyz`);
      assert.equal(ready.status, 200);
      assert.equal(ready.headers.get("x-pod-id"), "test-pod-1");

      // Initialize session as admin
      const initRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ad-tok",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);

      // Readonly user cannot call deploy_preview
      const roDeny = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ro-tok",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "deploy_preview", arguments: { service: "api", tag: "v2" } },
        }),
      });
      const roBody = (await roDeny.json()) as { error?: { code: number } };
      assert.equal(roBody.error?.code, -32003);

      // Admin requests approval
      const reqRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ad-tok",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "deploy_preview", arguments: { service: "api", tag: "v2" } },
        }),
      });
      const reqBody = (await reqRes.json()) as {
        result: { approvalRequired: boolean; approvalId: string; challengeCode: string };
      };
      assert.equal(reqBody.result.approvalRequired, true);

      // Operator approves
      const appRes = await fetch(`${base}/approvals/${reqBody.result.approvalId}/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Operator-Secret": "op-sec",
        },
        body: JSON.stringify({
          challengeCode: reqBody.result.challengeCode,
          approvedBy: "sre-lead",
        }),
      });
      assert.equal(appRes.status, 200);

      // First execution succeeds
      const exec1 = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ad-tok",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "deploy_preview",
            arguments: { service: "api", tag: "v2", approvalId: reqBody.result.approvalId },
          },
        }),
      });
      const exec1Body = (await exec1.json()) as { result?: { podId: string } };
      assert.equal(exec1Body.result?.podId, "test-pod-1");

      // Replay execution rejected
      const exec2 = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ad-tok",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "deploy_preview",
            arguments: { service: "api", tag: "v2", approvalId: reqBody.result.approvalId },
          },
        }),
      });
      const exec2Body = (await exec2.json()) as { error?: { data?: { code: string } } };
      assert.equal(exec2Body.error?.data?.code, "ALREADY_CONSUMED");

      // Audit chain intact and metrics present
      const auditRes = await fetch(`${base}/audit/verify`);
      assert.equal(auditRes.status, 200);
      const auditBody = (await auditRes.json()) as { ok: boolean; entries: number };
      assert.equal(auditBody.ok, true);
      assert.ok(auditBody.entries >= 4);

      const metricsRes = await fetch(`${base}/metrics`);
      assert.equal(metricsRes.status, 200);
      assert.match(await metricsRes.text(), /mcp_gateway_approvals_consumed_total/);
    } finally {
      await gw.shutdown();
    }
  });
});
