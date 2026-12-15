#!/bin/sh
# install.sh             build the helper into ~/.local/share/cua-clipboard and add the filter to the CUA
#                        proxy (cua-context-profile)
# install.sh uninstall   remove both again
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
dest=${CUA_CLIPBOARD_HOME:-$HOME/.local/share/cua-clipboard}
proxy=${CUA_PROXY_HOME:-$HOME/.local/share/cua-proxy}
link=$proxy/filters.d/70-clipboard.mjs
case ${1:-install} in
  install)
    [ "$(uname)" = Darwin ] || { echo "cua-clipboard needs macOS" >&2; exit 1; }
    command -v swiftc >/dev/null || { echo "swiftc was not found; install the Xcode command line tools (xcode-select --install)" >&2; exit 1; }
    grep -q 'approved' "$proxy/proxy.mjs" 2>/dev/null || { echo "a cua-proxy with filter environments is needed at $proxy; install or update cua-context-profile first" >&2; exit 1; }
    mkdir -p "$dest"
    swiftc -O -o "$dest/clipboard-helper.new" "$here/clipboard-helper.swift"
    "$dest/clipboard-helper.new" --version >/dev/null
    mv -f "$dest/clipboard-helper.new" "$dest/clipboard-helper"
    cp "$here/cua-filter.mjs" "$dest/"
    ln -sf "$dest/cua-filter.mjs" "$link"
    echo "installed: $dest (used by sessions started from now on)"
    ;;
  uninstall)
    rm -f "$link"
    rm -rf "$dest" "$HOME/Library/Application Support/cua-clipboard"
    echo "removed: $dest"
    ;;
  *) echo "usage: install.sh [install | uninstall]" >&2; exit 64 ;;
esac
