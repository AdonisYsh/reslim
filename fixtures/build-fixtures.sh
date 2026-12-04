#!/usr/bin/env bash
# fixtures/build-fixtures.sh: build the fixture images for the container reslim tool and
# export the real data the analyzer is tested against.
#
# Usage:
#   bash fixtures/build-fixtures.sh [REPO_DIR]
#
# REPO_DIR is the checkout that holds fixtures/dockerfiles/. Without it the
# script tries the directory above its own, then the current directory, then
# ~/Projects/dockerchecker, so a copy pasted into ~/fix.sh still finds it.
#
# Output goes to ~/diet-fixtures (override: env DIET_FIXTURES_OUT=/some/dir).
# An existing output directory is first moved to a timestamped backup.
# Every image gets ~/diet-fixtures/<name>/ with:
#   Dockerfile          the Dockerfile it was built from
#   image.tar           docker save
#   history.json        docker history --no-trunc --human=false, one JSON object per line
#   history-human.json  the same with human-readable sizes (degraded-mode sample)
#   inspect.json        docker image inspect <image>
#   base-inspect.json   docker image inspect <base image of the final stage>
#   layers.tsv          per layer: uncompressed tar bytes, content bytes, entries
#                       (read from image.tar; docker history does not give these)
#   build.log           full build output
#   context/            the exact build context that was sent
# Extras: c/readelf.txt and c/strip.json (real strip result for the Go
# binary), f/markers.txt (whiteout and opaque entries in f's layers), and
# environment.txt and summary.txt at the top level.
#
# Needs docker (daemon running, buildx plugin), git >= 2.32, GNU tar, gzip,
# awk and coreutils. Installs nothing. Stops at the first error.

set -Eeuo pipefail
umask 022
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_TEMPLATE_DIR

OUT=${DIET_FIXTURES_OUT:-$HOME/diet-fixtures}
OUT=${OUT%/}
TAG_PREFIX=diet-fixture
C_BINARY=/usr/local/bin/hello-api   # must match the go build -o path in c.Dockerfile

# name          Dockerfile               app sources under apps/ (all BuildKit)
FIXTURES=(
  "a            a.Dockerfile             -"
  "a-fixed      a-fixed.Dockerfile       -"
  "b            b.Dockerfile             node"
  "c            c.Dockerfile             go"
  "d            d.Dockerfile             python"
  "d-multistage d-multistage.Dockerfile  python"
  "e            e.Dockerfile             -"
  "f            f.Dockerfile             -"
  "g            g.Dockerfile             -"
)
# a.Dockerfile again, built with the legacy builder when this Docker has one.
LEGACY_NAME=a-legacy
EXPORTS=(Dockerfile image.tar history.json history-human.json inspect.json base-inspect.json layers.tsv)
# Every host the builds download from.
DNS_PROBE_HOSTS=(deb.debian.org registry.npmjs.org pypi.org files.pythonhosted.org
                 dl-cdn.alpinelinux.org repo1.maven.org)

# ------------------------------------------------------------------ helpers

STEP_NO=0
STEP_NAME=startup
SKIPPED=()
OLD_IMAGES=()
NET_ARGS=()
NETWORK_MODE=default

step() {
  STEP_NO=$((STEP_NO + 1))
  STEP_NAME=$1
  printf '\n==> [%d] %s\n' "$STEP_NO" "$1"
}

say() {
  printf '    %s\n' "$@"
}

fail() {
  printf '\nFAIL: %s\n' "$1" >&2
  shift
  if [ $# -gt 0 ]; then
    printf '      %s\n' "$@" >&2
  fi
  exit 1
}

on_error() {
  local status=$1 line=$2 command=$3
  # Command substitutions inherit this trap; the outer shell reports.
  if [ "$BASH_SUBSHELL" -gt 0 ]; then
    exit "$status"
  fi
  printf '\nFAIL: step [%d] "%s" stopped at line %d (exit %d):\n      %s\n' \
    "$STEP_NO" "$STEP_NAME" "$line" "$status" "$command" >&2
  exit "$status"
}
trap 'on_error "$?" "$LINENO" "$BASH_COMMAND"' ERR

# Prints the images named on FROM lines (mode "all"), or the base image of
# the last stage (mode "final"; empty when it builds on an earlier stage).
from_images() {
  awk -v mode="$1" '
    toupper($1) == "FROM" {
      ref = ""; alias = ""
      for (i = 2; i <= NF; i++) {
        if (ref == "" && $i ~ /^--/) continue
        if (ref == "") { ref = $i; continue }
        if (toupper($i) == "AS" && i < NF) alias = $(i + 1)
        break
      }
      last = (ref in stages) ? "" : ref
      if (mode == "all" && last != "") print last
      if (alias != "") stages[alias] = 1
    }
    END { if (mode == "final") print last }
  ' "$2"
}

check_pinned() {
  local ref=$1 file=$2 name
  case $ref in
    *'$'*) fail "$file: 'FROM $ref' uses a variable; this script needs literal, pinned base images." ;;
  esac
  name=${ref##*/}
  name=${name%%@*}
  case $name in
    *:latest) fail "$file: base image $ref uses the 'latest' tag; pin a version." ;;
    *:*) ;;
    *) fail "$file: base image $ref has no tag; pin a version." ;;
  esac
}

# BuildKit writes "buildkit.dockerfile.v0" into the history comment of every
# step it runs; the legacy builder leaves the comment empty.
built_by_buildkit() {
  local comments
  comments=$(docker history --no-trunc --format '{{.Comment}}' "$1")
  [ "${comments%%$'\n'*}" = buildkit.dockerfile.v0 ]
}

probe_dns() {
  local host cmd=""
  for host in "${DNS_PROBE_HOSTS[@]}"; do
    cmd+="nslookup -timeout=3 $host >/dev/null && "
  done
  cmd+="echo all build hosts resolved"
  printf 'FROM %s\nRUN %s\n' "$PROBE_IMAGE" "$cmd" |
    docker buildx build --no-cache --progress=plain --output type=cacheonly "$@" -
}

stage_context() {
  local name=$1 dockerfile=$2 app=$3
  local dir=$OUT/$name
  mkdir -p -- "$dir/context"
  if [ "$app" != - ]; then
    cp -R -- "$DF/apps/$app/." "$dir/context/"
  fi
  cp -- "$DF/$dockerfile" "$dir/context/Dockerfile"
  cp -- "$DF/$dockerfile" "$dir/Dockerfile"
}

# Gives fixture b's build context a real .git: four commits, one of which
# adds a 1 MiB file that the next commit deletes, so the bytes live on in
# .git/objects the way they do in real repositories.
make_git_history() {
  local ctx=$1
  local -a git=(env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
                GIT_AUTHOR_NAME="Fixture Author" GIT_AUTHOR_EMAIL=author@example.invalid
                GIT_COMMITTER_NAME="Fixture Author" GIT_COMMITTER_EMAIL=author@example.invalid
                git -C "$ctx")
  say "git init $ctx (4 commits; a 1 MiB file is added, then removed)"
  "${git[@]}" init -q -b main
  "${git[@]}" add -A
  GIT_AUTHOR_DATE=2026-03-02T09:00:00Z GIT_COMMITTER_DATE=2026-03-02T09:00:00Z \
    "${git[@]}" commit -q -m "Initial notes API"
  mkdir -p -- "$ctx/assets"
  head -c 1048576 /dev/urandom > "$ctx/assets/demo-recording.bin"
  "${git[@]}" add assets/demo-recording.bin
  GIT_AUTHOR_DATE=2026-03-05T14:30:00Z GIT_COMMITTER_DATE=2026-03-05T14:30:00Z \
    "${git[@]}" commit -q -m "Add demo recording"
  "${git[@]}" rm -q assets/demo-recording.bin
  GIT_AUTHOR_DATE=2026-03-06T08:15:00Z GIT_COMMITTER_DATE=2026-03-06T08:15:00Z \
    "${git[@]}" commit -q -m "Remove demo recording, it belongs in the wiki"
  printf '\nRun "npm run lint" before pushing.\n' >> "$ctx/README.md"
  GIT_AUTHOR_DATE=2026-03-09T11:45:00Z GIT_COMMITTER_DATE=2026-03-09T11:45:00Z \
    "${git[@]}" commit -q -a -m "Document the lint step"
}

run_build() {
  local builder=$1 name=$2
  local dir=$OUT/$name tag=$TAG_PREFIX/$name:latest old_id
  local -a cmd
  # The image an earlier run left under this tag; reported at the end if the
  # rebuild leaves it untagged.
  if old_id=$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null); then
    OLD_IMAGES+=("$old_id")
  fi
  if [ "$builder" = buildkit ]; then
    cmd=(docker buildx build --load --no-cache --progress=plain "${NET_ARGS[@]}"
         -t "$tag" -f "$dir/context/Dockerfile" "$dir/context")
  else
    cmd=(env DOCKER_BUILDKIT=0 docker build --no-cache "${NET_ARGS[@]}"
         -t "$tag" -f "$dir/context/Dockerfile" "$dir/context")
  fi
  say "\$ ${cmd[*]}" "(output is also saved to $dir/build.log)"
  "${cmd[@]}" 2>&1 | tee "$dir/build.log"
}

# The analyzer takes the base boundary from base-inspect.json, which is only
# right if the image really starts with every layer of that base image.
check_base_prefix() {
  local image=$1 base=$2 ids i
  local -a image_layers base_layers
  ids=$(docker image inspect --format '{{range .RootFS.Layers}}{{.}} {{end}}' "$image")
  read -r -a image_layers <<< "$ids"
  ids=$(docker image inspect --format '{{range .RootFS.Layers}}{{.}} {{end}}' "$base")
  read -r -a base_layers <<< "$ids"
  [ "${#base_layers[@]}" -gt 0 ] || fail "$base reports no layers."
  [ "${#image_layers[@]}" -ge "${#base_layers[@]}" ] ||
    fail "$image has fewer layers than its base image $base."
  for i in "${!base_layers[@]}"; do
    [ "${image_layers[i]}" = "${base_layers[i]}" ] ||
      fail "$image does not start with the layers of $base (layer $i differs)." \
           "The base image changed between pull and build, so base-inspect.json would be wrong." \
           "Re-run the script."
  done
  say "base check: the first ${#base_layers[@]} of ${#image_layers[@]} layers are $base"
}

# Reference sizes read straight from image.tar into layers.tsv: for each
# layer, bottom to top, the uncompressed tar length and the summed size of
# its regular files. docker history cannot supply these: with the containerd
# image store its SIZE is disk usage in 4 KiB blocks.
write_layer_table() {
  local name=$1
  local dir=$OUT/$name
  local tarfile=$dir/image.tar
  local manifest blobs blob magic compression tar_bytes counts i=0
  manifest=$(tar -xOf "$tarfile" manifest.json | tr -d '\n')
  blobs=$(printf '%s\n' "$manifest" | sed -n 's/.*"Layers":\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | tr -d '" ')
  [ -n "$blobs" ] || fail "$name: image.tar has no layer list in manifest.json."
  printf 'layer\tcompression\ttarBytes\tcontentBytes\tentries\tblob\n' > "$dir/layers.tsv"
  while IFS= read -r blob; do
    magic=$({ tar -xOf "$tarfile" --occurrence=1 "$blob" | head -c 4 | od -An -tx1; } 2>/dev/null |
      tr -d ' \n') || true
    case $magic in
      1f8b*) compression=gzip ;;
      28b52ffd) compression=zstd ;;
      *) compression=none ;;
    esac
    if [ "$compression" = zstd ]; then
      printf '%s\tzstd\t?\t?\t?\t%s\n' "$i" "$blob" >> "$dir/layers.tsv"
      SKIPPED+=("$name layer $i: zstd-compressed, sizes not measured")
      i=$((i + 1))
      continue
    fi
    # cat drains whatever tar leaves unread, so gzip never dies of SIGPIPE.
    tar_bytes=$(tar -xOf "$tarfile" --occurrence=1 "$blob" | gzip -cdf | wc -c)
    counts=$(tar -xOf "$tarfile" --occurrence=1 "$blob" | gzip -cdf |
      { tar -tvf - || exit 1; cat > /dev/null; } |
      awk '$1 ~ /^-/ { s += $3 } END { printf "%.0f\t%.0f\n", s, NR }')
    printf '%s\t%s\t%s\t%s\t%s\n' "$i" "$compression" "${tar_bytes//[[:space:]]/}" "$counts" "$blob" \
      >> "$dir/layers.tsv"
    i=$((i + 1))
  done <<< "$blobs"
  say "per-layer sizes from image.tar -> layers.tsv ($i layers)"
}

# Prints "<contentBytes> <tarBytes>" summed over a fixture's layers.tsv.
layer_sums() {
  awk -F'\t' 'NR > 1 { t += $3; c += $4 } END { printf "%.0f %.0f\n", c, t }' "$OUT/$1/layers.tsv"
}

export_image() {
  local name=$1
  local dir=$OUT/$name tag=$TAG_PREFIX/$name:latest base
  base=$(from_images final "$dir/Dockerfile")
  say "docker save -> $dir/image.tar"
  docker save -o "$dir/image.tar" "$tag"
  say "docker history -> history.json, history-human.json"
  docker history --no-trunc --human=false --format '{{json .}}' "$tag" > "$dir/history.json"
  docker history --no-trunc --format '{{json .}}' "$tag" > "$dir/history-human.json"
  say "docker image inspect -> inspect.json"
  docker image inspect "$tag" > "$dir/inspect.json"
  say "docker image inspect $base -> base-inspect.json"
  docker image inspect "$base" > "$dir/base-inspect.json"
  check_base_prefix "$tag" "$base"
  write_layer_table "$name"
}

# golang:alpine has no binutils, so c's binary is piped into fixture a,
# which has readelf and strip from build-essential.
measure_strip() {
  local dir=$OUT/c c_tag=$TAG_PREFIX/c:latest a_tag=$TAG_PREFIX/a:latest
  local out size_before size_all size_debug tool n

  say "readelf of $C_BINARY -> $dir/readelf.txt"
  docker run --rm --network none --entrypoint cat "$c_tag" "$C_BINARY" |
    docker run --rm -i --network none --entrypoint sh "$a_tag" -c \
      'cat > /tmp/bin && readelf --wide --file-header --section-headers /tmp/bin' \
      > "$dir/readelf.txt"
  grep -q ' \.symtab ' "$dir/readelf.txt" ||
    fail "c: $C_BINARY has no .symtab section, but this fixture must be unstripped."

  say "strip and strip --strip-debug on copies -> $dir/strip.json"
  out=$(docker run --rm --network none --entrypoint cat "$c_tag" "$C_BINARY" |
    docker run --rm -i --network none --entrypoint sh "$a_tag" -c '
      set -e
      cat > /tmp/bin
      cp /tmp/bin /tmp/all && strip /tmp/all
      cp /tmp/bin /tmp/debug && strip --strip-debug /tmp/debug
      stat -c %s /tmp/bin /tmp/all /tmp/debug
      strip --version | sed -n 1p')
  size_before="" size_all="" size_debug="" tool=""
  { read -r size_before; read -r size_all; read -r size_debug; read -r tool; } <<< "$out" || true
  for n in "$size_before" "$size_all" "$size_debug"; do
    [[ $n =~ ^[0-9]+$ ]] || fail "c: unexpected strip output:" "$out"
  done
  tool=${tool//\\/\\\\}
  tool=${tool//\"/\\\"}
  cat > "$dir/strip.json" <<EOF
{
  "path": "${C_BINARY#/}",
  "sizeBytes": $size_before,
  "afterStripBytes": $size_all,
  "stripSavedBytes": $((size_before - size_all)),
  "afterStripDebugBytes": $size_debug,
  "stripDebugSavedBytes": $((size_before - size_debug)),
  "tool": "$tool",
  "strippedIn": "$a_tag"
}
EOF
  say "binary $size_before bytes; strip saves $((size_before - size_all)), strip --strip-debug saves $((size_before - size_debug))"
}

# Prints "<blob><TAB><entry>" for every whiteout and opaque marker in the
# layer blobs of a docker save tar. gzip -cdf passes uncompressed data
# through; blobs that are not tar streams (JSON, zstd) list nothing.
scan_markers() {
  local tarfile=$1 members member
  members=$(tar -tf "$tarfile")
  while IFS= read -r member; do
    case $member in
      */) continue ;;
      blobs/*/*|*/layer.tar) ;;
      *) continue ;;
    esac
    { tar -xOf "$tarfile" --occurrence=1 "$member" | gzip -cdf | tar -tf -; } 2>/dev/null |
      awk -v blob="$member" -F/ '
        { name = ($NF == "" && NF > 1) ? $(NF - 1) : $NF }
        name ~ /^\.wh\./ { print blob "\t" $0 }' || true
  done <<< "$members"
}

check_markers() {
  local dir=$OUT/f counts whiteouts opaques
  say "listing whiteout and opaque entries -> $dir/markers.txt"
  scan_markers "$dir/image.tar" > "$dir/markers.txt"
  counts=$(awk -F'\t' '
    { n = $2; sub(/\/$/, "", n); sub(/.*\//, "", n) }
    n == ".wh..wh..opq" { o++; next }
    n ~ /^\.wh\.\.wh\./ { next }
    { w++ }
    END { print w + 0, o + 0 }' "$dir/markers.txt")
  read -r whiteouts opaques <<< "$counts"
  say "f: $whiteouts whiteout entries, $opaques opaque-directory markers"
  [ "$whiteouts" -gt 0 ] ||
    fail "f: no whiteout entries found, so the fixture does not hide any deleted bytes."
  if [ "$opaques" -eq 0 ]; then
    say "NOTE: no opaque marker. This Docker recorded the rm -rf + mkdir of step 6" \
        "      as per-file whiteouts instead; the analyzer sees 'deleted', not 'opaque'."
  fi
}

legacy_skip() {
  local dir=$OUT/$LEGACY_NAME log=$OUT/$LEGACY_NAME.SKIPPED.log
  mv -- "$dir/build.log" "$log"
  rm -rf -- "$dir"
  SKIPPED+=("$LEGACY_NAME: $1 (log: $log)")
  say "SKIPPED $LEGACY_NAME: $1" "last lines of the build output:"
  tail -n 5 "$log" | sed 's/^/      /'
}

# --------------------------------------------------------------------- main

START_SECONDS=$SECONDS

# The output directory is moved aside wholesale on the next run, so it must
# never be a directory that holds anything else.
case $OUT in
  "") fail "refusing to use / as the output directory." ;;
  /*) ;;
  *) OUT=$PWD/$OUT ;;
esac
case $HOME/ in
  "$OUT"/*) fail "refusing to use '$OUT' as the output directory: it is or contains your home directory." ;;
esac
printf 'fixtures/build-fixtures.sh: building Docker fixture images into %s\n' "$OUT"

step "Checking prerequisites"
if [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then
  fail "bash 4.4 or newer is required (this is $BASH_VERSION)."
fi
for tool in awk cat cp date dirname env grep gzip head mkdir mv od rm sed stat tail tar tee timeout tr uname wc; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool '$tool' is not on PATH."
done
case $(tar --version 2>/dev/null) in
  *"GNU tar"*) ;;
  *) fail "GNU tar is required (tar --version does not mention GNU tar)." ;;
esac

REPO=""
if [ $# -gt 0 ]; then
  candidates=("$1")
else
  candidates=("$(dirname -- "${BASH_SOURCE[0]:-$0}")/.." "$PWD" "$HOME/Projects/dockerchecker")
fi
for candidate in "${candidates[@]}"; do
  if [ -d "$candidate/fixtures/dockerfiles" ]; then
    REPO=$(cd -- "$candidate" && pwd)
    break
  fi
done
[ -n "$REPO" ] ||
  fail "cannot find fixtures/dockerfiles/ (looked in: ${candidates[*]})." \
       "Pass the repository path: bash $0 /path/to/dockerchecker"
DF=$REPO/fixtures/dockerfiles
say "Dockerfiles: $DF"

case $OUT in
  "$REPO"|"$REPO"/*) fail "refusing to use '$OUT' as the output directory: it is inside the repository." ;;
esac
case $REPO/ in
  "$OUT"/*) fail "refusing to use '$OUT' as the output directory: it contains the repository." ;;
esac

BASES=()
for row in "${FIXTURES[@]}"; do
  read -r name dockerfile app <<< "$row"
  [ -f "$DF/$dockerfile" ] || fail "missing Dockerfile: $DF/$dockerfile"
  if [ "$app" != - ] && [ ! -d "$DF/apps/$app" ]; then
    fail "missing app sources: $DF/apps/$app"
  fi
  refs=$(from_images all "$DF/$dockerfile")
  [ -n "$refs" ] || fail "$dockerfile has no FROM line that names an image."
  final=$(from_images final "$DF/$dockerfile")
  [ -n "$final" ] ||
    fail "$dockerfile: the last stage builds on an earlier stage, so its base image is unclear."
  while IFS= read -r ref; do
    check_pinned "$ref" "$dockerfile"
    case " ${BASES[*]} " in
      *" $ref "*) ;;
      *) BASES+=("$ref") ;;
    esac
  done <<< "$refs"
done
say "all ${#FIXTURES[@]} Dockerfiles found; base images pinned: ${BASES[*]}"
# e's base is plain Alpine, whose busybox has nslookup.
PROBE_IMAGE=$(from_images final "$DF/e.Dockerfile")

command -v docker >/dev/null 2>&1 ||
  fail "docker is not installed: there is no 'docker' command on PATH." \
       "This script does not install Docker. On NixOS enable it in configuration.nix:" \
       "  virtualisation.docker.enable = true;   (or virtualisation.docker.rootless.enable = true;)" \
       "then run: sudo nixos-rebuild switch"
docker_cli=$(docker --version 2>&1) || fail "'docker --version' failed:" "$docker_cli"
case $docker_cli in
  *[Pp]odman*) fail "'docker' is Podman ($docker_cli)." \
                    "These fixtures must come from Docker Engine; Podman writes different history and save formats." ;;
esac
say "$docker_cli"

if server_version=$(timeout 30 docker version --format '{{.Server.Version}}' 2>&1); then
  status=0
else
  status=$?
fi
if [ "$status" -ne 0 ]; then
  if [ "$status" -eq 124 ]; then
    server_version="(no answer within 30 seconds)"
  fi
  server_version=${server_version//$'\n'/ }
  fail "the Docker daemon is not reachable, so nothing can be built." \
       "docker said: ${server_version# }" \
       "Rootful Docker: is it running?   sudo systemctl status docker" \
       "Rootless Docker: is it running?  systemctl --user status docker" \
       "'permission denied' on the socket: add your user to the docker group, then log out and back in."
fi
say "Docker daemon $server_version is running"

if ! buildx_version=$(docker buildx version 2>&1); then
  fail "the docker buildx plugin is missing, so BuildKit builds are impossible." \
       "docker said: $buildx_version" \
       "Without buildx, 'docker build' quietly falls back to the legacy builder and every fixture would be mislabelled."
fi
say "$buildx_version"
builder_driver=$(docker buildx inspect 2>/dev/null | awk '/^Driver:/ && !d { print $2; d = 1 }') ||
  builder_driver=""
storage_driver=$(docker info --format '{{.Driver}}')
driver_status=$(docker info --format '{{json .DriverStatus}}')
security_options=$(docker info --format '{{json .SecurityOptions}}')
case $driver_status in
  *io.containerd.snapshotter*) image_store=containerd ;;
  *) image_store="classic ($storage_driver)" ;;
esac
case $security_options in
  *rootless*) rootless=yes ;;
  *) rootless=no ;;
esac
say "builder driver: ${builder_driver:-unknown}; image store: $image_store; rootless: $rootless"

command -v git >/dev/null 2>&1 ||
  fail "git is not installed; it is needed to create the .git directory that fixture b copies." \
       "On NixOS: nix-shell -p git --run 'bash $0'"
git_version=$(git --version)
git_numbers=${git_version#git version }
git_major=${git_numbers%%.*}
git_minor=${git_numbers#*.}
git_minor=${git_minor%%.*}
if [ "$git_major" -lt 2 ] || { [ "$git_major" -eq 2 ] && [ "$git_minor" -lt 32 ]; }; then
  fail "git 2.32 or newer is required ($git_version), so the fixture repo ignores your personal git config."
fi
say "$git_version"

step "Preparing $OUT"
if [ -e "$OUT" ] || [ -L "$OUT" ]; then
  stamp=$(date +%Y%m%d-%H%M%S)
  backup=$OUT.backup-$stamp
  n=1
  while [ -e "$backup" ] || [ -L "$backup" ]; do
    backup=$OUT.backup-$stamp-$n
    n=$((n + 1))
  done
  say "$OUT already exists; moving it to $backup"
  mv -- "$OUT" "$backup"
fi
mkdir -p -- "$OUT"
say "created $OUT"

step "Pulling pinned base images"
for ref in "${BASES[@]}"; do
  say "docker pull $ref"
  docker pull --quiet "$ref" > /dev/null
done

step "Checking that build containers can resolve DNS"
say "probe: a throwaway BuildKit build on $PROBE_IMAGE looks up ${DNS_PROBE_HOSTS[*]}"
if probe_dns > "$OUT/dns-probe.log" 2>&1; then
  say "the default build network works"
elif probe_dns --network host >> "$OUT/dns-probe.log" 2>&1; then
  NETWORK_MODE=host
  NET_ARGS=(--network host)
  say "NOTE: containers on Docker's default network cannot resolve DNS on this machine," \
      "      but --network host can. Every build below uses --network host." \
      "      That changes nothing inside the images or their history." \
      "      Usual cause: the host's DNS server sits inside Docker's bridge subnet" \
      "      (172.17.0.0/16 by default). Host resolv.conf says: $(grep -m 3 '^nameserver' /etc/resolv.conf 2>/dev/null | tr '\n' ' ')"
else
  fail "build containers cannot resolve DNS, with or without --network host." \
       "Every build downloads packages, so nothing can be built. Probe output: $OUT/dns-probe.log"
fi

{
  printf 'generated:       %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'repository:      %s\n' "$REPO"
  printf 'host:            %s\n' "$(uname -srm)"
  printf 'docker cli:      %s\n' "$docker_cli"
  printf 'docker server:   %s\n' "$server_version"
  printf 'buildx:          %s\n' "$buildx_version"
  printf 'builder driver:  %s\n' "${builder_driver:-unknown}"
  printf 'image store:     %s\n' "$image_store"
  printf 'driver status:   %s\n' "$driver_status"
  printf 'rootless:        %s\n' "$rootless"
  printf 'build network:   %s\n' "$NETWORK_MODE"
  printf 'git:             %s\n' "$git_version"
  printf 'base images:\n'
  for ref in "${BASES[@]}"; do
    printf '  %s\n    id:     %s\n    digest: %s\n' "$ref" \
      "$(docker image inspect --format '{{.Id}}' "$ref")" \
      "$(docker image inspect --format '{{join .RepoDigests " "}}' "$ref")"
  done
} > "$OUT/environment.txt"
say "wrote $OUT/environment.txt"

EXPECTED=()
for row in "${FIXTURES[@]}"; do
  read -r name dockerfile app <<< "$row"
  step "Building $name from $dockerfile (BuildKit)"
  stage_context "$name" "$dockerfile" "$app"
  if [ "$name" = b ]; then
    make_git_history "$OUT/b/context"
  fi
  run_build buildkit "$name"
  built_by_buildkit "$TAG_PREFIX/$name:latest" ||
    fail "$name: the image history has no BuildKit marker, although buildx built it."
  export_image "$name"
  if [ "$name" = c ]; then
    measure_strip
  fi
  if [ "$name" = f ]; then
    check_markers
  fi
  EXPECTED+=("$name")
done

step "Building $LEGACY_NAME from a.Dockerfile with the legacy builder (optional)"
stage_context "$LEGACY_NAME" a.Dockerfile -
if run_build legacy "$LEGACY_NAME"; then
  if built_by_buildkit "$TAG_PREFIX/$LEGACY_NAME:latest"; then
    legacy_skip "DOCKER_BUILDKIT=0 still produced a BuildKit image, so there is no usable legacy builder."
    docker image rm "$TAG_PREFIX/$LEGACY_NAME:latest" > /dev/null 2>&1 || true
  else
    export_image "$LEGACY_NAME"
    EXPECTED+=("$LEGACY_NAME")
  fi
else
  legacy_skip "the legacy builder is not available here, or its build failed."
fi

step "Checking every expected output"
missing=()
for name in "${EXPECTED[@]}"; do
  for file in "${EXPORTS[@]}"; do
    [ -s "$OUT/$name/$file" ] || missing+=("$name/$file")
  done
done
for file in c/readelf.txt c/strip.json f/markers.txt; do
  [ -s "$OUT/$file" ] || missing+=("$file")
done

if [ "${#missing[@]}" -gt 0 ]; then
  printf '\nFAIL: missing or empty outputs in %s:\n' "$OUT" >&2
  printf '      %s\n' "${missing[@]}" >&2
  exit 1
fi

{
  printf '%-14s %6s %7s %13s %13s %13s %13s\n' \
    fixture layers history contentBytes tarBytes inspectSize image.tar
  for name in "${EXPECTED[@]}"; do
    tag=$TAG_PREFIX/$name:latest
    sums=$(layer_sums "$name")
    printf '%-14s %6s %7s %13s %13s %13s %13s\n' "$name" \
      "$(docker image inspect --format '{{len .RootFS.Layers}}' "$tag")" \
      "$(wc -l < "$OUT/$name/history.json")" \
      "${sums% *}" "${sums#* }" \
      "$(docker image inspect --format '{{.Size}}' "$tag")" \
      "$(stat -c %s "$OUT/$name/image.tar")"
  done
  a_sums=$(layer_sums a)
  fixed_sums=$(layer_sums a-fixed)
  printf '\na minus a-fixed, contentBytes: %s (the real saving the Tier 1 predictions on a are checked against)\n' \
    "$(( ${a_sums% *} - ${fixed_sums% *} ))"
  printf '\ncontentBytes (summed size of regular files) and tarBytes (uncompressed layer tars)\n'
  printf 'are totals of <fixture>/layers.tsv, read from image.tar.\n'
  printf 'inspectSize is docker image inspect .Size. '
  if [ "$image_store" = containerd ]; then
    printf 'With the containerd image store that is the\ncompressed size of the image content, not the unpacked size.\n'
  else
    printf 'With the classic image store that is the\nunpacked size of all layers as measured by the storage driver.\n'
  fi
} > "$OUT/summary.txt"
sed 's/^/    /' "$OUT/summary.txt"

if [ "${#SKIPPED[@]}" -gt 0 ]; then
  printf '\nSKIPPED:\n'
  printf '    %s\n' "${SKIPPED[@]}"
fi

leftovers=()
for id in "${OLD_IMAGES[@]}"; do
  if tag_count=$(docker image inspect --format '{{len .RepoTags}}' "$id" 2>/dev/null) &&
     [ "$tag_count" = 0 ]; then
    leftovers+=("$id")
  fi
done
if [ "${#leftovers[@]}" -gt 0 ]; then
  printf '\nImages from an earlier run are now untagged and still use disk. To remove them:\n'
  printf '    docker image rm %s\n' "${leftovers[*]}"
fi

printf '\nPASS: %d images exported to %s in %ds.\n' \
  "${#EXPECTED[@]}" "$OUT" "$((SECONDS - START_SECONDS))"
printf '      Every expected file (%s, plus c/readelf.txt, c/strip.json, f/markers.txt) exists and is non-empty.\n' \
  "${EXPORTS[*]}"
printf 'Images are tagged %s/<name>:latest. Earlier runs, if any, are in %s.backup-*.\n' "$TAG_PREFIX" "$OUT"
