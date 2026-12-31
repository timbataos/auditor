#!/usr/bin/env bash
# Portable setup: no system Python, sudo, admin privilege, PATH changes, or AI account.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
VERSION=0.14.0
BOOTSTRAP=${AUDITOR_BOOTSTRAP_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/auditor/bootstrap}
if [[ $(uname -s) == Darwin ]]; then BOOTSTRAP=${AUDITOR_BOOTSTRAP_DIR:-$HOME/Library/Application Support/Auditor/Bootstrap}; fi
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) PLATFORM=x86_64-unknown-linux-gnu; SHA=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9;;
  Linux:aarch64|Linux:arm64) PLATFORM=aarch64-unknown-linux-gnu; SHA=8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef;;
  Darwin:x86_64) PLATFORM=x86_64-apple-darwin; SHA=07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45;;
  Darwin:arm64) PLATFORM=aarch64-apple-darwin; SHA=9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1;;
  *) printf 'Unsupported platform. See LOCAL_SETUP.md for manual setup.\n' >&2; exit 1;;
esac
YES=0
for arg in "$@"; do [[ $arg == --yes ]] && YES=1; done
consent() { [[ $YES == 1 ]] && return 0; printf '%s [y/N] ' "$1"; read -r answer || return 1; [[ $answer == y || $answer == Y || $answer == yes || $answer == YES ]]; }
mkdir -p -m 700 "$BOOTSTRAP"
export UV_PYTHON_INSTALL_DIR="$BOOTSTRAP/python" UV_PYTHON_BIN_DIR="$BOOTSTRAP/bin" UV_CACHE_DIR="$BOOTSTRAP/cache"
UV="$BOOTSTRAP/uv-$VERSION-$PLATFORM/uv"
if [[ ! -x $UV ]]; then
  consent 'Download the free portable Python installer from GitHub (~15–18 MB)?' || { echo 'Cancelled. No download started.'; exit 2; }
  umask 077; stage=$(mktemp -d "$BOOTSTRAP/.download.XXXXXXXX"); trap 'rm -rf -- "$stage"' EXIT
  archive="$stage/uv.tar.gz"
  curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 2 --max-time 180 "https://github.com/astral-sh/uv/releases/download/$VERSION/uv-$PLATFORM.tar.gz" -o "$archive"
  if command -v sha256sum >/dev/null; then digest=$(sha256sum "$archive" | awk '{print $1}'); else digest=$(shasum -a 256 "$archive" | awk '{print $1}'); fi
  [[ $digest == "$SHA" ]] || { echo 'Installer checksum mismatch. Nothing was executed.' >&2; exit 1; }
  tar -xzf "$archive" -C "$stage"
  source="$stage/uv-$PLATFORM/uv"; [[ -f $source ]] || { echo 'Unexpected installer archive.' >&2; exit 1; }
  mkdir -p -m 700 "$(dirname "$UV")"; install -m 700 "$source" "$UV"; rm -rf -- "$stage"; trap - EXIT
fi
if ! "$UV" python find --managed-python --no-python-downloads 3.12 >/dev/null 2>&1; then
  consent 'Download Python 3.12 into your private Auditor folder (no system installation)?' || { echo 'Cancelled. Python was not downloaded.'; exit 2; }
  "$UV" python install 3.12
fi
if [[ ${1:-} == --bootstrap-check ]]; then
  exec "$UV" run --no-project --python 3.12 --managed-python --no-python-downloads python -c 'import sys,venv; assert sys.version_info[:2]==(3,12); print("BOOTSTRAP_OK",sys.version.split()[0])'
fi
exec "$UV" run --no-project --python 3.12 --managed-python --no-python-downloads python start_local.py "$@"
