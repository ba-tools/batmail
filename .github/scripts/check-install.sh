#!/usr/bin/env bash
# Checks a running install: the app answers, signs in with the access key from
# the env file, and reads the mailbox. `docker compose up --wait` has already
# waited for the worker. Used by CI and the release workflow.
#
#   check-install.sh <app address> <env file>
set -euo pipefail
url="$1"
env_file="$2"
jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT

for attempt in $(seq 1 90); do
  curl -fs "$url/api/health/live" >/dev/null && break
  sleep 2
done
curl -fs "$url/api/health/live" >/dev/null

key=$(grep '^ACCESS_KEY=' "$env_file" | cut -d= -f2-)
echo "::add-mask::$key"
curl -fs -o /dev/null -c "$jar" "$url/sign-in"
csrf=$(awk '$6 == "batmail_csrf" { print $7 }' "$jar")
status=$(curl -s -o /dev/null -w '%{http_code}' -b "$jar" -c "$jar" -X POST \
  -H 'content-type: application/json' -H "origin: $url" -H "x-csrf-token: $csrf" \
  --data "{\"accessKey\":\"$key\"}" "$url/api/session")
test "$status" = 204
test "$(curl -s -o /dev/null -w '%{http_code}' -b "$jar" "$url/api/session")" = 200
test "$(curl -s -o /dev/null -w '%{http_code}' -b "$jar" "$url/api/mailbox/summary")" = 200
echo "Install answers, signs in and lists the mailbox."
