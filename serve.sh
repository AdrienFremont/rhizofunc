#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 The Regents of the University of California
# Serve site/ locally and open it in the default browser.
set -euo pipefail

PORT=8899
URL="http://localhost:${PORT}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

open "$URL" &

exec python3 -m http.server -d "$ROOT/site" "$PORT"
