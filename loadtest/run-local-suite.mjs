import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:8090";
const READONLY_TOKEN = process.env.READONLY_TOKEN ?? "demo-readonly-token-change-me";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "demo-admin-token-change-me";
const OPERATOR_SECRET = process.env.OPERATOR_SECRET ?? "demo-operator-secret-change-me";
const RUN_DATE = new Date().toISOString().slice(0, 10);

function pct(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function rpc(token, body, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
  };
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const ms = performance.now() - t0;
  const json = await res.json().catch(() => null);
  return { status: res.status, pod: res.headers.get("x-pod-id") ?? "unknown", ms, json, headers: res.headers };
}

async function runRateLimitTest() {
  const podHits = {};
  const lat = [];
  const results = await Promise.all(
    Array.from({ length: 120 }, (_, i) =>
      rpc(READONLY_TOKEN, {
        jsonrpc: "2.0",
        id: i,
        method: "tools/call",
        params: { name: "echo_status", arguments: { tag: `rl-${i}` } },
      }),
    ),
  );
  let allowed = 0;
  let limited = 0;
  let other = 0;
  for (const r of results) {
    lat.push(r.ms);
    podHits[r.pod] = (podHits[r.pod] ?? 0) + 1;
    if (r.status === 200 && r.json?.result) allowed++;
    else if (r.status === 200 && r.json?.error?.code === -32029) limited++;
    else other++;
  }
  return {
    totalRequests: 120,
    configuredLimit: 50,
    allowed,
    rateLimited: limited,
    otherErrors: other,
    podDistribution: podHits,
    latencyP50Ms: pct(lat, 50),
    latencyP95Ms: pct(lat, 95),
    latencyP99Ms: pct(lat, 99),
  };
}

async function runApprovalRaceTest() {
  const tag = `race-${Date.now()}`;
  const reqRes = await rpc(ADMIN_TOKEN, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "deploy_preview", arguments: { service: "payments", tag } },
  });
  const { approvalId, challengeCode } = reqRes.json.result;
  const appRes = await fetch(`${BASE_URL}/approvals/${approvalId}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Operator-Secret": OPERATOR_SECRET },
    body: JSON.stringify({ challengeCode, approvedBy: "bench-operator" }),
  });
  if (appRes.status !== 200) {
    throw new Error(`Approval failed with HTTP ${appRes.status}`);
  }

  const lat = [];
  const podHits = {};
  const race = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      rpc(ADMIN_TOKEN, {
        jsonrpc: "2.0",
        id: i + 10,
        method: "tools/call",
        params: { name: "deploy_preview", arguments: { service: "payments", tag, approvalId } },
      }),
    ),
  );
  let winners = 0;
  let alreadyConsumed = 0;
  let other = 0;
  let winningPod = "";
  const otherSamples = [];
  for (const r of race) {
    lat.push(r.ms);
    podHits[r.pod] = (podHits[r.pod] ?? 0) + 1;
    if (r.status === 200 && r.json?.result) {
      winners++;
      winningPod = r.pod;
    } else if (r.status === 200 && r.json?.error?.data?.code === "ALREADY_CONSUMED") {
      alreadyConsumed++;
    } else {
      other++;
      if (otherSamples.length < 3) otherSamples.push({ status: r.status, body: r.json });
    }
  }
  return {
    concurrentRequests: 40,
    winners,
    alreadyConsumed,
    otherErrors: other,
    otherSamples,
    winningPod,
    podDistribution: podHits,
    latencyP50Ms: pct(lat, 50),
    latencyP95Ms: pct(lat, 95),
    latencyP99Ms: pct(lat, 99),
  };
}

async function runChaosFailoverTest() {
  const initRes = await rpc(ADMIN_TOKEN, { jsonrpc: "2.0", id: 1, method: "initialize" });
  const sessionId = initRes.headers.get("mcp-session-id");
  if (!sessionId) throw new Error("Missing Mcp-Session-Id on initialize");

  let total = 0;
  let ok = 0;
  let status5xx = 0;
  let networkErr = 0;
  const lat = [];
  const podHits = {};
  let stopTraffic = false;

  const tStart = performance.now();
  const workers = Array.from({ length: 6 }, async () => {
    while (!stopTraffic) {
      try {
        const res = await rpc(
          ADMIN_TOKEN,
          { jsonrpc: "2.0", id: total + 1, method: "tools/list" },
          sessionId,
        );
        total++;
        lat.push(res.ms);
        podHits[res.pod] = (podHits[res.pod] ?? 0) + 1;
        if (res.status === 200 && res.json?.result?.tools) ok++;
        else if (res.status >= 500) status5xx++;
      } catch {
        total++;
        networkErr++;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  });

  await new Promise((r) => setTimeout(r, 1200));
  execSync("docker compose stop gateway-2", { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1500));
  execSync("docker compose kill gateway-3", { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 2000));
  stopTraffic = true;
  await Promise.all(workers);
  const durationSec = Number(((performance.now() - tStart) / 1000).toFixed(2));

  const auditRes = await fetch(`${BASE_URL}/audit/verify`);
  const auditJson = await auditRes.json();

  return {
    durationSeconds: durationSec,
    totalRequests: total,
    rps: Number((total / durationSec).toFixed(1)),
    succeeded200: ok,
    http5xx: status5xx,
    networkErrors: networkErr,
    errorRatePct: Number((((status5xx + networkErr) / Math.max(1, total)) * 100).toFixed(3)),
    sessionSurvivedAcrossPods: ok > 0 && status5xx + networkErr === 0,
    podDistribution: podHits,
    latencyP50Ms: pct(lat, 50),
    latencyP95Ms: pct(lat, 95),
    latencyP99Ms: pct(lat, 99),
    auditChainAfterChaos: auditJson,
  };
}

async function main() {
  const rateLimit = await runRateLimitTest();
  const approvalRace = await runApprovalRaceTest();
  const chaosFailover = await runChaosFailoverTest();

  const report = {
    runDate: RUN_DATE,
    command: "node loadtest/run-local-suite.mjs",
    environment: {
      node: process.version,
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      topology: "3 gateway replicas (node:24-alpine) + nginx + Redis 7 + PostgreSQL 16 (Docker Compose)",
    },
    rateLimit,
    approvalRace,
    chaosFailover,
  };

  const outDir = path.resolve("docs");
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `benchmark_${RUN_DATE}.json`);
  const mdPath = path.join(outDir, `benchmark_${RUN_DATE}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  const md = [
    `# Distributed MCP Gateway Local 3-Replica Benchmark (${RUN_DATE})`,
    "",
    `- **Command:** \`${report.command}\``,
    `- **Runtime:** Node \`${report.environment.node}\`, \`${report.environment.platform}\`, \`${report.environment.cpus}\` vCPU`,
    `- **Topology:** ${report.environment.topology}`,
    "",
    "## 1. Cluster-Wide Rate Limit (`RATE_LIMIT_MAX=50`)",
    "",
    `| Metric | Result |`,
    `|---|---:|`,
    `| Concurrent Requests | \`${rateLimit.totalRequests}\` |`,
    `| Allowed | \`${rateLimit.allowed}\` |`,
    `| Rate-Limited (\`-32029\`) | \`${rateLimit.rateLimited}\` |`,
    `| Other Errors | \`${rateLimit.otherErrors}\` |`,
    `| Pod Distribution | \`${JSON.stringify(rateLimit.podDistribution)}\` |`,
    `| Latency p50 / p95 / p99 (ms) | \`${rateLimit.latencyP50Ms}\` / \`${rateLimit.latencyP95Ms}\` / \`${rateLimit.latencyP99Ms}\` |`,
    "",
    "## 2. Cross-Replica Approval Race (`deploy_preview`)",
    "",
    `| Metric | Result |`,
    `|---|---:|`,
    `| Simultaneous Requests | \`${approvalRace.concurrentRequests}\` |`,
    `| Executed Winners | \`${approvalRace.winners}\` (pod: \`${approvalRace.winningPod}\`) |`,
    `| Rejected (\`ALREADY_CONSUMED\`) | \`${approvalRace.alreadyConsumed}\` |`,
    `| Other Errors | \`${approvalRace.otherErrors}\` |`,
    `| Pod Distribution | \`${JSON.stringify(approvalRace.podDistribution)}\` |`,
    `| Latency p50 / p95 / p99 (ms) | \`${approvalRace.latencyP50Ms}\` / \`${approvalRace.latencyP95Ms}\` / \`${approvalRace.latencyP99Ms}\` |`,
    "",
    "## 3. Live Chaos Failover (`SIGTERM gateway-2` + `SIGKILL gateway-3`)",
    "",
    `| Metric | Result |`,
    `|---|---:|`,
    `| Duration (s) | \`${chaosFailover.durationSeconds}\` |`,
    `| Total Requests | \`${chaosFailover.totalRequests}\` (\`${chaosFailover.rps}\` req/s) |`,
    `| Succeeded (\`200\`) | \`${chaosFailover.succeeded200}\` |`,
    `| HTTP 5xx / Network Errors | \`${chaosFailover.http5xx}\` / \`${chaosFailover.networkErrors}\` (\`${chaosFailover.errorRatePct}%\`) |`,
    `| Pod Distribution | \`${JSON.stringify(chaosFailover.podDistribution)}\` |`,
    `| Latency p50 / p95 / p99 (ms) | \`${chaosFailover.latencyP50Ms}\` / \`${chaosFailover.latencyP95Ms}\` / \`${chaosFailover.latencyP99Ms}\` |`,
    `| SHA-256 Audit Chain Post-Chaos | \`ok=${chaosFailover.auditChainAfterChaos.ok}\`, entries=\`${chaosFailover.auditChainAfterChaos.entries}\` |`,
    "",
  ].join("\n");
  fs.writeFileSync(mdPath, md, "utf8");
  console.log(md);

  if (rateLimit.allowed !== 50 || rateLimit.rateLimited !== 70 || rateLimit.otherErrors !== 0) {
    throw new Error(`Rate-limit invariant failed: ${JSON.stringify(rateLimit)}`);
  }
  if (approvalRace.winners !== 1 || approvalRace.alreadyConsumed !== 39 || approvalRace.otherErrors !== 0) {
    throw new Error(`Approval-race invariant failed: ${JSON.stringify(approvalRace)}`);
  }
  if (!chaosFailover.auditChainAfterChaos.ok) {
    throw new Error("Audit chain integrity failed after chaos!");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
