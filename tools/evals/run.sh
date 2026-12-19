#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

split="dev"
split_count=0
dataset_dir=""
dataset_dir_count=0
prev_split=""
prev_dataset_dir=""
conflicting_flags=0

args=("$@")
i=0
while [[ $i -lt ${#args[@]} ]]; do
  arg="${args[$i]}"
  case "$arg" in
    --split=*)
      val="${arg#--split=}"
      if [[ -z "$val" || "$val" == --* ]]; then
        echo "Missing option --split" >&2
        exit 1
      fi
      split_count=$((split_count + 1))
      if [[ "$split_count" -gt 1 && "$val" != "$prev_split" ]]; then
        conflicting_flags=1
      fi
      prev_split="$val"
      split="$val"
      i=$((i + 1))
      ;;
    --split)
      if [[ $((i + 1)) -ge ${#args[@]} ]]; then
        echo "Missing option --split" >&2
        exit 1
      fi
      val="${args[$((i + 1))]}"
      if [[ -z "$val" || "$val" == --* ]]; then
        echo "Missing option --split" >&2
        exit 1
      fi
      split_count=$((split_count + 1))
      if [[ "$split_count" -gt 1 && "$val" != "$prev_split" ]]; then
        conflicting_flags=1
      fi
      prev_split="$val"
      split="$val"
      i=$((i + 2))
      ;;
    --dataset-dir=*)
      val="${arg#--dataset-dir=}"
      if [[ -z "$val" || "$val" == --* ]]; then
        echo "Missing option --dataset-dir" >&2
        exit 1
      fi
      dataset_dir_count=$((dataset_dir_count + 1))
      if [[ "$dataset_dir_count" -gt 1 && "$val" != "$prev_dataset_dir" ]]; then
        conflicting_flags=1
      fi
      prev_dataset_dir="$val"
      dataset_dir="$val"
      i=$((i + 1))
      ;;
    --dataset-dir)
      if [[ $((i + 1)) -ge ${#args[@]} ]]; then
        echo "Missing option --dataset-dir" >&2
        exit 1
      fi
      val="${args[$((i + 1))]}"
      if [[ -z "$val" || "$val" == --* ]]; then
        echo "Missing option --dataset-dir" >&2
        exit 1
      fi
      dataset_dir_count=$((dataset_dir_count + 1))
      if [[ "$dataset_dir_count" -gt 1 && "$val" != "$prev_dataset_dir" ]]; then
        conflicting_flags=1
      fi
      prev_dataset_dir="$val"
      dataset_dir="$val"
      i=$((i + 2))
      ;;
    *)
      i=$((i + 1))
      ;;
  esac
done

if [[ "$conflicting_flags" -ne 0 || "$split_count" -gt 1 || "$dataset_dir_count" -gt 1 ]]; then
  echo "Duplicate or conflicting --split / --dataset-dir option" >&2
  exit 2
fi

if ! node --input-type=module -e '
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [isolationPath, scriptDir, split, datasetDir] = process.argv.slice(1);
const { assertDatasetPathAllowedForSplit } = await import(pathToFileURL(isolationPath).href);
const targets = [];
if (datasetDir) {
  targets.push([split, datasetDir]);
  if (split !== "local") targets.push([split, join(datasetDir, split)]);
} else if (split === "local" && process.env.HACHIMI_EVAL_LOCAL_DIR) {
  targets.push([split, process.env.HACHIMI_EVAL_LOCAL_DIR]);
} else {
  targets.push([split, join(scriptDir, "datasets", split)]);
}
if (process.env.HACHIMI_EVAL_LOCAL_DIR && split !== "local") {
  targets.push(["local", process.env.HACHIMI_EVAL_LOCAL_DIR]);
}
for (const [s, p] of targets) {
  await assertDatasetPathAllowedForSplit(s, p);
}
' "$script_dir/src/core/holdout-isolation.ts" "$script_dir" "$split" "$dataset_dir"; then
  exit 2
fi

eval_revision="$(mktemp -d)"
trap 'rm -rf "$eval_revision"' EXIT
bash "$script_dir/revision.sh" "$eval_revision" "$@"
node "$script_dir/src/cli.ts" run --revision "$eval_revision" "$@"
