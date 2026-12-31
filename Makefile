BLOOD ?= blood
BINARY ?= dist/bank-api
BLOOD_TARGET ?=
WRANGLER ?= npx --yes wrangler@4.177.0

.PHONY: check test build run docker-build up down logs worker-dev worker-deploy worker-deploy-temp worker-schema

check:
	$(BLOOD) check

test:
	$(BLOOD) test

build:
	$(BLOOD) build bank_api.main --release $(if $(BLOOD_TARGET),--target $(BLOOD_TARGET)) -o $(BINARY)

run: build
	$(BLOOD) run

docker-build: build
	docker compose build

up: docker-build
	docker compose up -d

down:
	docker compose down

logs:
	docker compose logs -f api

worker-dev:
	cd worker && $(WRANGLER) dev --port 8787 --ip 127.0.0.1

worker-deploy:
	cd worker && $(WRANGLER) deploy

worker-deploy-temp:
	cd worker && WRANGLER_HIDE_BANNER=true $(WRANGLER) deploy --temporary

worker-schema:
	cd worker && $(WRANGLER) d1 execute bank-api-db --file schema.sql --remote
