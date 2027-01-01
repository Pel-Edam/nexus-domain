#!/bin/sh
# Nexus Domain - run the shared folder from a Mac.
# Double-click this file in Finder. A Terminal window opens and stays open
# while you are sharing. Close that window to stop sharing.

cd "$(dirname "$0")" || exit 1

# OPTIONAL: if another program already uses port 8642 and you do not want
# Nexus Domain to shift to 8643, remove the # below and pick your own number.
# export NEXUS_DOMAIN_PORT=8642

# Find Node.js. Finder starts programs with a very small PATH, so a Mac that
# has Node installed through Homebrew or nvm would otherwise be missed.
NODE=""
for candidate in \
  "$(command -v node 2>/dev/null)" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  /usr/bin/node \
  "$HOME/.nvm/versions/node"/*/bin/node \
  /opt/local/bin/node
do
  if [ -x "$candidate" ]; then NODE="$candidate"; break; fi
done

if [ -z "$NODE" ]; then
  echo "Nexus Domain needs Node.js on the computer that RUNS it."
  echo
  echo "The Node.js copy inside this folder is the Windows one, so a Mac has"
  echo "to install its own. It is a one-off, about 50 MB:"
  echo
  echo "    https://nodejs.org"
  echo
  echo "Take the LTS installer for your chip - Apple Silicon on any Mac from"
  echo "2020 onwards, Intel for older ones - double-click it, press Continue"
  echo "through everything, then open this file again."
  echo
  echo "Computers that only USE it need nothing at all, Mac included:"
  echo "just a browser pointed at the address this window prints."
  echo
  read -r answer 2>/dev/null
  exit 1
fi

"$NODE" server.mjs --open