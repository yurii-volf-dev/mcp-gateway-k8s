import http from "node:http";
import type { GatewayConfig } from "./config.js";
import { PolicyEngine, type Principal, type RoleProfile } from "./policy.js";
import type {
  ApprovalStore,
  AuditSink,
  RateLimiterStore,
  SessionStore,
} from "./stores/interfaces.js";

export interface GatewayStores {
  rateLimiter: RateLimiterStore;
  sessions: SessionStore;
  approvals: ApprovalStore;
  audit: AuditSink;
}

export interface DistributedGatewayHandle {
  httpServer: http.Server;
  start: () => Promise<{ host: string; port: number }>;
  shutdown: () => Promise<void>;
  isDraining: () => boolean;
}

interface ToolDef {
  name: string;
  description: string;
  requiredProfile: RoleProfile;
  requiresApproval: boolean;
  inputSchema: Record<string, unknown>;
}

const TOOLS: readonly ToolDef[] = [
  {
    name: "system_health",
    description: "Returns pod health, uptime, and backend connectivity snapshot.",
    requiredProfile: "readonly",
    requiresApproval: false,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "echo_status",
    description: "Echoes a caller status tag to verify cluster-wide rate limits and pod routing.",
    requiredProfile: "readonly",
    requiresApproval: false,
    inputSchema: {
      type: "object",
      properties: { tag: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "deploy_preview",
    description:
      "Simulates a high-risk preview deployment. Requires operator SHA-256 payload approval.",
    requiredProfile: "admin",
    requiresApproval: true,
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string" },
        tag: { type: "string" },
        approvalId: { type: "string" },
      },
      required: ["service", "tag"],
      additionalProperties: false,
    },
  },
];

class PayloadTooLargeError extends Error {}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerFirst(val: string | string[] | undefined): string | undefined {
  return Array.isArray(val) ? val[0] : val;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function jsonRpcOk(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcErr(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function createDistributedGateway(
  config: GatewayConfig,
  stores: GatewayStores,
): DistributedGatewayHandle {
  const policy = new PolicyEngine(config.readonlyToken, config.adminToken);
  let draining = false;
  let inFlight = 0;

  const counters = {
    requestsTotal: 0,
    toolCallsTotal: 0,
    rateLimitedTotal: 0,
    deniedTotal: 0,
    approvalsRequested: 0,
    approvalsConsumed: 0,
    approvalConflicts: 0,
  };

  const podHeaders = () => ({ "X-Pod-Id": config.podId });

  const isAllowedOrigin = (origin: string | undefined): boolean => {
    if (!origin || origin.trim() === "") return true;
    if (config.allowedOrigins.length === 0) return true;
    return config.allowedOrigins.includes(origin.trim());
  };

  const handleJsonRpc = async (
    raw: Record<string, unknown>,
    principal: Principal,
    existingSessionId: string | undefined,
  ): Promise<{ status: number; body: Record<string, unknown>; sessionId?: string }> => {
    const method = typeof raw["method"] === "string" ? raw["method"] : "";
    const id =
      typeof raw["id"] === "string" || typeof raw["id"] === "number" ? raw["id"] : null;
    const params =
      typeof raw["params"] === "object" && raw["params"] !== null && !Array.isArray(raw["params"])
        ? (raw["params"] as Record<string, unknown>)
        : {};

    if (method === "initialize") {
      const session = await stores.sessions.create(
        principal.id,
        principal.profile,
        config.sessionTtlMs,
      );
      await stores.audit.append({
        event: "mcp.initialize",
        principalId: principal.id,
        podId: config.podId,
        outcome: "allowed",
        details: { sessionId: session.sessionId },
      });
      return {
        status: 200,
        sessionId: session.sessionId,
        body: jsonRpcOk(id, {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "mcp-gateway-k8s", version: "1.0.0", podId: config.podId },
          capabilities: { tools: {} },
        }),
      };
    }

    if (existingSessionId) {
      const sess = await stores.sessions.get(existingSessionId);
      if (!sess) {
        return {
          status: 404,
          body: jsonRpcErr(id, -32004, "Session not found or expired"),
        };
      }
      await stores.sessions.touch(existingSessionId, config.sessionTtlMs);
    }

    if (method === "tools/list") {
      const visible = TOOLS.filter((t) => policy.canAccessTool(principal, t.requiredProfile)).map(
        (t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }),
      );
      return { status: 200, body: jsonRpcOk(id, { tools: visible }) };
    }

    if (method === "tools/call") {
      counters.toolCallsTotal++;
      const name = typeof params["name"] === "string" ? params["name"] : "";
      const args =
        typeof params["arguments"] === "object" &&
        params["arguments"] !== null &&
        !Array.isArray(params["arguments"])
          ? (params["arguments"] as Record<string, unknown>)
          : {};

      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        return { status: 200, body: jsonRpcErr(id, -32601, `Unknown tool: ${name}`) };
      }
      if (!policy.canAccessTool(principal, tool.requiredProfile)) {
        counters.deniedTotal++;
        await stores.audit.append({
          event: "tool.denied_rbac",
          principalId: principal.id,
          podId: config.podId,
          outcome: "denied",
          details: { toolName: name },
        });
        return {
          status: 200,
          body: jsonRpcErr(id, -32003, `Forbidden: requires ${tool.requiredProfile} profile`),
        };
      }

      const rlKey = `${principal.id}:${name}`;
      const rl = await stores.rateLimiter.check(
        rlKey,
        config.rateLimitMax,
        config.rateLimitWindowMs,
      );
      if (!rl.allowed) {
        counters.rateLimitedTotal++;
        await stores.audit.append({
          event: "tool.rate_limited",
          principalId: principal.id,
          podId: config.podId,
          outcome: "rate_limited",
          details: { toolName: name, retryAfterMs: rl.retryAfterMs },
        });
        return {
          status: 200,
          body: jsonRpcErr(id, -32029, "Rate limit exceeded", {
            retryAfterMs: rl.retryAfterMs,
            remaining: rl.remaining,
            podId: config.podId,
          }),
        };
      }

      if (tool.requiresApproval) {
        const approvalId = typeof args["approvalId"] === "string" ? args["approvalId"].trim() : "";
        if (!approvalId) {
          const reqRec = await stores.approvals.requestApproval(
            principal.id,
            name,
            args,
            config.approvalTtlMs,
          );
          counters.approvalsRequested++;
          await stores.audit.append({
            event: "approval.requested",
            principalId: principal.id,
            podId: config.podId,
            outcome: "denied",
            details: { approvalId: reqRec.approvalId, toolName: name },
          });
          return {
            status: 200,
            body: jsonRpcOk(id, {
              approvalRequired: true,
              approvalId: reqRec.approvalId,
              challengeCode: reqRec.challengeCode,
              payloadHash: reqRec.payloadHash,
              podId: config.podId,
            }),
          };
        }

        const consumed = await stores.approvals.consumeApproval(
          approvalId,
          name,
          args,
          config.podId,
        );
        if (!consumed.ok) {
          counters.approvalConflicts++;
          await stores.audit.append({
            event: "approval.consume_rejected",
            principalId: principal.id,
            podId: config.podId,
            outcome: "denied",
            details: { approvalId, code: consumed.code },
          });
          return {
            status: 200,
            body: jsonRpcErr(id, -32010, consumed.message, {
              code: consumed.code,
              podId: config.podId,
            }),
          };
        }

        counters.approvalsConsumed++;
        await stores.audit.append({
          event: "approval.consumed",
          principalId: principal.id,
          podId: config.podId,
          outcome: "allowed",
          details: { approvalId, toolName: name, payloadHash: consumed.record.payloadHash },
        });
        return {
          status: 200,
          body: jsonRpcOk(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  executed: true,
                  tool: name,
                  service: args["service"],
                  tag: args["tag"],
                  approvalId,
                  executedByPod: config.podId,
                }),
              },
            ],
            podId: config.podId,
          }),
        };
      }

      if (name === "system_health") {
        return {
          status: 200,
          body: jsonRpcOk(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "ok",
                  podId: config.podId,
                  backend: config.storeBackend,
                  uptimeSeconds: Math.round(process.uptime()),
                }),
              },
            ],
            remaining: rl.remaining,
            podId: config.podId,
          }),
        };
      }

      return {
        status: 200,
        body: jsonRpcOk(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                echo: args["tag"] ?? "ok",
                remaining: rl.remaining,
                podId: config.podId,
              }),
            },
          ],
          remaining: rl.remaining,
          podId: config.podId,
        }),
      };
    }

    return { status: 200, body: jsonRpcErr(id, -32601, `Method not found: ${method}`) };
  };

  const renderPrometheus = async (): Promise<string> => {
    const pending = await stores.approvals.countPending();
    const auditEntries = await stores.audit.count();
    const pod = config.podId.replace(/"/g, "");
    return [
      "# HELP mcp_gateway_requests_total Total HTTP requests handled by this pod.",
      "# TYPE mcp_gateway_requests_total counter",
      `mcp_gateway_requests_total{pod="${pod}"} ${counters.requestsTotal}`,
      "# HELP mcp_gateway_tool_calls_total Total MCP tools/call invocations.",
      "# TYPE mcp_gateway_tool_calls_total counter",
      `mcp_gateway_tool_calls_total{pod="${pod}"} ${counters.toolCallsTotal}`,
      "# HELP mcp_gateway_rate_limited_total Total requests rejected by Redis sliding window.",
      "# TYPE mcp_gateway_rate_limited_total counter",
      `mcp_gateway_rate_limited_total{pod="${pod}"} ${counters.rateLimitedTotal}`,
      "# HELP mcp_gateway_approvals_consumed_total Total single-use approvals executed.",
      "# TYPE mcp_gateway_approvals_consumed_total counter",
      `mcp_gateway_approvals_consumed_total{pod="${pod}"} ${counters.approvalsConsumed}`,
      "# HELP mcp_gateway_approval_conflicts_total Total rejected/replayed approval attempts.",
      "# TYPE mcp_gateway_approval_conflicts_total counter",
      `mcp_gateway_approval_conflicts_total{pod="${pod}"} ${counters.approvalConflicts}`,
      "# HELP mcp_gateway_in_flight Current in-flight HTTP requests.",
      "# TYPE mcp_gateway_in_flight gauge",
      `mcp_gateway_in_flight{pod="${pod}"} ${inFlight}`,
      "# HELP mcp_gateway_approvals_pending Pending unconsumed operator approvals.",
      "# TYPE mcp_gateway_approvals_pending gauge",
      `mcp_gateway_approvals_pending{pod="${pod}"} ${pending}`,
      "# HELP mcp_gateway_audit_entries_total Total hash-chained audit rows.",
      "# TYPE mcp_gateway_audit_entries_total gauge",
      `mcp_gateway_audit_entries_total{pod="${pod}"} ${auditEntries}`,
      "",
    ].join("\n");
  };

  const httpServer = http.createServer(async (req, res) => {
    inFlight++;
    counters.requestsTotal++;
    res.once("close", () => {
      inFlight = Math.max(0, inFlight - 1);
    });

    try {
      const method = req.method ?? "GET";
      const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const pathname = reqUrl.pathname;

      if (method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { status: "ok", podId: config.podId }, podHeaders());
        return;
      }

      if (method === "GET" && pathname === "/readyz") {
        if (draining) {
          sendJson(
            res,
            503,
            { status: "draining", podId: config.podId },
            podHeaders(),
          );
          return;
        }
        const [redisOk, pgOk] = await Promise.all([
          stores.rateLimiter.ping(),
          stores.approvals.ping(),
        ]);
        const ready = redisOk && pgOk;
        sendJson(
          res,
          ready ? 200 : 503,
          {
            status: ready ? "ready" : "not_ready",
            podId: config.podId,
            backend: config.storeBackend,
            redisOk,
            postgresOk: pgOk,
          },
          podHeaders(),
        );
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        const text = await renderPrometheus();
        res.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          ...podHeaders(),
        });
        res.end(text);
        return;
      }

      if (method === "GET" && pathname === "/audit/verify") {
        const check = await stores.audit.verifyChain();
        sendJson(res, check.ok ? 200 : 500, { ...check, podId: config.podId }, podHeaders());
        return;
      }

      const approveMatch = /^\/approvals\/([^/]+)\/approve$/.exec(pathname);
      if (method === "POST" && approveMatch?.[1]) {
        const approvalId = decodeURIComponent(approveMatch[1]);
        const operatorSecret = headerFirst(req.headers["x-operator-secret"]) ?? "";
        const raw = await readBody(req, config.maxBodyBytes);
        const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
        const challengeCode =
          typeof parsed["challengeCode"] === "string" ? parsed["challengeCode"] : "";
        const approvedBy =
          typeof parsed["approvedBy"] === "string" && parsed["approvedBy"].trim()
            ? parsed["approvedBy"].trim()
            : "operator";
        const result = await stores.approvals.approve(
          approvalId,
          challengeCode,
          operatorSecret,
          config.operatorSecret,
          approvedBy,
        );
        if (!result.ok) {
          const statusMap: Record<typeof result.code, number> = {
            INVALID_SECRET: 403,
            INVALID_CHALLENGE: 403,
            NOT_FOUND: 404,
            EXPIRED: 410,
            INVALID_STATE: 409,
          };
          sendJson(res, statusMap[result.code], { error: result.message, code: result.code }, podHeaders());
          return;
        }
        await stores.audit.append({
          event: "approval.approved",
          principalId: approvedBy,
          podId: config.podId,
          outcome: "allowed",
          details: { approvalId, toolName: result.record.toolName },
        });
        sendJson(res, 200, { approval: result.record, podId: config.podId }, podHeaders());
        return;
      }

      if (pathname === "/mcp") {
        if (!isAllowedOrigin(headerFirst(req.headers.origin))) {
          sendJson(res, 403, { error: "Origin denied" }, podHeaders());
          return;
        }
        const principal = policy.authenticateBearer(headerFirst(req.headers.authorization));
        if (!principal) {
          sendJson(res, 401, { error: "Unauthorized" }, podHeaders());
          return;
        }

        if (method === "DELETE") {
          const sessionId = headerFirst(req.headers["mcp-session-id"]);
          if (!sessionId) {
            sendJson(res, 400, { error: "Missing Mcp-Session-Id header" }, podHeaders());
            return;
          }
          const deleted = await stores.sessions.delete(sessionId);
          sendJson(res, deleted ? 200 : 404, { deleted, sessionId }, podHeaders());
          return;
        }

        if (method === "POST") {
          const raw = await readBody(req, config.maxBodyBytes);
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            sendJson(res, 400, jsonRpcErr(null, -32600, "Invalid JSON-RPC request"), podHeaders());
            return;
          }
          const sessionId = headerFirst(req.headers["mcp-session-id"]);
          const rpcResult = await handleJsonRpc(
            parsed as Record<string, unknown>,
            principal,
            sessionId,
          );
          const extra = {
            ...podHeaders(),
            ...(rpcResult.sessionId ? { "Mcp-Session-Id": rpcResult.sessionId } : {}),
          };
          sendJson(res, rpcResult.status, rpcResult.body, extra);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" }, podHeaders());
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message }, podHeaders());
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON body" }, podHeaders());
        return;
      }
      sendJson(res, 500, { error: "Internal server error" }, podHeaders());
    }
  });

  const start = async (): Promise<{ host: string; port: number }> => {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.port, config.host, () => resolve());
    });
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : config.port;
    return { host: config.host, port };
  };

  const shutdown = async (): Promise<void> => {
    draining = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, config.shutdownDrainMs);
      httpServer.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const deadline = Date.now() + config.shutdownDrainMs;
    while (inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await Promise.allSettled([
      stores.sessions.close(),
      stores.audit.close(),
      stores.rateLimiter.close(),
      stores.approvals.close(),
    ]);
  };

  return { httpServer, start, shutdown, isDraining: () => draining };
}
