import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const winners = new Counter("approval_winners");
const conflicts = new Counter("approval_conflicts");

export const options = {
  scenarios: {
    race: {
      executor: "per-vu-iterations",
      vus: 40,
      iterations: 1,
      maxDuration: "30s",
    },
  },
  thresholds: {
    approval_winners: ["count==1"],
    approval_conflicts: ["count==39"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8090";
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || "demo-admin-token-change-me";
const OPERATOR_SECRET = __ENV.OPERATOR_SECRET || "demo-operator-secret-change-me";

export function setup() {
  const tag = `k6-${Date.now()}`;
  const reqRes = http.post(
    `${BASE_URL}/mcp`,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "deploy_preview", arguments: { service: "checkout", tag } },
    }),
    { headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` } },
  );
  const reqData = reqRes.json().result;
  const appRes = http.post(
    `${BASE_URL}/approvals/${reqData.approvalId}/approve`,
    JSON.stringify({ challengeCode: reqData.challengeCode, approvedBy: "k6-operator" }),
    { headers: { "Content-Type": "application/json", "X-Operator-Secret": OPERATOR_SECRET } },
  );
  check(appRes, { "approved 200": (r) => r.status === 200 });
  return { approvalId: reqData.approvalId, service: "checkout", tag };
}

export default function (data) {
  const res = http.post(
    `${BASE_URL}/mcp`,
    JSON.stringify({
      jsonrpc: "2.0",
      id: __VU,
      method: "tools/call",
      params: {
        name: "deploy_preview",
        arguments: { service: data.service, tag: data.tag, approvalId: data.approvalId },
      },
    }),
    { headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` } },
  );
  const body = res.json();
  if (body && body.result) {
    winners.add(1);
  } else if (body && body.error && body.error.data && body.error.data.code === "ALREADY_CONSUMED") {
    conflicts.add(1);
  }
}
