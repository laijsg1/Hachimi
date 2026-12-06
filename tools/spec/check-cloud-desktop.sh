#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/check-models.sh"
prepare_model CloudDesktopControl cloud_desktop
check_negative Naive_ConsumeAttach NoAttachRace
check_negative Naive_MovedOrStaleRef NoEffectOnMovedOrStaleRef
check_negative Naive_SameLeaseTimer SameLeaseSocketPreserved
check_negative Naive_StaleFocus NoStaleFocus
check_negative Naive_StaleGateway NoStaleGateway
check_negative Naive_StaleUnfence NoStaleUnfence
check_negative Naive_Unfenced NoRealWorkerInputOverlap
check_negative Naive_VaultRace NoVaultRace
check_negative Naive_ViewFocusRace InputGateSafety
# Each lane checks independent configurations, with one deterministic TLC worker.
# Large temporal graphs need more heap than RouterResident's compact state space.
fixed_lane() (
  model_heap=1536m
  final_liveness=1
  local lane="$work/$1"
  mkdir "$lane"
  cp "$model.tla" "${model}_"*.cfg "$lane/"
  cd "$lane"
  check_fixed "$@" || exit 1
  mv "${prefix}_"*.out "$work/"
)
fixed_lane Fixed_Core &
lane1=$!
fixed_lane Fixed_MultiDevice &
lane2=$!
fixed_lane Fixed_Vault Fixed_Progress Fixed_ViewFocus &
lane3=$!
fixed_lane Fixed_StaleFocus Fixed_Recovery &
lane4=$!
lane_status=0
for pid in "$lane1" "$lane2" "$lane3" "$lane4"; do
  wait "$pid" || lane_status=$?
done
[[ $lane_status == 0 ]] || exit "$lane_status"
finish_model
