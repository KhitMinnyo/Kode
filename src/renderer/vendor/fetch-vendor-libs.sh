#!/usr/bin/env bash
# Downloads the third-party UI libraries Kode's renderer needs (highlight.js, marked,
# DOMPurify) into this folder as plain local files, instead of loading them from
# cdnjs.cloudflare.com at runtime.
#
# Why this exists: Kode's whole point is working with local Ollama models offline,
# but until now the chat UI's markdown rendering, syntax highlighting, and HTML
# sanitization all silently required internet access to fetch these three scripts
# from a CDN on every launch. That's a real gap for a "local-first" app.
#
# This now also runs automatically as part of `npm install` (see package.json's
# "postinstall" script) so it's no longer a manual step to remember — but it stays
# safe to run by hand too:
#   bash src/renderer/vendor/fetch-vendor-libs.sh          # skip files already present
#   bash src/renderer/vendor/fetch-vendor-libs.sh --force  # re-download everything
#
# If there's no internet when `npm install` runs (e.g. first clone, offline machine),
# this exits quietly (code 0) instead of failing the install — Kode's renderer falls
# back to plain text for chat formatting until you run this again with a connection,
# and shows an in-app warning when that happens (see components.js renderMarkdown()).

set -uo pipefail
cd "$(dirname "$0")"

FORCE=0
VERIFY_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --verify) VERIFY_ONLY=1 ;;
  esac
done

# Pinned to the exact versions previously loaded from cdnjs.cloudflare.com in
# index.html, so behavior doesn't change — only where the files come from.
# Indexed arrays work with the system Bash 3.2 shipped on macOS.
FILES=(highlight.min.js github-dark.min.css marked.min.js purify.min.js)
URLS=(
  "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"
  "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css"
  "https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.0/marked.min.js"
  "https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js"
)
SHA256S=(
  837a6fa5b0c736b52bbde2b2b6190f305da3fc9ed41681db5321507057b5c846
  9f208d022102b1d0c7aebfecd8e42ca7997d5de636649d2b31ea63093d809019
  eb1f6b19880bc80a5fe34c6a61885173b60edda455ba7a33c98714db17d39f99
  c0845096a7c4a6741f362ac506c94c1c7d27dc603bcc1bf64a587f76f2dbe3a1
)

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs");const c=require("crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$1"
  else
    echo "No SHA-256 utility found (need sha256sum, shasum, or Node.js)." >&2
    return 1
  fi
}

any_failed=0
any_fetched=0

for i in "${!FILES[@]}"; do
  name="${FILES[$i]}"
  url="${URLS[$i]}"
  expected_hash="${SHA256S[$i]}"

  if [ "$FORCE" -ne 1 ] && [ -f "$name" ]; then
    existing_size=$(wc -c < "$name" | tr -d ' ')
    if [ "$existing_size" -ge 1000 ]; then
      existing_hash=$(file_sha256 "$name")
      if [ "$existing_hash" = "$expected_hash" ]; then
        echo "  ✔ $name verified ($existing_size bytes) — skipping"
        continue
      fi
    fi
  fi

  if [ "$VERIFY_ONLY" -eq 1 ]; then
    echo "  ✖ $name is missing or failed SHA-256 verification" >&2
    any_failed=1
    continue
  fi

  echo "Fetching $name ..."
  if ! curl -fsSL --max-time 20 "$url" -o "$name.tmp"; then
    echo "  ⚠️  Could not fetch $name (no internet, or $url is unreachable right now)." >&2
    rm -f "$name.tmp"
    any_failed=1
    continue
  fi
  size=$(wc -c < "$name.tmp" | tr -d ' ')
  if [ "$size" -lt 1000 ]; then
    echo "  ⚠️  $name looks too small ($size bytes) — check your internet connection or the URL." >&2
    rm -f "$name.tmp"
    any_failed=1
    continue
  fi
  downloaded_hash=$(file_sha256 "$name.tmp")
  if [ "$downloaded_hash" != "$expected_hash" ]; then
    echo "  ⚠️  $name failed SHA-256 verification (expected $expected_hash, got $downloaded_hash); refusing to install it." >&2
    rm -f "$name.tmp"
    any_failed=1
    continue
  fi
  mv "$name.tmp" "$name"
  any_fetched=1
  echo "  ✅ $name ($size bytes)"
done

echo
if [ "$any_failed" -eq 1 ]; then
  if [ "$VERIFY_ONLY" -eq 1 ]; then
    echo "Vendor library verification failed." >&2
    exit 1
  fi
  echo "Some files could not be fetched. Kode still runs — chat formatting (markdown," >&2
  echo "syntax highlighting) falls back to plain text until you re-run this script:" >&2
  echo "  bash src/renderer/vendor/fetch-vendor-libs.sh" >&2
  # Exit 0 on purpose: this must never fail `npm install` just because the network
  # was unavailable at that moment.
  exit 0
fi

if [ "$any_fetched" -eq 1 ]; then
  echo "Done. index.html already points at these local files — just reload/restart Kode."
else
  echo "All formatting libraries already present — nothing to do."
fi
