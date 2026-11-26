const backgroundApprovalMs = 15 * 60_000

export function routinePermissionLifetime(configured?: number) {
  return Math.min(configured ?? backgroundApprovalMs, backgroundApprovalMs)
}
