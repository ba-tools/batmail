#!/bin/sh
# ClamAV for batmail. The image's own /init starts clamd in the
# background and then waits on `tail -f /dev/null`, so a clamd that dies
# leaves a running container that only the health check notices, and
# Compose never restarts it. Here clamd is the container's main process:
# if it dies the container exits and `restart: unless-stopped` brings it
# back. freshclam keeps the signatures current alongside it, as in /init.
set -eu

install -d -g clamav -m 775 -o clamav /run/clamav
chown -R clamav:clamav /var/lib/clamav
mkdir -p /run/lock
ln -f -s /run/lock /var/lock

# The first start downloads the virus database; clamd refuses to start
# without one (the health check's start period covers this).
if [ ! -f /var/lib/clamav/main.cvd ] && [ ! -f /var/lib/clamav/main.cld ]; then
  echo "Downloading the virus database"
  sed -e 's|^\(TestDatabases \)|#\1|' \
      -e '$a TestDatabases no' \
      -e 's|^\(NotifyClamd \)|#\1|' \
      /etc/clamav/freshclam.conf > /tmp/freshclam-initial.conf
  freshclam --foreground --stdout --config-file=/tmp/freshclam-initial.conf
  rm -f /tmp/freshclam-initial.conf
fi

freshclam --checks="${FRESHCLAM_CHECKS:-1}" --daemon --foreground --stdout --user=clamav &

rm -f /run/clamav/clamd.sock /tmp/clamd.sock
exec clamd --foreground
