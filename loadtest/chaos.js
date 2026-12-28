import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  scenarios: {
    steady: {
      executor: "constant-vus",
      vus: 10,
      duration: "20s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.05"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8090";

export default function () {
  const res = http.get(`${BASE_URL}/healthz`);
  check(res, { "healthz 200": (r) => r.status === 200 });
  sleep(0.1);
}
