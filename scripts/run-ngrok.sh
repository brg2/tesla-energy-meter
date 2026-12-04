#!/bin/sh
set -eu

if ! command -v ngrok >/dev/null 2>&1; then
  printf '%s\n' 'Install the ngrok agent on your Mac Studio and connect it to your ngrok account.' >&2
  exit 1
fi

if [ "$#" -gt 1 ]; then
  printf '%s\n' 'Usage: ./scripts/run-ngrok.sh [https://your-ngrok-domain]' >&2
  exit 2
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
origin=${1:-${TESLA_METER_NGROK_URL:-}}
set -- http https://api.teslemetry.com --upstream-tls-verify --inspect=false \
  --traffic-policy-file "$script_dir/../ngrok/traffic-policy.yml"
if [ -n "$origin" ]; then
  set -- "$@" --url "$origin"
fi

exec ngrok "$@"
