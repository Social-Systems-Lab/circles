#!/usr/bin/env bash
# Run only after approval on the dedicated encrypted recovery VM.
set +x
set -euo pipefail
umask 077
if [[ "$#" -ne 3 || "$EUID" -ne 0 || ! "$1" =~ ^kamooni-recovery-[a-z0-9-]{3,42}$ ||
      ! "$2" =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ||
      ! "$3" =~ ^[a-f0-9]{64}$ ]]; then
    printf '%s\n' 'Require the approved recovery hostname, server UUID and full snapshot ID.' >&2
    exit 1
fi
[[ "$(hostname -s)" == "$1" && "$(tr '[:upper:]' '[:lower:]' </sys/class/dmi/id/product_uuid)" == "$2" ]] ||
    { printf '%s\n' 'This is not the approved recovery VM.' >&2; exit 1; }

receiver_dir="/run/kamooni-recovery-${3:0:16}"
mkdir -m 700 -- "$receiver_dir"
openssl req -x509 -newkey rsa:3072 -nodes -days 1 -subj "/CN=$1" \
    -keyout "$receiver_dir/receiver.key" -out "$receiver_dir/receiver.crt" >/dev/null 2>&1
chmod 600 "$receiver_dir"/receiver.{key,crt}
printf 'Receiver directory: %s\n' "$receiver_dir"
openssl x509 -in "$receiver_dir/receiver.crt" -noout -sha256 -fingerprint
