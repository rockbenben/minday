#!/bin/sh
set -e

if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  DATA_PATH="${DATA_DIR:-/app/data}"
  mkdir -p "${DATA_PATH}"
  chown -R "${PUID}:${PGID}" "${DATA_PATH}"
  exec gosu "${PUID}:${PGID}" "$@"
fi

exec "$@"
