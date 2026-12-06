#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/check-models.sh"
prepare_model CdpDirectFence cdp_direct
check_negative Naive_EarlyWakeRevert NoWorkerOnHumanScope
check_negative Naive_HumanInputOverlap NoHumanInputWorkerOverlap
check_fixed Fixed
finish_model
