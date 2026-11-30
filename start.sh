#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
echo "Öppna http://localhost:3000/tv?solo=1 i webbläsaren"
node server.js
