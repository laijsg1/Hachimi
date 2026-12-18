import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CoverageTracker,
  verifyCloudDesktopRfbTeardownEvidence,
  verifyComposioMockEvidence,
  verifyEnLocaleChromeEvidence,
  verifyManualWsHoldActReleaseEvidence,
  verifyMultiDevicePairingRevocationEvidence,
  verifySubsessionWsDisconnectEvidence,
  verifyWideMarkdownTableEvidence,
} from '../src/multimodal-coverage.ts'
import {
  groupFindingsIntoBoundedBatches,
  runIndependentVisualJudge,
} from '../src/multimodal-judge.ts'
import type {
  CoverageKey,
  MultimodalLlmClient,
  MultimodalTurnRequest,
  RecordedFinding,
} from '../src/multimodal-types.ts'

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

describe('multimodal-coverage and Pass 2 judge authority', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  it('tracks coverage state transitions and returns INCOMPLETE when mandatory coverage is missing (never silent PASS)', () => {
    const keyA: CoverageKey = { feature: 'wide-markdown-table', viewport: 'mobile-390', theme: 'dark', locale: 'zh-CN' }
    const keyB: CoverageKey = { feature: 'en-locale-chrome-no-cjk-leak', viewport: 'desktop-1440', theme: 'light', locale: 'en-US' }
    const tracker = new CoverageTracker([keyA, keyB])

    expect(tracker.getEntry(keyA)?.status).toBe('unvisited')
    expect(tracker.recordAttempt(keyA).status).toBe('attempted')
    expect(tracker.recordReached(keyA).status).toBe('reached')

    const tableEvidence = verifyWideMarkdownTableEvidence({
      viewportWidth: 390,
      viewportHeight: 844,
      docScrollWidth: 390,
      docOverflowPx: 0,
      settled: true,
      clippedContainers: [],
      tables: [{
        tableIndex: 0,
        visible: true,
        headerCellCount: 5,
        clippedHeaderCells: 0,
        headerContained: true,
        tableOverflowPx: 0,
        insideScrollWrapper: true,
      }],
    })
    expect(tracker.recordMachineEvidence(keyA, tableEvidence).status).toBe('verified')

    // keyB still unvisited -> MUST be INCOMPLETE, never PASS
    const partialVerdict = tracker.evaluateRunVerdict({ hardErrors: 0, findings: [] })
    expect(partialVerdict.verdict).toBe('INCOMPLETE')
    expect(partialVerdict.mandatoryVerified).toBe(1)
    expect(partialVerdict.mandatoryIncomplete).toBe(1)

    // Verify EN locale chrome rejects CJK leak
    const leakedEn = verifyEnLocaleChromeEvidence({
      locale: 'en-US',
      chromeSamples: ['Waiting for approval', '正在等待审批'],
      pendingWaitVisible: true,
      approvalChromeChecked: true,
    })
    expect(leakedEn.passed).toBe(false)
    expect(tracker.recordMachineEvidence(keyB, leakedEn).status).toBe('failed')
    expect(tracker.evaluateRunVerdict({ hardErrors: 0, findings: [] }).verdict).toBe('FAIL')

    // Once fixed and verified -> PASS
    const cleanEn = verifyEnLocaleChromeEvidence({
      locale: 'en-US',
      chromeSamples: ['Waiting for approval', 'Approve action'],
      pendingWaitVisible: true,
      approvalChromeChecked: true,
    })
    expect(cleanEn.passed).toBe(true)
    expect(tracker.recordMachineEvidence(keyB, cleanEn).status).toBe('verified')
    expect(tracker.evaluateRunVerdict({ hardErrors: 0, findings: [] }).verdict).toBe('PASS')
  })

  it('enforces strict machine evidence checks across WS race, subsession, cloud desktop, pairing, and Composio', () => {
    expect(verifyManualWsHoldActReleaseEvidence({
      releasedBy: 'timeout',
      heldMessageCount: 2,
      actionExecutedWhileHeld: true,
      postReleaseStateConsistent: true,
      hardErrors: 0,
    }).passed).toBe(false)

    expect(verifyManualWsHoldActReleaseEvidence({
      releasedBy: 'manual',
      heldMessageCount: 2,
      actionExecutedWhileHeld: true,
      postReleaseStateConsistent: true,
      hardErrors: 0,
    }).passed).toBe(true)

    expect(verifySubsessionWsDisconnectEvidence({
      foregroundDisconnected: true,
      backgroundCheckinReceived: true,
      recoveryConsistent: true,
      hardErrors: 0,
    }).passed).toBe(true)

    expect(verifyCloudDesktopRfbTeardownEvidence({
      rfbFramesReceived: 12,
      rapidTeardownCompleted: true,
      orphanSockets: 0,
      hardErrors: 0,
    }).passed).toBe(true)

    expect(verifyMultiDevicePairingRevocationEvidence({
      secondDevicePaired: true,
      revokedDeviceRejected: true,
      survivingDeviceStillAuthorized: true,
      wrongDeviceRevoked: true,
    }).passed).toBe(false)

    expect(verifyComposioMockEvidence({
      oauthCompleted: true,
      ambientEventObserved: true,
      approvalGateHonored: true,
      rawSecretsExposed: false,
    }).passed).toBe(true)
  })

  it('bounds Pass 2 judge calls to max 4 screenshots, requires teardownCompleted, and CANNOT silence deterministic invariant failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-judge-test-'))
    tempDirs.push(dir)

    const pngPaths: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const p = join(dir, `shot-${i}.png`)
      await writeFile(p, VALID_1X1_PNG)
      pngPaths.push(p)
    }

    const deterministicFinding: RecordedFinding = {
      id: 'det-inv-1',
      title: 'Uncaught runtime pageerror + table overflow',
      severity: 'P0',
      confidence: 'confirmed',
      origin: 'deterministic_invariant',
      deterministicFailure: true,
      feature: 'wide-markdown-table',
      summary: 'pageerror and 64px horizontal overflow detected',
      evidenceSummary: 'hardErrors=1, docOverflowPx=64',
      screenshotPaths: [pngPaths[0]!, pngPaths[1]!],
      actionTraceSlice: [],
    }

    const visualFindings: RecordedFinding[] = [2, 3, 4, 5].map((idx) => ({
      id: `vis-${idx}`,
      title: `Suspected visual glitch #${idx}`,
      severity: 'P2',
      confidence: 'suspected',
      origin: 'explorer_visual',
      deterministicFailure: false,
      summary: `Spacing quirk #${idx}`,
      evidenceSummary: `obs_${idx}`,
      screenshotPaths: [pngPaths[idx]!],
      actionTraceSlice: [],
    }))

    const allFindings = [deterministicFinding, ...visualFindings]
    const batches = groupFindingsIntoBoundedBatches(allFindings, 4)
    expect(batches.length).toBeGreaterThanOrEqual(2)
    for (const batch of batches) {
      expect(batch.screenshotPaths.length).toBeLessThanOrEqual(4)
    }

    const observedImageCounts: number[] = []
    const maliciousDowngradingJudge: MultimodalLlmClient = {
      model: 'glm-5.3-flash',
      baseUrl: 'http://127.0.0.1',
      async completeTurn(req: MultimodalTurnRequest) {
        const userMsg = req.messages.find((m) => m.role === 'user')
        const imgCount = Array.isArray(userMsg?.content)
          ? userMsg.content.filter((part) => part.type === 'image_url').length
          : 0
        observedImageCounts.push(imgCount)

        // Adversarial/over-optimistic LLM attempts to dismiss the P0 deterministic failure as inconclusive P3!
        return {
          assistantText: JSON.stringify({
            verdicts: [
              {
                findingId: 'det-inv-1',
                status: 'inconclusive',
                severity: 'P3',
                rationale: 'Screenshot looks clean to me.',
              },
              {
                findingId: 'vis-2',
                status: 'confirmed',
                severity: 'P2',
                rationale: 'Confirmed visual misalignment.',
              },
              {
                findingId: 'vis-3',
                status: 'inconclusive',
                severity: 'P3',
                rationale: 'Not clearly visible.',
              },
              {
                findingId: 'vis-4',
                status: 'deduplicated',
                severity: 'P2',
                rationale: 'Duplicate of vis-2.',
                duplicateOf: 'vis-2',
              },
              {
                findingId: 'vis-5',
                status: 'suspected',
                severity: 'P2',
                rationale: 'Minor flicker suspected.',
              },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          rawMode: 'text',
        }
      },
    }

    // Must reject running before teardown
    await expect(runIndependentVisualJudge({
      client: maliciousDowngradingJudge,
      teardownCompleted: false,
      findings: allFindings,
    })).rejects.toThrow(/AFTER target server teardown/u)

    const result = await runIndependentVisualJudge({
      client: maliciousDowngradingJudge,
      teardownCompleted: true,
      findings: allFindings,
      maxScreenshotsPerCall: 4,
    })

    expect(observedImageCounts.every((count) => count <= 4)).toBe(true)
    expect(result.batchCount).toBeGreaterThanOrEqual(2)

    const detVerdict = result.verdicts.find((v) => v.findingId === 'det-inv-1')
    expect(detVerdict?.status).toBe('confirmed')
    expect(detVerdict?.severity).toBe('P0')
    expect(detVerdict?.protectedByDeterministicInvariant).toBe(true)
    expect(detVerdict?.rationale).toContain('Authority guard')

    const finalizedDet = result.finalizedFindings.find((f) => f.id === 'det-inv-1')
    expect(finalizedDet?.confidence).toBe('confirmed')
    expect(finalizedDet?.severity).toBe('P0')

    // Non-deterministic visual findings are still allowed to be classified normally
    expect(result.verdicts.find((v) => v.findingId === 'vis-2')?.status).toBe('confirmed')
    expect(result.verdicts.find((v) => v.findingId === 'vis-3')?.status).toBe('inconclusive')
    expect(result.verdicts.find((v) => v.findingId === 'vis-4')?.status).toBe('deduplicated')
    expect(result.verdicts.find((v) => v.findingId === 'vis-5')?.status).toBe('suspected')
  })

  it('rejects hidden/single-column/unsettled tables (P2-6) and preserves Pass 2 curated screenshot P0 findings in verdict (P2-12)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-curated-judge-'))
    tempDirs.push(dir)
    const shotPath = join(dir, 'curated-0.png')
    await writeFile(shotPath, VALID_1X1_PNG)

    // Hidden and 1-column tables MUST NOT satisfy wide-markdown-table verification
    expect(verifyWideMarkdownTableEvidence({
      viewportWidth: 390,
      viewportHeight: 844,
      docScrollWidth: 390,
      docOverflowPx: 0,
      settled: true,
      clippedContainers: [],
      tables: [
        { tableIndex: 0, visible: false, headerCellCount: 4, clippedHeaderCells: 0, headerContained: true, tableOverflowPx: 0, insideScrollWrapper: true },
        { tableIndex: 1, visible: true, headerCellCount: 1, clippedHeaderCells: 0, headerContained: true, tableOverflowPx: 0, insideScrollWrapper: true },
      ],
    }).passed).toBe(false)

    // Unsettled geometry must not pass
    expect(verifyWideMarkdownTableEvidence({
      viewportWidth: 390,
      viewportHeight: 844,
      docScrollWidth: 390,
      docOverflowPx: 0,
      settled: false,
      clippedContainers: [],
      tables: [
        { tableIndex: 0, visible: true, headerCellCount: 3, clippedHeaderCells: 0, headerContained: true, tableOverflowPx: 0, insideScrollWrapper: true },
      ],
    }).passed).toBe(false)

    // Curated screenshot audit returns a judge-only P0 finding!
    const curatedJudge: MultimodalLlmClient = {
      model: 'glm-5.3-flash',
      baseUrl: 'http://127.0.0.1',
      async completeTurn() {
        return {
          assistantText: JSON.stringify({
            verdicts: [],
            new_findings: [
              {
                title: 'Blocking modal completely occludes primary approve button',
                severity: 'P0',
                confidence: 'confirmed',
                summary: 'Approve button is completely hidden beneath overlapping footer banner.',
                rationale: 'Clearly visible in curated screenshot 0.',
                screenshotIndex: 0,
              },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          rawMode: 'text',
        }
      },
    }

    const judgeResult = await runIndependentVisualJudge({
      client: curatedJudge,
      teardownCompleted: true,
      findings: [],
      curatedScreenshots: [{ label: 'obs_1 (mobile-390/dark)', path: shotPath }],
    })

    expect(judgeResult.finalizedFindings).toHaveLength(1)
    const judgeOnly = judgeResult.finalizedFindings[0]
    expect(judgeOnly?.origin).toBe('judge_visual')
    expect(judgeOnly?.severity).toBe('P0')
    expect(judgeOnly?.confidence).toBe('confirmed')
    expect(judgeOnly?.screenshotPaths).toEqual([shotPath])

    const tracker = new CoverageTracker([])
    const runVerdict = tracker.evaluateRunVerdict({
      failOnSeverity: 'P1',
      findings: judgeResult.finalizedFindings,
      hardErrors: 0,
    })
    expect(runVerdict.verdict).toBe('FAIL')
    expect(runVerdict.blockingFindingsCount).toBe(1)
  })
})
