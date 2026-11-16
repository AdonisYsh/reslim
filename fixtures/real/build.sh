#!/usr/bin/env bash
# build.sh: builds the two images of this directory and saves them as the real
# `docker save` archives that tests/real-archive.test.js reads.
#
#   bash fixtures/real/build.sh        (on NixOS: nix-shell --run 'bash fixtures/real/build.sh')
#
#   scratch.tar   scratch.Dockerfile: COPY and WORKDIR only, a .git directory in the context
#   run.tar       run.Dockerfile: two RUN layers, run by the shell assembled from sh.s
#
# Both images are FROM scratch and hold nothing that is not written here, so
# file sizes are the same on every rebuild; only timestamps and digests change.
# The build contexts are generated (one holds a .git directory, which a
# repository cannot store). An existing archive is moved aside, never
# overwritten.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Checking for docker, as and ld"
for tool in docker as ld; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "FAIL: $tool is not installed; this script does not install it (as and ld come with binutils)."
    exit 1
  fi
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

save() { # save TAG OUT
  local tag="$1" out="$2"
  if [ -e "$out" ]; then
    local backup
    backup="$out.$(date +%Y%m%d-%H%M%S).bak"
    echo "==> Moving the existing archive to $backup"
    mv "$out" "$backup"
  fi
  echo "==> Saving $tag to $out"
  docker save -o "$out" "$tag"
  chmod 644 "$out"
  if [ ! -s "$out" ]; then
    echo "FAIL: $out is missing or empty"
    exit 1
  fi
}

echo "==> Writing the build context of scratch.Dockerfile"
ctx="$work/scratch"
mkdir -p "$ctx/override" "$ctx/.git/objects/pack" "$ctx/docs"
printf '#!/bin/sh\necho reslim fixture\n' > "$ctx/run"
chmod 755 "$ctx/run"
head -c 200 /dev/zero | tr '\0' 'a' > "$ctx/config.json"
head -c 260 /dev/zero | tr '\0' 'b' > "$ctx/override/config.json"
head -c 10000 /dev/zero | tr '\0' 'd' > "$ctx/data.bin"
printf 'ref: refs/heads/main\n' > "$ctx/.git/HEAD"
head -c 5000 /dev/zero | tr '\0' 'p' > "$ctx/.git/objects/pack/pack-1.pack"
printf 'notes\n' > "$ctx/docs/notes.txt"
cp "$here/scratch.Dockerfile" "$ctx/Dockerfile"

echo "==> Building reslim-fixture/scratch:1"
docker build --quiet --tag reslim-fixture/scratch:1 "$ctx" >/dev/null
save reslim-fixture/scratch:1 "$here/scratch.tar"

echo "==> Assembling /bin/sh from sh.s"
ctx="$work/run"
mkdir -p "$ctx/rootfs/bin" "$ctx/rootfs/opt/build" "$ctx/rootfs/var/lib/apt/lists" "$ctx/rootfs/tmp" "$ctx/app"
as -o "$work/sh.o" "$here/sh.s"
ld -s -static -o "$ctx/rootfs/bin/sh" "$work/sh.o"
chmod 755 "$ctx/rootfs/bin/sh"

echo "==> Writing the build context of run.Dockerfile"
head -c 3000 /dev/zero | tr '\0' 'm' > "$ctx/app/main.txt"

echo "==> Building reslim-fixture/run:1"
docker build --quiet --tag reslim-fixture/run:1 --file "$here/run.Dockerfile" "$ctx" >/dev/null
save reslim-fixture/run:1 "$here/run.tar"

echo "PASS: $(wc -c < "$here/scratch.tar") bytes in scratch.tar, $(wc -c < "$here/run.tar") bytes in run.tar"
