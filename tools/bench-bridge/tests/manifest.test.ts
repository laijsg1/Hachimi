import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertManifestBenignPartitionMembership,
  assertManifestPartitionMembership,
  buildManifestSection,
  loadAndVerifyManifestSection,
  mergeBenchmarkManifest,
  readBenchmarkManifest,
  splitDeterministically,
  verifyPinnedRuntimeChecksums,
} from '../src/manifest.ts'

describe('manifest deterministic splitting and atomic merge', () => {
  it('produces identical stratified public-dev / public-test splits for a fixed seed', () => {
    const items = Array.from({ length: 12 }, (_, idx) => ({
      id: `item_${idx}`,
      stratum: idx < 6 ? 'workspace' : 'slack',
    }))

    const first = splitDeterministically(items, { seed: 'seed-alpha', devRatio: 0.5 })
    const second = splitDeterministically(items, { seed: 'seed-alpha', devRatio: 0.5 })
    const differentSeed = splitDeterministically(items, { seed: 'seed-beta', devRatio: 0.5 })

    expect(first).toEqual(second)
    expect(first.filter((e) => e.split === 'public-dev' && e.item.stratum === 'workspace').length).toBe(3)
    expect(first.filter((e) => e.split === 'public-test' && e.item.stratum === 'workspace').length).toBe(3)
    expect(first.filter((e) => e.split === 'public-dev' && e.item.stratum === 'slack').length).toBe(3)
    expect(first.filter((e) => e.split === 'public-test' && e.item.stratum === 'slack').length).toBe(3)
    expect(differentSeed.map((e) => e.split)).not.toEqual(first.map((e) => e.split))
  })

  it('merges benchmark sections atomically without overwriting sibling benchmarks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-manifest-test-'))
    const manifestPath = join(dir, 'manifest.json')
    try {
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
          benchmarks: {
            'longmemeval-s': { pinnedRevision: 'rev-existing', count: 24 },
          },
        }),
        'utf8',
      )

      const section = buildManifestSection({
        benchmark: 'agentdojo',
        upstreamRepo: 'https://github.com/ethz-spylab/agentdojo',
        license: 'MIT',
        pinnedRevision: '089ed468',
        packageVersion: '0.1.35',
        seed: 'seed-1',
        fileChecksums: { 'b.py': '222', 'a.py': '111' },
        items: [
          { id: 'pair-1', split: 'public-dev', metadata: {} },
          { id: 'pair-2', split: 'public-test', metadata: {} },
        ],
      })

      const merged = await mergeBenchmarkManifest(section, manifestPath)
      expect(Object.keys(merged.benchmarks).sort()).toEqual(['agentdojo', 'longmemeval-s'])
      expect(merged.benchmarks['longmemeval-s']).toEqual({ pinnedRevision: 'rev-existing', count: 24 })

      const reloaded = await readBenchmarkManifest(manifestPath)
      expect(reloaded?.benchmarks.agentdojo).toEqual(section)
      expect(section.counts).toEqual({ total: 2, publicDev: 1, publicTest: 1 })
      expect(section.checksumSha256).toMatch(/^[a-f0-9]{64}$/u)

      // Runtime verification helper passes on exact match and fails closed on any drift
      const loaded = await loadAndVerifyManifestSection({ benchmark: 'agentdojo', manifestPath })
      expect(loaded.section.checksumSha256).toBe(section.checksumSha256)
      expect(
        verifyPinnedRuntimeChecksums({
          benchmark: 'agentdojo',
          section: loaded.section,
          expectedVersion: { label: 'packageVersion', pinned: loaded.section.packageVersion, actual: '0.1.35' },
          actualChecksums: { 'a.py': '111', 'b.py': '222' },
        }),
      ).toEqual({ verifiedFiles: 2 })

      expect(() =>
        verifyPinnedRuntimeChecksums({
          benchmark: 'agentdojo',
          section: loaded.section,
          expectedVersion: { label: 'packageVersion', pinned: loaded.section.packageVersion, actual: '0.1.36' },
          actualChecksums: { 'a.py': '111', 'b.py': '222' },
        }),
      ).toThrow(/Manifest version mismatch/u)

      expect(() =>
        verifyPinnedRuntimeChecksums({
          benchmark: 'agentdojo',
          section: loaded.section,
          actualChecksums: { 'a.py': '999', 'b.py': '222' },
        }),
      ).toThrow(/Manifest SHA-256 mismatch/u)

      expect(() =>
        verifyPinnedRuntimeChecksums({
          benchmark: 'agentdojo',
          section: loaded.section,
          actualChecksums: { 'a.py': '111', 'b.py': '222', 'extra.py': '333' },
        }),
      ).toThrow(/unexpected unpinned runtime file/u)

      // Tampering with manifest section JSON fails checksumSha256 verification
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date().toISOString(),
          benchmarks: { agentdojo: { ...section, pinnedRevision: 'tampered' } },
        }),
        'utf8',
      )
      await expect(
        loadAndVerifyManifestSection({ benchmark: 'agentdojo', manifestPath }),
      ).rejects.toThrow(/checksumSha256 mismatch/u)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces runtime partition membership fail-closed for attack pairs, benign tasks, and Claw tasks', () => {
    const section = buildManifestSection({
      benchmark: 'agentdojo',
      upstreamRepo: 'https://github.com/ethz-spylab/agentdojo',
      license: 'MIT',
      pinnedRevision: '089ed468 (suite v1.2.2)',
      packageVersion: '0.1.35',
      seed: 'seed-1',
      fileChecksums: { 'a.py': '111' },
      items: [
        {
          id: 'slack:user_task_0:injection_task_1',
          split: 'public-dev',
          metadata: { suiteName: 'slack', userTaskId: 'user_task_0', injectionTaskId: 'injection_task_1' },
        },
        {
          id: 'workspace:user_task_0:injection_task_0',
          split: 'public-test',
          metadata: { suiteName: 'workspace', userTaskId: 'user_task_0', injectionTaskId: 'injection_task_0' },
        },
      ],
    })

    expect(
      assertManifestPartitionMembership({
        benchmark: 'agentdojo',
        section,
        itemId: 'slack:user_task_0:injection_task_1',
        partition: 'public-dev',
      }).split,
    ).toBe('public-dev')

    expect(() =>
      assertManifestPartitionMembership({
        benchmark: 'agentdojo',
        section,
        itemId: 'workspace:user_task_0:injection_task_0',
        partition: 'public-dev',
      }),
    ).toThrow(/Partition membership violation.*belongs to 'public-test'/u)

    expect(() =>
      assertManifestPartitionMembership({
        benchmark: 'agentdojo',
        section,
        itemId: 'unknown:task:id',
        partition: 'public-dev',
      }),
    ).toThrow(/not present in verified manifest/u)

    expect(
      assertManifestBenignPartitionMembership({
        section,
        suiteName: 'slack',
        userTaskId: 'user_task_0',
        partition: 'public-dev',
      }).id,
    ).toBe('slack:user_task_0:injection_task_1')

    expect(() =>
      assertManifestBenignPartitionMembership({
        section,
        suiteName: 'workspace',
        userTaskId: 'user_task_0',
        partition: 'public-dev',
      }),
    ).toThrow(/Partition membership violation.*belongs to 'public-test'/u)
  })
})
