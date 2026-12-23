#!/usr/bin/env bash
# Output for GITHUB_ENV. Only numbered betas may use the prerelease channel.
set -eu

version=${1:?expected package version}
if [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo NPM_TAG=latest
  echo GH_PRERELEASE=false
elif [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]]; then
  echo NPM_TAG=beta
  echo GH_PRERELEASE=true
else
  echo "Unsupported release version $version" >&2
  exit 1
fi
