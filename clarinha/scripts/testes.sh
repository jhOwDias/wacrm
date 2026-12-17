#!/usr/bin/env sh
# Roda os testes de aceite com um PostgreSQL descartável em Docker, sem rede externa para a aplicação.
set -e
cd "$(dirname "$0")/.."
docker run -d --rm --name clarinha-teste-db -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=clarinha_test -p 127.0.0.1:55432:5432 postgres:16-alpine >/dev/null
trap 'docker stop clarinha-teste-db >/dev/null' EXIT
until docker exec clarinha-teste-db pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
sleep 1
CLARINHA_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55432/clarinha_test npm test
