#!/usr/bin/env bash
# Print "<hostname> <http status>" for each hostname given, over HTTPS, no redirects followed.
# 000 means no HTTP answer (DNS, TLS or connect failure).
set -u
for host in "$@"; do
  code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "https://${host}/") || true
  printf '%s %s\n' "$host" "${code:-000}"
done
