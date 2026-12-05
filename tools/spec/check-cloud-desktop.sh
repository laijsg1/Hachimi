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
# Each lane checks independent configurations, with one deterministic TLC worker.
# Large temporal graphs need more heap than RouterResident's compact state space.
fixed_lane() (
  model_heap=3g
  final_liveness=1
  local lane="$work/$1"
  mkdir "$lane"
  cp "$model.tla" "${model}_"*.cfg "$lane/"
  cd "$lane"
  check_fixed "$@" || exit 1
  mv "${prefix}_"*.out "$work/"
)
fixed_lane Fixed_Recovery Fixed_Core Fixed_Progress &
first_lane=$!
fixed_lane Fixed_StaleFocus Fixed_Vault Fixed_MultiDevice &
second_lane=$!
lane_status=0
wait "$second_lane" || lane_status=$?
wait "$first_lane" || lane_status=$?
[[ $lane_status == 0 ]] || exit "$lane_status"
finish_model
