#!/usr/bin/env bash
# Publish the package in the current directory with provenance, unless its
# version is already on npm.
set -euo pipefail
name=$(node -p "require('./package.json').name")
version=$(node -p "require('./package.json').version")
if [ -n "$(npm view "$name@$version" version 2>/dev/null || true)" ]; then
  echo "$name@$version is already on npm, skipping"
  exit 0
fi
if ! npm publish --provenance --access public; then
  echo "Failed to publish $name@$version. Ensure npm Trusted Publishing (OIDC) is configured for this package at https://www.npmjs.com/package/$name/access (repo: ${GITHUB_REPOSITORY:-thecomputerplumbers/expoflare}, workflow: release.yml)." >&2
  exit 1
fi
