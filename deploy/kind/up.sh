#!/usr/bin/env bash
set -euo pipefail

CLUSTER_NAME="${CLUSTER_NAME:-mcp-gateway}"
RELEASE_NAME="${RELEASE_NAME:-mcp-gw}"

if ! kind get clusters | grep -qx "$CLUSTER_NAME"; then
  kind create cluster --name "$CLUSTER_NAME" --config deploy/kind/cluster.yaml
fi

docker build -t mcp-gateway:ci ./gateway
kind load docker-image mcp-gateway:ci --name "$CLUSTER_NAME"

kubectl delete secret mcp-gateway-secrets --ignore-not-found
kubectl create secret generic mcp-gateway-secrets \
  --from-literal=READONLY_TOKEN="demo-readonly-token-change-me" \
  --from-literal=ADMIN_TOKEN="demo-admin-token-change-me" \
  --from-literal=OPERATOR_SECRET="demo-operator-secret-change-me" \
  --from-literal=POSTGRES_PASSWORD="mcp_gateway_dev" \
  --from-literal=REDIS_URL="redis://${RELEASE_NAME}-mcp-gateway-redis:6379" \
  --from-literal=DATABASE_URL="postgresql://mcp:mcp_gateway_dev@${RELEASE_NAME}-mcp-gateway-postgres:5432/mcp_gateway"

helm upgrade --install "$RELEASE_NAME" ./charts/mcp-gateway \
  -f ./charts/mcp-gateway/values-kind.yaml \
  --wait --timeout 180s

kubectl rollout status "deployment/${RELEASE_NAME}-mcp-gateway" --timeout=120s
kubectl get pods -o wide
