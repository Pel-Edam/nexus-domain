#!/bin/sh
# Rebuild the NexusDomain single-file executable on macOS or Linux.
# Run: sh build-exe.sh
set -e

# Node.js 24 or newer is required for --build-sea.
NODE_MAJOR=$(node -e 'process.stdout.write(process.version.slice(1).split(".")[0])' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Node.js 24 or newer is required to build (found: $(node --version 2>/dev/null || echo none))."
  exit 1
fi

SRC="Nexus Domain - Transfer"
OUT="sea-build"
mkdir -p "$OUT"
rm -f "$OUT/assets.zip" "$OUT/sea-config.json" "$OUT/makezip.py"

# Build the zip with Python (available on both macOS and Linux).
PYBIN=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1; then PYBIN="$c"; break; fi
done
if [ -z "$PYBIN" ]; then echo "Python 3 is required to build."; exit 1; fi
"$PYBIN" - "$SRC" "$OUT/assets.zip" <<'PY'
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
skip_dirs = {'Domains','Retired domains','Logs','Backups','Updates','node','.git','sea-build'}
skip_files = {'session.key','session-registry.json','last-backup.txt','settings.txt','TRANSFER-COPY.txt'}
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for f in files:
            if f in skip_files: continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
print('zip ready')
PY

cat > "$OUT/sea-config.json" <<JSON
{
  "main": "$SRC/server.mjs",
  "mainFormat": "module",
  "output": "$OUT/NexusDomain",
  "useVfs": true,
  "vfsArchive": "$OUT/assets.zip",
  "disableExperimentalSEAWarning": true
}
JSON

node --build-sea "$OUT/sea-config.json"

# Clean up build helpers, keep only the binary.
rm -f "$OUT/assets.zip" "$OUT/sea-config.json"
echo "Done: $OUT/NexusDomain"