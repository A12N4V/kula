#!/usr/bin/env bash
# kula: unified test script.
#
#   ./scripts/test.sh           everything
#   ./scripts/test.sh --quick   skip packaging checks
#   ./scripts/test.sh rust      run only the named stages (rust pkg)
#
# Stages
#   rust  rustfmt · clippy -D warnings · unit + integration tests
#   pkg   npm launcher · pip wheel (maturin) · crate contents · brew/nix/sh syntax
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)

c() { [ -t 1 ] && printf "\033[%sm%s\033[0m" "$1" "$2" || printf "%s" "$2"; }
PASS=(); FAIL=(); SKIP=()
step() { printf "\n%s %s\n" "$(c '38;5;215' '◯')" "$(c 1 "$1")"; }
ok() { PASS+=("$1"); printf "  %s %s\n" "$(c '38;5;114' '✓')" "$1"; }
bad() { FAIL+=("$1"); printf "  %s %s\n" "$(c '38;5;203' '✗')" "$1"; }
skip() { SKIP+=("$1"); printf "  %s %s %s\n" "$(c 2 '○')" "$1" "$(c 2 "($2)")"; }
run() { local name="$1"; shift; local log; log=$(mktemp); if "$@" >"$log" 2>&1; then ok "$name"; else bad "$name"; tail -n 30 "$log" | sed 's/^/    │ /'; fi; rm -f "$log"; }
has() { command -v "$1" >/dev/null 2>&1; }

STAGES=(rust pkg)
if [ "${1:-}" = "--quick" ]; then STAGES=(rust); elif [ $# -gt 0 ]; then STAGES=("$@"); fi
want() { [[ " ${STAGES[*]} " == *" $1 "* ]]; }
T0=$(date +%s)

# ------------------------------------------------------------------ rust
if want rust; then
  step "rust"
  run "rustfmt" cargo fmt --check
  run "clippy -D warnings" cargo clippy --all-targets --locked -- -D warnings
  run "cargo test (unit + e2e CLI)" cargo test --locked
fi

# ------------------------------------------------------------------ packaging
if want pkg; then
  step "packaging"
  cargo build --release --locked -q 2>/dev/null && ok "release build" || bad "release build"
  REL="$ROOT/target/release/kula"
  SZ=$(du -h "$REL" 2>/dev/null | cut -f1); [ -n "$SZ" ] && ok "binary size $SZ"

  # npm: platform package + launcher, installed into a scratch project.
  if has npm; then
    NT=$(mktemp -d)
    PLAT="$(node -p 'process.platform+"-"+process.arch')"
    PD=$(./packaging/npm/make-platform-package.sh "$PLAT" "$REL" "$VERSION" "$NT/out")
    (cd "$NT" && npm pack -s "$PD" >/dev/null && npm pack -s "$ROOT/packaging/npm/kula-cli" >/dev/null)
    mkdir -p "$NT/app" && (cd "$NT/app" && npm init -y >/dev/null && npm i -s --no-audit --no-fund --omit=optional "$NT"/kula-cli-*-*.tgz "$NT"/kula-cli-kula-$VERSION.tgz >/dev/null 2>&1)
    if [ -x "$NT/app/node_modules/.bin/kula" ] && "$NT/app/node_modules/.bin/kula" --version | grep -q "kula $VERSION"; then ok "npm: @kula-cli/kula launcher → @kula-cli/$PLAT"; else bad "npm install + run"; fi
    rm -rf "$NT"
  else skip "npm" "npm not installed"; fi

  # pip: build a wheel with maturin and run the installed binary.
  if has uvx; then
    WT=$(mktemp -d)
    if uvx --quiet maturin build --release --quiet --out "$WT" >/dev/null 2>&1; then
      ok "pip: maturin wheel $(basename "$WT"/*.whl)"
      (cd "$WT" && uv venv -q .venv && uv pip install -q --python .venv/bin/python ./*.whl) >/dev/null 2>&1
      "$WT/.venv/bin/kula" --version | grep -q "kula $VERSION" && ok "pip: installed kula runs" || bad "pip: installed kula runs"
    else bad "pip: maturin build"; fi
    rm -rf "$WT"
  else skip "pip wheel" "uv not installed"; fi

  if has cargo-deb; then run "deb package" cargo deb --no-build -o "$(mktemp -d)"; else skip "deb package" "cargo-deb not installed; built in CI"; fi
  if has ruby; then run "homebrew formula syntax" ruby -c Formula/kula.rb packaging/homebrew/kula-core.rb; else skip "homebrew formula" "ruby missing"; fi
  run "apt repo script syntax" sh -n packaging/apt/build-repo.sh
  run "install.sh syntax" sh -n scripts/install.sh
  if has nix; then run "nix flake eval" nix flake show --no-write-lock-file; else skip "nix flake" "nix not installed; evaluated in CI"; fi
fi

# ------------------------------------------------------------------ summary
T=$(( $(date +%s) - T0 ))
printf "\n%s  %s passed" "$(c 1 'summary')" "$(c '38;5;114' "${#PASS[@]}")"
[ ${#FAIL[@]} -gt 0 ] && printf ", %s failed" "$(c '38;5;203' "${#FAIL[@]}")"
[ ${#SKIP[@]} -gt 0 ] && printf ", %s skipped" "${#SKIP[@]}"
printf "  %s\n" "$(c 2 "${T}s")"
[ ${#FAIL[@]} -eq 0 ]
