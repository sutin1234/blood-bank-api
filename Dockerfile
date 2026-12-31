# syntax=docker/dockerfile:1
#
# The Blood compiler is distributed as a toolchain executable, not as a base image,
# so the Linux server binary is built on the host first and copied into a minimal
# Ubuntu runtime with the same glibc generation:
#
#   make docker-build      # blood build bank_api.main --release -o dist/bank-api, then docker compose build
#
# or directly:
#
#   blood build bank_api.main --release -o dist/bank-api
#   docker compose build
#
# On hosts whose default Blood target is not Linux x86-64, pass `--target linux-x64`
# (or `linux-arm64` together with the matching runtime base image).

FROM ubuntu:24.04 AS runtime

ARG APP_UID=10001
ENV DEBIAN_FRONTEND=noninteractive

RUN useradd --system --uid "${APP_UID}" --home-dir /app --shell /usr/sbin/nologin bank \
    && mkdir -p /app /data \
    && chown -R bank:bank /app /data

WORKDIR /app
COPY --chmod=0755 dist/bank-api /app/bank-api

ENV BANK_API_HOST=0.0.0.0 \
    BANK_API_PORT=8080 \
    BANK_DB_PATH=/data/bank.db

USER bank
EXPOSE 8080
VOLUME ["/data"]

# No curl in the minimal runtime: probe /health with bash's /dev/tcp.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${BANK_API_PORT} && printf 'GET /health HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 && grep -q '200' <&3"]

ENTRYPOINT ["/app/bank-api"]
