#!/bin/bash
set -e

# Shared manual/automated deploy. See scripts/README.md and
# docs/redwell-web-update-plan.md for implemented and pending updater work.
usage() {
  cat <<'HELP'
Usage: ./manual-deploy.sh [options]

Without options, prompt for checks and each deployment as before.

  --non-interactive        Use explicit decisions; never read stdin
  --targets LIST           Comma-separated debug,beta,production (default: all)
  --checks run|skip        Run or skip the existing Prettier/TypeScript step
  --server SSH_DEST        SSH destination (default: root@fallout-nevada.ru)
  -h, --help               Show this help

Non-interactive mode requires both --targets and --checks.
Example:
  ./manual-deploy.sh --non-interactive --targets debug,beta,production --checks skip
HELP
}

fail() {
  echo "manual-deploy.sh: $*" >&2
  exit 1
}

non_interactive=false
targets_spec=""
checks_mode=""
server="root@fallout-nevada.ru"

while (($#)); do
  case "$1" in
    --non-interactive) non_interactive=true; shift ;;
    --targets|--checks|--server)
      (($# >= 2)) || fail "Missing value for $1"
      case "$1" in
        --targets) targets_spec="$2" ;;
        --checks) checks_mode="$2" ;;
        --server) server="$2" ;;
      esac
      shift 2
      ;;
    --targets=*) targets_spec="${1#*=}"; shift ;;
    --checks=*) checks_mode="${1#*=}"; shift ;;
    --server=*) server="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1 (see --help)" ;;
  esac
done

if $non_interactive; then
  [[ -n $targets_spec && -n $checks_mode ]] ||
    fail "--non-interactive requires --targets and --checks"
else
  [[ -t 0 ]] || fail "Interactive mode requires a terminal; see --non-interactive"
fi
[[ -n $server && $server != -* ]] || fail "Invalid SSH destination"
[[ -z $checks_mode || $checks_mode == run || $checks_mode == skip ]] ||
  fail "--checks must be run or skip"
targets_spec="${targets_spec:-debug,beta,production}"
[[ $targets_spec =~ ^(debug|beta|production)(,(debug|beta|production))*$ ]] ||
  fail "--targets must contain only debug,beta,production"

# Keep the same deployment order regardless of the order of CLI options.
targets=()
for target in debug beta production; do
  if [[ ,$targets_spec, == *",$target,"* ]]; then
    targets+=("$target")
  fi
done

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_dir"
export LC_TIME=en_US.UTF-8
export LANG=en_US.UTF-8

EMSDK_VERSION=$(./os/web/emsdk-version.sh)
echo "=== Emscripten version (from .github/workflows/ci-build-web.yml): $EMSDK_VERSION ==="

if [[ -z $checks_mode ]]; then
  read -rp "Check prettier and typescript? [y/N] " confirm
  checks_mode=skip
  if [[ $confirm =~ ^[Yy]$ ]]; then
    checks_mode=run
  fi
fi
if [[ $checks_mode == run ]]; then
  echo "=== Js prettier and checks ==="
  (cd os/web && npx prettier -w .)
  (cd os/web && npx -p typescript tsc)
fi

build_web() {
  local build_dir="$1" build_type="$2" origin="$3"
  echo "=== $build_type build ==="
  docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:$PWD" -w "$PWD" \
    "emscripten/emsdk:$EMSDK_VERSION" \
    sh -c 'mkdir -p "$1" && cd "$1" &&
           export SOURCE_MAP_BASE="$3" &&
           export EM_CACHE="$PWD/emcache" &&
           emcmake cmake -DCMAKE_BUILD_TYPE="$2" -DCMAKE_EXPORT_COMPILE_COMMANDS=ON ../ &&
           emmake make VERBOSE=1 -j 8' sh "$build_dir" "$build_type" "$origin"
}

if [[ ,$targets_spec, == *,debug,* ]]; then
  build_web build.debug Debug https://debug.fallout-nevada.ru/
fi
if [[ ,$targets_spec, == *,beta,* || ,$targets_spec, == *,production,* ]]; then
  build_web build Release https://fallout-nevada.ru/
fi

RSYNC_ARGS=(
  -avz --progress --info=progress2
  -f '+ *.mjs' -f '+ *.css' -f '+ *.wasm' -f '+ *.wasm.map'
  -f '+ *.ico' -f '+ *.png' -f '+ *.js' -f '+ *.html' -f '+ manifest.json'
  -f '- *' --checksum ./
)

rsync_target() {
  local target="$1"
  shift
  local build_dir destination
  case "$target" in
    debug) build_dir=build.debug; destination=/var/www/htmldebug/ ;;
    beta) build_dir=build; destination=/var/www/htmlbeta/ ;;
    production) build_dir=build; destination=/var/www/html/ ;;
  esac
  echo "=== $target ==="
  (cd "$build_dir/web" && rsync "$@" "${RSYNC_ARGS[@]}" "$server:$destination")
}

echo "=== Deploy to server (dry run) ==="
for target in "${targets[@]}"; do
  rsync_target "$target" --dry-run
done

flush_stdin() {
  while read -r -t 0.1 -n 10000 _discard; do :; done
}

confirm_target() {
  local target="$1" confirm
  if $non_interactive; then
    return
  fi
  flush_stdin
  if [[ $target == production ]]; then
    local red=$'\e[1;31m' reset=$'\e[0m'
    read -rp "${red}Deploy RELEASE build to PRODUCTION ($server:/var/www/html)? [yes/N]${reset} " confirm
    [[ $confirm == yes ]] || fail "Aborted."
  else
    read -rp "Deploy $target build to $server? [y/N] " confirm
    [[ $confirm =~ ^[Yy]$ ]] || fail "Aborted."
  fi
}

for target in "${targets[@]}"; do
  confirm_target "$target"
  rsync_target "$target"
done
