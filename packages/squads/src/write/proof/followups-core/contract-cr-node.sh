#!/bin/sh
if [ "$1" = /home/claude/code/opensquadron-wt/FOLLOWUPS-CORE/scripts/guards/check-frozen ]; then
  echo "Applying brief-authorized --label contract-cr to check-frozen only"
  exec /home/claude/.local/share/fnm/aliases/default/bin/node "$@" --label contract-cr
fi
exec /home/claude/.local/share/fnm/aliases/default/bin/node "$@"
