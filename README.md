# MCP Gateway Distributed (Kubernetes + Redis 7 + PostgreSQL 16)

[![CI](https://github.com/yurii-volf-dev/mcp-gateway-k8s/actions/workflows/ci.yml/badge.svg)](https://github.com/yurii-volf-dev/mcp-gateway-k8s/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-24%20ESM-339933?logo=nodedotjs&logoColor=white)](gateway/package.json)
[![Helm](https://img.shields.io/badge/Helm-v3-0F1689?logo=helm&logoColor=white)](charts/mcp-gateway/Chart.yaml)
[![Redis](https://img.shields.io/badge/Redis-7%20Lua-DC382D?logo=redis&logoColor=white)](gateway/src/stores/redis.ts)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](gateway/src/stores/postgres.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Horizontal-scaling companion to [`mcp-enterprise-gateway`](https://github.com/yurii-volf-dev/mcp-enterprise-gateway) (whose standalone `0`-runtime-dependency core stays untouched). Moves every piece of mutable gateway state out of process memory so **3+ replicas behind Nginx or Kubernetes preserve exact cluster-wide security guarantees**:

- **Atomic sliding-window rate limits** in **Redis 7** (single Lua sorted-set script — zero drift across pods).
- **Shared `Mcp-Session-Id` state** in **Redis 7** (sessions survive pod switching & restarts).
- **Single-use SHA-256 payload-bound approvals** in **PostgreSQL 16** (`UPDATE ... WHERE status='approved' AND ... RETURNING *`).
- **Tamper-evident SHA-256 hash-chained audit logs** serialized across pods with `pg_advisory_xact_lock`.
- **Helm v3 chart** (`Deployment`, `Service`, `Ingress`, `HPA`, `PDB`, `NetworkPolicy`, `ConfigMap`, optional demo Redis/Postgres StatefulSets) validated with `helm lint`, `kubeconform`, and live **`kind` + `k6`** in GitHub Actions CI.

---

## Architecture

```mermaid
flowchart LR
    C["AI Agents / k6 Load"] --> LB["Ingress / Nginx LB<br/>(Round-Robin + Retry)"]
    LB --> P1["Gateway Pod 1<br/>(SIGTERM Drain)"]
    LB --> P2["Gateway Pod 2<br/>(SIGTERM Drain)"]
    LB --> P3["Gateway Pod 3<br/>(SIGTERM Drain)"]
    P1 & P2 & P3 --> R["Redis 7<br/>(Lua Rate Limit + Sessions)"]
    P1 & P2 & P3 --> PG["PostgreSQL 16<br/>(Atomic Approvals +<br/>Advisory-Locked Audit Chain)"]
    P1 & P2 & P3 --> PM["Prometheus /metrics<br/>+ Grafana Dashboard"]
```

---

## Distributed Risks & Controls

| Risk | Control Implemented | Source |
|---|---|---|
| **Rate-limit multiplication (`N × replicas`)** | Redis Lua script executes `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, and `PEXPIRE` atomically so 3+ pods enforce exact ceiling `N`. | [`gateway/src/stores/redis.ts`](gateway/src/stores/redis.ts) |
| **Double execution of 1 operator approval** | PostgreSQL executes conditional `UPDATE mcp_approvals SET status='consumed' ... WHERE status='approved' AND payload_hash=$5 RETURNING *`; strictly 1 pod wins. | [`gateway/src/stores/postgres.ts`](gateway/src/stores/postgres.ts) |
| **Session loss on pod restart / switch** | `Mcp-Session-Id` lives in Redis with sliding TTL (`PEXPIRE`), verified across pods on every JSON-RPC call. | [`gateway/src/stores/redis.ts`](gateway/src/stores/redis.ts) |
| **Forked audit hash chains under concurrency** | Transaction-scoped `pg_advisory_xact_lock(772401)` serializes `prev_hash -> entry_hash` appends; verified via `GET /audit/verify`. | [`gateway/src/stores/postgres.ts`](gateway/src/stores/postgres.ts) |
| **Dropped connections during rolling updates** | `SIGTERM` flips `/readyz` to `503` immediately, `preStop: sleep 5` lets Service endpoints drain, then in-flight requests finish before pools close. | [`gateway/src/server.ts`](gateway/src/server.ts), [`charts/mcp-gateway/templates/deployment.yaml`](charts/mcp-gateway/templates/deployment.yaml) |
| **Secrets leaked in manifests** | Helm chart references `existingSecret` via `secretKeyRef` only; zero hardcoded tokens or DB URLs in `values.yaml`. | [`charts/mcp-gateway/values.yaml`](charts/mcp-gateway/values.yaml) |

---

## Quickstart

### Option A: 3-Replica Docker Compose Cluster (~20 seconds)

```bash
make up          # Redis 7 + PostgreSQL 16 + gateway-1/2/3 + nginx (127.0.0.1:8090)
make loadtest    # Runs rate-limit, approval-race & live SIGTERM/SIGKILL chaos suite
make down
```

### Option B: Local Kubernetes (`kind` + Helm v3)

```bash
make kind-up     # Creates 3-node kind cluster, builds/loads image, installs Helm chart
kubectl port-forward svc/mcp-gw-mcp-gateway 8090:80
k6 run -e BASE_URL=http://127.0.0.1:8090 loadtest/ratelimit.js
k6 run -e BASE_URL=http://127.0.0.1:8090 loadtest/approval-race.js
make kind-down
```

### Option C: Store Contract Tests (In-Memory + Live Redis/PG)

```bash
npm --prefix gateway install
npm --prefix gateway run typecheck
npm --prefix gateway test
# Add REDIS_URL and DATABASE_URL to also run the live Redis 7 + PostgreSQL 16 contract suite.
```

---

## Measured Local 3-Replica Benchmark (`2026-12-28`)

Copied verbatim from [`docs/benchmark_2026-12-28.md`](docs/benchmark_2026-12-28.md) (generated directly by the run below):

- **Command:** `node loadtest/run-local-suite.mjs`
- **Runtime:** Node `v24.22.1`, `Linux 6.6.87.1-microsoft-standard-WSL2 x64`, `12` vCPU
- **Topology:** 3 gateway replicas (`node:24-alpine`) + Nginx + Redis 7 + PostgreSQL 16 (Docker Compose)

### 1. Cluster-Wide Rate Limit (`RATE_LIMIT_MAX=50`)

| Metric | Result |
|---|---:|
| Concurrent Requests | `120` |
| Allowed | `50` |
| Rate-Limited (`-32029`) | `70` |
| Other Errors | `0` |
| Pod Distribution | `{"gateway-1":40,"gateway-3":40,"gateway-2":40}` |
| Latency p50 / p95 / p99 (ms) | `242.12` / `522.76` / `537` |

### 2. Cross-Replica Approval Race (`deploy_preview`)

| Metric | Result |
|---|---:|
| Simultaneous Requests | `40` |
| Executed Winners | `1` (pod: `gateway-3`) |
| Rejected (`ALREADY_CONSUMED`) | `39` |
| Other Errors | `0` |
| Pod Distribution | `{"gateway-1":14,"gateway-2":13,"gateway-3":13}` |
| Latency p50 / p95 / p99 (ms) | `126.82` / `200.81` / `207.81` |

### 3. Live Chaos Failover (`SIGTERM gateway-2` + `SIGKILL gateway-3`)

| Metric | Result |
|---|---:|
| Duration (s) | `5.85` |
| Total Requests | `412` (`70.4` req/s) |
| Succeeded (`200`) | `412` |
| HTTP 5xx / Network Errors | `0` / `0` (`0%`) |
| Pod Distribution | `{"gateway-2":130,"gateway-1":146,"gateway-3":136}` |
| Latency p50 / p95 / p99 (ms) | `3.01` / `5.82` / `2006.93` |
| SHA-256 Audit Chain Post-Chaos | `ok=true`, entries=`113` |

*(The `2006.93` ms p99 tail reflects Nginx's `proxy_connect_timeout 2s` retrying an active request onto a surviving pod immediately after `SIGKILL` severed `gateway-3`.)*

---

## Verified Local Contract Tests (`2026-12-28`)

- `npm --prefix gateway run typecheck`: passed (`0` errors, strict TypeScript 5.8 + `noUncheckedIndexedAccess`).
- `REDIS_URL=... DATABASE_URL=... npm --prefix gateway test`: **`9/9` passed** across 3 suites (`HTTP Streamable MCP Flow`, `In-Memory Contract Suite`, and `Distributed Redis 7 + PostgreSQL 16 Contract Suite`).

## Production Hardening Next Steps

- Replace single-instance demo Redis and PostgreSQL StatefulSets with managed HA deployments (multi-AZ failover, TLS, automated backups).
- Swap static Kubernetes Secrets for External Secrets Operator / Vault / cloud KMS with short-lived rotation and per-operator SSO/OIDC identity.
- Pin container image digests, enable cosign/SBOM verification, and tune `NetworkPolicy` CIDR rules to your cluster's ingress controller and managed DB subnets.
- **Security status:** Internally reviewed reference architecture; not intended to run unmodified against untrusted public traffic without the hardening above.

---

Built by **Yurii Volf** · [yuriivolf.dev](https://yuriivolf.dev) · [yurii.volf.dev@gmail.com](mailto:yurii.volf.dev@gmail.com)
