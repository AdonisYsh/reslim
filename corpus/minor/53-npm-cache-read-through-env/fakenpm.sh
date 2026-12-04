#!/bin/sh
mkdir -p "$HOME/.npm/_cacache" && head -c 3000000 /dev/zero > "$HOME/.npm/_cacache/blob" && echo "$@" > "$HOME/.npm/_cacache/index"
