import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const allowed = new Counter("rl_allowed");
const limited = new Counter("rl_limited");

export const options = {
  scenarios: {
    burst: {
      executor: "shared-iterations",
      vus: 20,
      iterations: 120,
      maxDuration: "30s",
    },
  },
  thresholds: {
    rl_allowed: ["count==50"],
    rl_limited: ["count==70"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8090";
const TOKEN = __ENV.READONLY_TOKEN || "demo-readonly-token-change-me";

export default function () {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: __ITER,
    method: "tools/call",
    params: { name: "echo_status", arguments: { tag: `iter-${__ITER}` } },
  });
  const res = http.post(`${BASE_URL}/mcp`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
  });
  check(res, { "http 200": (r) => r.status === 200 });
  const body = res.json();
  if (body && body.error && body.error.code === -32029) {
    limited.add(1);
  } else if (body && body.result) {
    allowed.add(1);
  }
}
