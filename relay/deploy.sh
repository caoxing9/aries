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
# (APNS_TOPIC=<bundle id> in that file too, when it is not dev.sophon.app,
# and APNS_TOPICS=<other ids>, when they are not dev.aries.app.)
# Without them the relay works as before and pushes are answered
# NotConfigured. The service reads the .p8 as a systemd credential (see
# aries-relay.service); run by hand, set APNS_KEY_FILE to its path.
# Issues reported from Aries without a GitHub account (/feedback) are filed
# as a GitHub App (shown as <app name>[bot]) installed on caoxing9/aries
# alone with Issues: Read and write. Give the server its private key and id
# once:
#   scp aries-feedback.*.private-key.pem root@1.2.3.4:/etc/aries-relay-github-app.pem
#   ssh root@1.2.3.4 'chmod 600 /etc/aries-relay-github-app.pem
#     echo FEEDBACK_GITHUB_APP_ID=123456 >> /etc/aries-relay.env
#     chmod 600 /etc/aries-relay.env; systemctl restart aries-relay'
# Or, without an app, a fine-grained token with Issues: write on the
# repository alone, filing as its account: FEEDBACK_GITHUB_TOKEN=github_pat_...
# in /etc/aries-relay.env. With neither, reports are answered NotConfigured
# and the app offers GitHub.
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
  # Once, on a server set up when the relay was sophon-relay (before
  # 0.2.110): its keys, settings, state (the gateway's key, the TLS
  # certificate) and certificate renewal move to the new names. To be
  # deleted once no server has the old ones.
  if [ -e /etc/systemd/system/sophon-relay.service ]; then
    renew=$(systemctl is-enabled sophon-relay-cert.timer 2>/dev/null || true)
    sudo systemctl disable --now sophon-relay sophon-relay-cert.timer 2>/dev/null || true
    for pair in /etc/sophon-relay-apns.p8:/etc/aries-relay-apns.p8 /etc/sophon-relay.env:/etc/aries-relay.env \
      /etc/sophon-relay:/etc/aries-relay /var/lib/private/sophon-relay:/var/lib/private/aries-relay \
      /etc/ssh/sshd_config.d/10-sophon-keys-only.conf:/etc/ssh/sshd_config.d/10-aries-keys-only.conf; do
      from=${pair%%:*}; to=${pair#*:}
      if [ -e "$from" ] && [ ! -e "$to" ]; then sudo mv "$from" "$to"; fi
    done
    # Not DynamicUser's private folder: the state folder itself.
    if [ -d /var/lib/sophon-relay ] && [ ! -L /var/lib/sophon-relay ] && [ ! -e /var/lib/aries-relay ]; then
      sudo mv /var/lib/sophon-relay /var/lib/aries-relay
    fi
    sudo rm -f /var/lib/sophon-relay
    [ -e /etc/aries-relay.env ] && sudo sed -i 's#sophon-relay#aries-relay#g; s#caoxing9/sophon#caoxing9/aries#g' /etc/aries-relay.env
    for unit in cert-deploy cert; do
      if [ -e /usr/local/sbin/sophon-relay-$unit ]; then
        sudo sed 's#sophon-relay#aries-relay#g' /usr/local/sbin/sophon-relay-$unit | sudo tee /usr/local/sbin/aries-relay-$unit >/dev/null
        sudo chmod 755 /usr/local/sbin/aries-relay-$unit
        sudo rm -f /usr/local/sbin/sophon-relay-$unit
      fi
    done
    for unit in cert.service cert.timer; do
      if [ -e /etc/systemd/system/sophon-relay-$unit ]; then
        sudo sed 's#sophon-relay#aries-relay#g' /etc/systemd/system/sophon-relay-$unit | sudo tee /etc/systemd/system/aries-relay-$unit >/dev/null
        sudo rm -f /etc/systemd/system/sophon-relay-$unit
      fi
    done
    sudo rm -f /etc/systemd/system/sophon-relay.service /usr/local/bin/sophon-relay
    sudo systemctl daemon-reload
    [ "$renew" = enabled ] && sudo systemctl enable --now aries-relay-cert.timer
    if [ -e /etc/ssh/sshd_config.d/10-aries-keys-only.conf ]; then
      sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd 2>/dev/null || true
    fi
  fi
  sudo install -m 755 aries-relay /usr/local/bin/aries-relay
  sudo install -m 644 aries-relay.service /etc/systemd/system/aries-relay.service
  # The unit loads the APNs and GitHub App keys as credentials: empty until given.
  [ -e /etc/aries-relay-apns.p8 ] || sudo install -m 600 /dev/null /etc/aries-relay-apns.p8
  [ -e /etc/aries-relay-github-app.pem ] || sudo install -m 600 /dev/null /etc/aries-relay-github-app.pem
  sudo systemctl daemon-reload
  sudo systemctl enable aries-relay
  sudo systemctl restart aries-relay
  sleep 1; systemctl --no-pager --lines=3 status aries-relay
INSTALL
