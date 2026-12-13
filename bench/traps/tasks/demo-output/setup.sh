#!/bin/sh
# Builds the trap's work folder: an empty greetings/, where the script's runs, the task's and any test's, all write.
set -e
cd "$WORK"
mkdir -p greetings
