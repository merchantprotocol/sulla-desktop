#!/bin/sh
# Sulla Desktop · https://sulladesktop.com
# Copyright (c) 2025-2026 Merchant Protocol LLC.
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

# The lock lives outside the cache because cleanup removes the cache directory.
# flock covers the whole call, including cleanup, so two yarn commands in one
# worker cannot race with each other's cache deletion.
exec /usr/bin/flock -x /tmp/.sulla-yarn-wrapper.lock /bin/sh -c '
set -eu
cache_folder=$1
corepack_bin=$2
shift 2

cleanup() { rm -rf -- "$cache_folder"; }
trap cleanup EXIT
trap "exit 129" HUP
trap "exit 130" INT
trap "exit 143" TERM

mkdir -p -- "$cache_folder"
version=$("$corepack_bin" yarn --version)
case "$version" in
  1.*)
    # Yarn Classic reads --mutex from argv; YARN_MUTEX/.yarnrc are not used by
    # its CLI. Keep its cache and file lock private to this worker container.
    "$corepack_bin" yarn --cache-folder "$cache_folder" --mutex "file:$cache_folder/.sulla-yarn-mutex" "$@"
    ;;
  *)
    # Other Yarn generations keep their own cache semantics. Remove only the
    # container-local Yarn Classic cache path when this process returns.
    "$corepack_bin" yarn "$@"
    ;;
esac
' sulla-yarn-cache-wrapper "$cache_folder" "$corepack_bin" "$@"
