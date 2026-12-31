#!/bin/sh
# Sulla Desktop · https://sulladesktop.com
# Copyright (c) 2025-2026 Praxeic Inc.
# SPDX-License-Identifier: GPL-2.0-or-later
# "Sulla" is a trademark. See TRADEMARK.md.

set -eu

corepack_bin=${SULLA_YARN_COREPACK_BIN:-/usr/local/libexec/sulla-corepack}
invoked_as=${0##*/}

# Preserve normal Corepack operations, but route Corepack's Yarn aliases
# through the same cache lifecycle as the `yarn` and `yarnpkg` shims.
if [ "$invoked_as" = corepack ]; then
  case "${1:-}" in
    yarn|yarnpkg) shift ;;
    *) exec "$corepack_bin" "$@" ;;
  esac
fi

cache_folder=${YARN_CACHE_FOLDER:-/tmp/.cache/yarn}
cache_folder=$(realpath -m -- "$cache_folder")
case "$cache_folder" in
  /tmp/.cache/yarn|/tmp/sulla-yarn-cache-wrapper-test-*/yarn) ;;
  *) echo 'Refusing to clear a Yarn cache outside the container-local temporary directory.' >&2; exit 64 ;;
esac

# Each call gets its own cache directory under the base folder and removes it
# on return. Calls never share a cache, so no lock is needed and a long-running
# command (yarn dev, a watcher) never blocks another yarn command.
# The directory is built as `.new.*`, stamped with this wrapper's PID and
# process start time (so a reused PID is not mistaken for this call) and only
# then renamed to `call.*`, so the sweep never sees an unowned call cache.
staging=
call_cache=
cleanup() { for dir in "$staging" "$call_cache"; do [ -z "$dir" ] || rm -rf -- "$dir"; done; }
trap cleanup EXIT
mkdir -p -- "$cache_folder"
staging=$(mktemp -d -- "$cache_folder/.new.XXXXXX")
start_time=$(awk '{ sub(/.*\) /, ""); print $20 }' "/proc/$$/stat" 2>/dev/null || true)
printf '%s %s\n' "$$" "$start_time" > "$staging/.sulla-yarn-pid"
call_cache="$cache_folder/call.${staging##*/.new.}"
mv -- "$staging" "$call_cache"
staging=

# A stopped container or a killed call never runs its EXIT trap; remove the
# caches those calls left behind. Caches of live calls are kept.
sweep_bin=${SULLA_YARN_CACHE_SWEEP_BIN:-/usr/local/libexec/sulla-yarn-cache-sweep}
[ ! -x "$sweep_bin" ] || "$sweep_bin" "$cache_folder" || true
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

version=$("$corepack_bin" yarn --version)
status=0
case "$version" in
  1.*)
    # Yarn Classic reads --mutex from argv; YARN_MUTEX/.yarnrc are not used by
    # its CLI. Keep its cache and file lock private to this call.
    YARN_CACHE_FOLDER=$call_cache "$corepack_bin" yarn --cache-folder "$call_cache" --mutex "file:$call_cache/.sulla-yarn-mutex" "$@" || status=$?
    ;;
  *)
    # Other Yarn generations get no Classic flags; their cacheFolder setting
    # still reads YARN_CACHE_FOLDER, so the cache stays private to this call.
    YARN_CACHE_FOLDER=$call_cache "$corepack_bin" yarn "$@" || status=$?
    ;;
esac
exit "$status"
