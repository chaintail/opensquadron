#!/usr/bin/env bash
# Swap /etc/cloudflared/config.yml for a validated file without an outage.
# A second connector of the same tunnel runs from the new file while the main
# cloudflared.service restarts (its stop waits up to the 30 s grace period),
# then the second connector stops. Needs passwordless sudo.
# Usage: handover.sh <new-config.yml> <backup-path> <monitor-hostname>
set -u
NEW=${1:?new config}; BAK=${2:?backup path}; MONHOST=${3:?monitor hostname}
LIVE=/etc/cloudflared/config.yml
ready() { curl -s -m 2 "http://127.0.0.1:$1/ready" | python3 -c "import sys,json;print(json.load(sys.stdin).get('readyConnections',0))" 2>/dev/null || echo 0; }
sudo -n cloudflared tunnel --config "$NEW" ingress validate || exit 1
sudo -n test -e "$BAK" && { echo "backup path exists, abort"; exit 1; }
sudo -n cp -p "$LIVE" "$BAK" && sudo -n cmp "$LIVE" "$BAK" || exit 1
sudo -n install -m 644 -o root -g root "$NEW" "$LIVE" || exit 1
( end=$((SECONDS+100)); while [ $SECONDS -lt $end ]; do printf '%s %s\n' "$(date +%T)" "$(curl -s -o /dev/null -m 4 -w '%{http_code}' "https://$MONHOST/")"; sleep 0.5; done > monitor.txt ) &
MON=$!
sudo -n systemd-run --unit=cloudflared-handover --collect /usr/local/bin/cloudflared --config "$LIVE" tunnel --no-autoupdate --metrics 127.0.0.1:27462 --grace-period 3s run >/dev/null 2>&1
n=0; for i in $(seq 1 40); do n=$(ready 27462); [ "$n" -ge 4 ] && break; sleep 1; done
if [ "$n" -lt 1 ]; then
  echo "second connector not ready: restoring $BAK, main service untouched"
  sudo -n systemctl stop cloudflared-handover; sudo -n cp -p "$BAK" "$LIVE"; wait $MON; exit 1
fi
sudo -n systemctl restart cloudflared
m=0; for i in $(seq 1 60); do m=$(ready 20241); [ "$m" -ge 4 ] && break; sleep 1; done
echo "main readyConnections=$m"
sudo -n systemctl stop cloudflared-handover
wait $MON
awk '{print $2}' monitor.txt | sort | uniq -c
