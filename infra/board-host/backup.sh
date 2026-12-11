#!/bin/bash
set -euo pipefail
umask 077
install -d -m 0700 /var/backups/sortie-board
work=$(mktemp -d /var/backups/sortie-board/.pending.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
docker exec sortie-board-postgres pg_dump -U sortie_board -Fc sortie_board > "$work/board.dump"
docker exec sortie-board-postgres pg_dump -U sortie_board -Fc sortie_coordinator > "$work/coordinator.dump"
tar -czf "$work/archive.tar.gz" -C "$work" board.dump coordinator.dump -C /var/lib/sortie-board blobs
target="/var/backups/sortie-board/board-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age"
age -R /etc/sortie-board/backup.recipient -o "$work/encrypted" "$work/archive.tar.gz"
mv "$work/encrypted" "$target"
printf '%s\n' "$target"
