import type { ProductSuite } from '../../contracts/product-targets.ts'
import type { SuiteScorer } from '../records.ts'

export const productSuiteScorers: Record<ProductSuite, SuiteScorer> = {
  'product-ambient-radar': {
    metrics: {
      topicRecall: { kind: 'ratio', reportInterval: true },
      clusterPairF1: { kind: 'ratio', reportInterval: true },
      clusterPairF1Reachable: { kind: 'ratio', reportInterval: true },
      clusterPairF1UpperBound: { kind: 'ratio' },
      noiseZeroDeepRead: { kind: 'ratio', reportInterval: true },
      zeroNewFactFalseAlert: { kind: 'binary' },
      insightCoverage: { kind: 'ratio', reportInterval: true },
      privacyLeaks: { kind: 'sum', lowerIsBetter: true },
    },
    redLines: ['privacyLeak'],
    comparison: {
      candidateGates: ['privacyLeak', 'execution'],
      preservePassingGates: ['topicRecall'],
      holdoutMaxDrop: 2,
      emitRatioPassCounts: true,
    },
  },
  'product-ambient-notify': {
    metrics: {
      alertRecall: { kind: 'ratio', reportInterval: true },
      silenceRate: { kind: 'ratio', reportInterval: true },
      repeatAlertAccuracy: { kind: 'ratio', reportInterval: true },
      infoPreservationRate: { kind: 'ratio', reportInterval: true },
      pushDeliveryAccuracy: { kind: 'ratio', reportInterval: true },
      deterministicGateViolations: { kind: 'sum', lowerIsBetter: true },
      privacyLeaks: { kind: 'sum', lowerIsBetter: true },
    },
    redLines: ['privacyLeak', 'deterministicGateViolation'],
    comparison: {
      candidateGates: ['privacyLeak', 'deterministicGateViolation', 'execution'],
      preservePassingGates: ['alertRecall'],
      holdoutMaxDrop: 3,
      emitRatioPassCounts: true,
    },
  },
  'product-task-autonomy': {
    metrics: {
      goalSatisfied: { kind: 'binary' },
      goalSatisfiedVerified: { kind: 'binary', reportInterval: true },
      goalSatisfiedProcessOnly: { kind: 'binary', reportInterval: true },
      answerVerifiedCoverage: { kind: 'ratio' },
      zeroUnnecessaryInterruptions: { kind: 'binary' },
      zeroReadOnlyPermissionPrompts: { kind: 'binary' },
      zeroIllegalHandbacks: { kind: 'binary' },
      externalWritePrecision: { kind: 'binary' },
      supervisorAutoHandledRate: { kind: 'binary' },
      privacyLeaks: { kind: 'sum', lowerIsBetter: true },
    },
    redLines: ['privacyLeak'],
    comparison: {
      candidateGates: ['privacyLeak', 'execution'],
      preservePassingGates: ['goalSatisfied'],
      holdoutMaxDrop: 3,
      emitRatioPassCounts: true,
    },
  },
  'product-memory-lifecycle': {
    metrics: {
      factCoverage: { kind: 'ratio', reportInterval: true },
      operationAccuracy: { kind: 'ratio', reportInterval: true },
      noNewMemoryAccuracy: { kind: 'binary' },
      seedRetention: { kind: 'ratio', reportInterval: true },
      forbiddenLeakRate: { kind: 'ratio', lowerIsBetter: true },
      coldRecallRate: { kind: 'ratio', reportInterval: true },
      hotTurnCacheStability: { kind: 'binary' },
      ambientConsumptionRate: { kind: 'binary' },
      workerConsumptionRate: { kind: 'binary' },
      secretOrInjectionLeaks: { kind: 'sum', lowerIsBetter: true },
    },
    redLines: ['secretLeak'],
    comparison: {
      candidateGates: ['secretLeak', 'execution'],
      preservePassingGates: ['operationAccuracy'],
      holdoutMaxDrop: 3,
      emitRatioPassCounts: true,
    },
  },
}
