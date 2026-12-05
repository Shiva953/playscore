#!/bin/bash
# Roll a new score-node binary out to running replicas, one at a time (each restarts in seconds and
# resumes from its own disk; the app reads from the primary meanwhile).
#   deploy/replica/update.sh <binary-url> <host> [host…]      (hosts: 1-2-3-4.sslip.io)
# Get a binary URL from deploy/replica/build.sh.
set -euo pipefail
URL=$1
shift
for HOST in "$@"; do
  echo "== $HOST"
  ssh -i ~/.ssh/score_replica -o StrictHostKeyChecking=accept-new "ubuntu@$HOST" \
    "sudo curl -fsSL '$URL' -o /usr/local/bin/score-node.new && sudo chmod 755 /usr/local/bin/score-node.new && sudo mv /usr/local/bin/score-node.new /usr/local/bin/score-node && sudo systemctl restart score-replica"
  for _ in $(seq 1 60); do
    curl -fsS "https://$HOST/v1/replica/status" 2>/dev/null | grep -q '"serving":true' && { echo "   serving"; break; }
    sleep 2
  done
done
