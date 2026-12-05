#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/check-models.sh"
prepare_model WorkerSessionCache worker_session_cache
check_negative Naive_Watermark NoLostMemoryDeltaOnResumeCancel
check_negative Naive_ColdCancel NoReadyAfterColdCancel
check_negative Naive_LateReceipt NoSteerReplayAfterUncertainWrite
check_negative Naive_Privacy NoForgottenMemoryInResumedSession
check_fixed Fixed
finish_model
