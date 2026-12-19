#!/usr/bin/env bash
set -euo pipefail
# User command. Implementation/status/remaining Yesterday work: scripts/README.md
# Full decisions: docs/redwell-web-update-plan.md. No production in --prepare-only.
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec node "$script_dir/internal/update-game.mjs" "$@"
