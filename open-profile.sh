#!/usr/bin/env bash
# Opens Google Chrome with the meetRec profile so you can sign in, install the extension,
# or check things by hand. Uses the same flags the recorder uses.
set -euo pipefail
PROFILE="${MEETREC_PROFILE:-$HOME/.config/meetrec-chrome}"
mkdir -p "$PROFILE"
exec google-chrome --user-data-dir="$PROFILE" --password-store=basic --no-first-run --no-default-browser-check "${@:-chrome://extensions}"
