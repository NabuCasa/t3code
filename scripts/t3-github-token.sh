#!/usr/bin/env bash
# Store one fine-grained PAT per GitHub owner in the Linux desktop keyring.
set +x
set -euo pipefail
export LC_ALL=C
action=store
if [[ ${1:-} == --remove ]]; then
  action=clear
  shift
fi
if [[ $# != 1 || ! $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$ ]]; then
  echo "Usage: t3-github-token [--remove] OWNER" >&2
  exit 2
fi
owner=${1,,}
attributes=(application t3code-devcontainer owner "$owner")
if [[ $action == clear ]]; then
  exec secret-tool clear "${attributes[@]}"
fi
echo "Choose only the repositories needed for $owner and check the permissions before generating."
echo "https://github.com/settings/personal-access-tokens/new?name=T3-$owner&target_name=$owner&contents=write&issues=write&pull_requests=write&actions=write&statuses=read"
unset token
IFS= read -rs -p "Fine-grained token for $owner (hidden): " token </dev/tty
echo >&2
if [[ ! $token =~ ^github_pat_[a-zA-Z0-9_]+$ ]]; then
  echo "Expected a fine-grained GitHub token." >&2
  exit 1
fi
printf %s "$token" | secret-tool store --label="T3 GitHub - $owner" "${attributes[@]}"
