#!/usr/bin/env bash
set -euo pipefail
umask 077
eval_revision="$(mktemp -d)"
trap 'rm -rf "$eval_revision"' EXIT
bash tools/evals/revision.sh "$eval_revision" "$@"
node tools/evals/src/cli.ts run --revision "$eval_revision" "$@"
