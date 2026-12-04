#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
support="$script_dir/../ChainCore/Tests/Support"
exec python3 "$support/check.py" swift "$@"
