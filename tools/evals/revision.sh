#!/usr/bin/env bash
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"
revision_dir="$1"
shift
split="dev"
split_count=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --split=*)
      split_count=$((split_count + 1))
      split="${1#--split=}"
      if [[ -z "$split" || "$split" == --* ]]; then
        echo "Missing option --split" >&2
        exit 1
      fi
      shift
      ;;
    --split)
      split_count=$((split_count + 1))
      if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
        echo "Missing option --split" >&2
        exit 1
      fi
      split="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
if [[ "$split_count" -gt 1 ]]; then
  echo "Duplicate option --split" >&2
  exit 1
fi
scope=(apps packages deploy tools/evals package.json pnpm-lock.yaml tsconfig.json tsconfig.base.json eslint.config.mjs .dependency-cruiser.cjs .gitignore ':(exclude)tools/evals/datasets/local/**')
if [[ "$split" != "holdout" ]]; then
  scope+=(':(exclude)tools/evals/datasets/holdout/**')
fi
git rev-parse HEAD > "$revision_dir/commit"
if [[ "$split" == "holdout" ]]; then
  if [[ -n "$(git status --porcelain -- "${scope[@]}")" ]]; then
    printf 'dirty\n' > "$revision_dir/changes.patch"
    : > "$revision_dir/untracked"
    git ls-files --cached -z -- "${scope[@]}" > "$revision_dir/paths"
    exit 0
  fi
fi
git diff --binary HEAD -- "${scope[@]}" > "$revision_dir/changes.patch"
git ls-files --others --exclude-standard -z -- "${scope[@]}" > "$revision_dir/untracked"
if [[ -s "$revision_dir/untracked" ]]; then
  LC_ALL=C tar -cf "$revision_dir/untracked.tar" --null -T "$revision_dir/untracked"
fi
git ls-files --cached --others --exclude-standard -z -- "${scope[@]}" > "$revision_dir/paths"
