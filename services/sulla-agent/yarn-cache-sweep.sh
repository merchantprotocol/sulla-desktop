#!/bin/sh
# Sulla Desktop · https://sulladesktop.com
# Copyright (c) 2025-2026 Praxeic Inc.
# SPDX-License-Identifier: GPL-2.0-or-later
# "Sulla" is a trademark. See TRADEMARK.md.

# Removes per-call Yarn caches whose wrapper can no longer clean up after
# itself: the container was stopped or killed, or the call timed out and was
# SIGKILLed, so the wrapper's EXIT trap never ran.
#
#   sulla-yarn-cache-sweep          remove caches whose owning wrapper is gone
#   sulla-yarn-cache-sweep --all    remove every per-call cache (container boot
#                                   or right before the container stops)
#
# The wrapper builds each cache as `.new.XXXXXX`, writes its PID into it, then
# renames it to `call.XXXXXX`, so every `call.*` directory names its owner.

set -eu

mode=dead
if [ "${1:-}" = --all ]; then mode=all; shift; fi

cache_folder=${1:-${YARN_CACHE_FOLDER:-/tmp/.cache/yarn}}
cache_folder=$(realpath -m -- "$cache_folder")
case "$cache_folder" in
  /tmp/.cache/yarn|/tmp/sulla-yarn-cache-wrapper-test-*/yarn) ;;
  *) echo 'Refusing to clear a Yarn cache outside the container-local temporary directory.' >&2; exit 64 ;;
esac
[ -d "$cache_folder" ] || exit 0

# The PID file holds "<pid> <start time>". A recorded start time that no longer
# matches /proc means the PID was reused by an unrelated process.
owner_alive() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  if [ -r "/proc/$1/stat" ]; then
    [ -z "$2" ] && return 0
    [ "$(awk '{ sub(/.*\) /, ""); print $20 }' "/proc/$1/stat" 2>/dev/null)" = "$2" ]
    return
  fi
  # kill -0 covers systems without /proc.
  kill -0 "$1" 2>/dev/null
}

for dir in "$cache_folder"/call.*; do
  [ -d "$dir" ] && [ ! -L "$dir" ] || continue
  if [ "$mode" = dead ]; then
    pid= start=
    [ ! -r "$dir/.sulla-yarn-pid" ] || read -r pid start < "$dir/.sulla-yarn-pid" || true
    owner_alive "$pid" "$start" && continue
  fi
  rm -rf -- "$dir"
done

# A `.new.*` directory only exists for the moment between mktemp and rename;
# one a minute or two old (find rounds -mmin) belongs to a wrapper that was killed in between.
if [ "$mode" = all ]; then
  find "$cache_folder" -mindepth 1 -maxdepth 1 -type d -name '.new.*' -exec rm -rf -- {} +
else
  find "$cache_folder" -mindepth 1 -maxdepth 1 -type d -name '.new.*' -mmin +1 -exec rm -rf -- {} +
fi
