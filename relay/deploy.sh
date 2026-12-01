#!/bin/sh
# Installs (or updates) aries-relay on a Linux server over SSH and starts
# it on port 8443:  relay/deploy.sh root@1.2.3.4 [-i key.pem]
# Open TCP 8443 in the server's firewall, then set the relay in Aries:
# Settings → Relay server → 1.2.3.4:8443.
#
# The same service is the push gateway (/push, docs/push.md): it sends the
# computer's notifications to Apple for the paired iPhones. For that, give
# the server the app's APNs key once (Apple Developer → Keys: the .p8 file,
# its key id, and the team id); this script does not copy it:
#   scp AuthKey_ABC123DEFG.p8 root@1.2.3.4:/etc/aries-relay-apns.p8
#   ssh root@1.2.3.4 'chmod 600 /etc/aries-relay-apns.p8
#     printf "APNS_KEY_ID=ABC123DEFG\nAPNS_TEAM_ID=TEAM123456\n" > /etc/aries-relay.env
#     systemctl restart aries-relay'
# (APNS_TOPIC=<bundle id> in that file too, when it is not dev.sophon.app.)
# Without them the relay works as before and pushes are answered
# NotConfigured. The service reads the .p8 as a systemd credential (see
# aries-relay.service); run by hand, set APNS_KEY_FILE to its path.
# Issues reported from Aries without a GitHub account (/feedback) are filed
# with a token of the relay's: a fine-grained token with Issues: write on
# caoxing9/aries alone (best under a bot account), once:
#   ssh root@1.2.3.4 'echo FEEDBACK_GITHUB_TOKEN=github_pat_... >> /etc/aries-relay.env
#     chmod 600 /etc/aries-relay.env; systemctl restart aries-relay'
# Without it reports are answered NotConfigured and the app offers GitHub.
# The gateway's own key is /var/lib/aries-relay/push.key, made on the first
# start: keep it when moving the server, computers refuse a gateway whose
# key changed.
set -eu
cd "$(dirname "$0")"
[ $# -ge 1 ] || { echo "usage: $0 user@host [ssh options]" >&2; exit 1; }
HOST=$1; shift
[ -x dist/aries-relay ] || ./build-linux.sh
stage=$(ssh "$@" "$HOST" 'mktemp -d /tmp/aries-relay.XXXXXXXXXX')
case "$stage" in
  /tmp/aries-relay.??????????) ;;
  *) echo "Unexpected staging directory" >&2; exit 1 ;;
esac
case "${stage#/tmp/aries-relay.}" in *[!a-zA-Z0-9]*) exit 1 ;; esac
scp "$@" dist/aries-relay aries-relay.service "$HOST:$stage/"
ssh "$@" "$HOST" "cd '$stage' && sh -se" <<'INSTALL'
  trap 'rm -f aries-relay aries-relay.service; rmdir "$PWD"' EXIT
  sudo install -m 755 aries-relay /usr/local/bin/aries-relay
  sudo install -m 644 aries-relay.service /etc/systemd/system/aries-relay.service
  # The unit loads the APNs key as a credential: empty until one is given.
  [ -e /etc/aries-relay-apns.p8 ] || sudo install -m 600 /dev/null /etc/aries-relay-apns.p8
  sudo systemctl daemon-reload
  sudo systemctl enable aries-relay
  sudo systemctl restart aries-relay
  sleep 1; systemctl --no-pager --lines=3 status aries-relay
INSTALL
