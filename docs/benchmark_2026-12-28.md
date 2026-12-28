# Distributed MCP Gateway Local 3-Replica Benchmark (2026-12-28)

- **Command:** `node loadtest/run-local-suite.mjs`
- **Runtime:** Node `v24.22.1`, `Linux 6.6.87.1-microsoft-standard-WSL2 x64`, `12` vCPU
- **Topology:** 3 gateway replicas (node:24-alpine) + nginx + Redis 7 + PostgreSQL 16 (Docker Compose)

## 1. Cluster-Wide Rate Limit (`RATE_LIMIT_MAX=50`)

| Metric | Result |
|---|---:|
| Concurrent Requests | `120` |
| Allowed | `50` |
| Rate-Limited (`-32029`) | `70` |
| Other Errors | `0` |
| Pod Distribution | `{"gateway-1":40,"gateway-3":40,"gateway-2":40}` |
| Latency p50 / p95 / p99 (ms) | `242.12` / `522.76` / `537` |

## 2. Cross-Replica Approval Race (`deploy_preview`)

| Metric | Result |
|---|---:|
| Simultaneous Requests | `40` |
| Executed Winners | `1` (pod: `gateway-3`) |
| Rejected (`ALREADY_CONSUMED`) | `39` |
| Other Errors | `0` |
| Pod Distribution | `{"gateway-1":14,"gateway-2":13,"gateway-3":13}` |
| Latency p50 / p95 / p99 (ms) | `126.82` / `200.81` / `207.81` |

## 3. Live Chaos Failover (`SIGTERM gateway-2` + `SIGKILL gateway-3`)

| Metric | Result |
|---|---:|
| Duration (s) | `5.85` |
| Total Requests | `412` (`70.4` req/s) |
| Succeeded (`200`) | `412` |
| HTTP 5xx / Network Errors | `0` / `0` (`0%`) |
| Pod Distribution | `{"gateway-2":130,"gateway-1":146,"gateway-3":136}` |
| Latency p50 / p95 / p99 (ms) | `3.01` / `5.82` / `2006.93` |
| SHA-256 Audit Chain Post-Chaos | `ok=true`, entries=`113` |
