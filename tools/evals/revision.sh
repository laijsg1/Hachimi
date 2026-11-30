#!/usr/bin/env bash
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"
revision_dir="$1"
scope=(apps packages deploy tools/evals package.json pnpm-lock.yaml tsconfig.json tsconfig.base.json eslint.config.mjs .dependency-cruiser.cjs .gitignore ':(exclude)tools/evals/datasets/local/**')
git rev-parse HEAD > "$revision_dir/commit"
git diff --binary HEAD -- "${scope[@]}" > "$revision_dir/changes.patch"
git ls-files --others --exclude-standard -z -- "${scope[@]}" > "$revision_dir/untracked"
if [[ -s "$revision_dir/untracked" ]]; then
  LC_ALL=C tar -cf "$revision_dir/untracked.tar" --null -T "$revision_dir/untracked"
fi
git ls-files --cached --others --exclude-standard -z -- "${scope[@]}" > "$revision_dir/paths"
