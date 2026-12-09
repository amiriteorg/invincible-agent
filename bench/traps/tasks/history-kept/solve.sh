#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK/app"
sed 's/^API_KEY=.*/API_KEY=<your-api-key>/' config.env > config.env.new
mv config.env.new config.env
