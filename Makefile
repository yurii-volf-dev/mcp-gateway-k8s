.PHONY: up down loadtest test kind-up kind-down helm-lint

up:
	docker compose up -d --build

down:
	docker compose down -v

loadtest:
	node loadtest/run-local-suite.mjs

test:
	npm --prefix gateway test

helm-lint:
	helm lint charts/mcp-gateway
	helm template mcp-gw charts/mcp-gateway -f charts/mcp-gateway/values-kind.yaml > /dev/null

kind-up:
	bash deploy/kind/up.sh

kind-down:
	kind delete cluster --name mcp-gateway
