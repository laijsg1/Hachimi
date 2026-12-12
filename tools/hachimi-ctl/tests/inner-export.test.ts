import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scrubRawBatch } from '../../evals/src/core/inner-scrub.ts'
import { parseRawExportBundle, pullRawFromVps } from '../src/inner-eval/pull-raw.ts'
import type { RawExportBundle } from '../src/inner-eval/pull-raw.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const tempDirs: string[] = []

async function makeOutsideTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-pull-raw-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function sampleBundle(batchId: string): RawExportBundle {
  return {
    version: 1,
    batchId,
    exportedAt: '2026-12-01T00:00:00.000Z',
    windowDays: 14,
    ownGithubOwners: ['example-owner'],
    records: [
      {
        sourceRecordId: 'gmail:acc-1:msg-1',
        connector: 'gmail',
        subject: 'Meeting notes from Alice',
        snippet: 'Let us meet tomorrow',
        body: 'Full email body from example-org',
        recordedAt: '2026-11-30T12:00:00.000Z',
        sender: 'alice@example.org',
        direction: 'inbound',
      },
    ],
    conversations: [
      {
        sourceConversationId: 'sess-1',
        painPointTags: ['short_corrective_followup'],
        turns: [
          { role: 'user', text: 'Check logs', timestamp: '2026-11-30T10:00:00.000Z' },
          { role: 'assistant', text: 'Checked wrong service', timestamp: '2026-11-30T10:00:05.000Z' },
          { role: 'user', text: '不对，看 api 服务', timestamp: '2026-11-30T10:00:20.000Z' },
        ],
        activeMemory: [
          { id: 'mem-1', category: 'preference', factKey: 'lang', content: 'Prefers concise replies' },
        ],
      },
    ],
    ambientMetadata: {
      grants: [],
      watches: [],
      alerts: [],
      notices: [],
    },
    stats: {
      conversationCount: 1,
      painPointConversationCount: 1,
      memoryItemCount: 1,
      recordCount: 1,
      composioStatus: 'ok',
    },
  }
}

describe('pullRawFromVps (local SSH wrapper)', () => {
  it('rejects missing required host / key / user / remoteDir without hardcoded defaults', async () => {
    const outDir = await makeOutsideTempDir()
    const cleanEnv: NodeJS.ProcessEnv = {}

    await expect(
      pullRawFromVps({ outputDir: outDir, env: cleanEnv, sshKey: '/tmp/test.key', serviceUser: 'svc', remoteDir: '/opt/app' }),
    ).rejects.toThrow(/HACHIMI_VPS_HOST/u)

    await expect(
      pullRawFromVps({ outputDir: outDir, env: cleanEnv, host: '203.0.113.10', serviceUser: 'svc', remoteDir: '/opt/app' }),
    ).rejects.toThrow(/HACHIMI_VPS_SSH_KEY/u)

    await expect(
      pullRawFromVps({ outputDir: outDir, env: cleanEnv, host: '203.0.113.10', sshKey: '/tmp/test.key', remoteDir: '/opt/app' }),
    ).rejects.toThrow(/HACHIMI_VPS_SERVICE_USER/u)

    await expect(
      pullRawFromVps({ outputDir: outDir, env: cleanEnv, host: '203.0.113.10', sshKey: '/tmp/test.key', serviceUser: 'svc' }),
    ).rejects.toThrow(/HACHIMI_VPS_REMOTE_DIR/u)
  })

  it('rejects shell metacharacters and traversal in SSH arguments', async () => {
    const outDir = await makeOutsideTempDir()
    const base = {
      host: '203.0.113.10',
      sshKey: '/tmp/test.key',
      serviceUser: 'hachimi_svc',
      remoteDir: '/opt/hachimi',
      outputDir: outDir,
      env: {},
      commandRunner: vi.fn(),
    }

    await expect(pullRawFromVps({ ...base, host: '203.0.113.10;rm -rf /' })).rejects.toThrow(/Invalid VPS host/u)
    await expect(pullRawFromVps({ ...base, host: '-oProxyCommand=evil' })).rejects.toThrow(/Invalid VPS host/u)
    await expect(pullRawFromVps({ ...base, serviceUser: 'svc;id' })).rejects.toThrow(/Invalid service user/u)
    await expect(pullRawFromVps({ ...base, remoteDir: '/opt/hachimi/../etc' })).rejects.toThrow(/Invalid remote directory/u)
    await expect(pullRawFromVps({ ...base, batchId: '../escape' })).rejects.toThrow(/Invalid batchId/u)
    expect(base.commandRunner).not.toHaveBeenCalled()
  })

  it('rejects outputDir inside the git repository or test-results', async () => {
    const insideRepo = join(REPO_ROOT, 'raw-staging-forbidden')
    const base = {
      host: '203.0.113.10',
      sshKey: '/tmp/test.key',
      serviceUser: 'hachimi_svc',
      remoteDir: '/opt/hachimi',
      env: {},
      commandRunner: vi.fn(),
    }

    await expect(pullRawFromVps({ ...base, outputDir: insideRepo })).rejects.toThrow(/outside the git repository/u)
    await expect(
      pullRawFromVps({ ...base, outputDir: join(tmpdir(), 'test-results', 'batch-1') }),
    ).rejects.toThrow(/outside the git repository/u)
    expect(base.commandRunner).not.toHaveBeenCalled()
  })

  it('invokes ssh via stubbed commandRunner, writes 0700/0600 raw-bundle.json atomically, and feeds scrubRawBatch', async () => {
    const rootDir = await makeOutsideTempDir()
    const outDir = join(rootDir, 'raw-staging', 'batch-test-42')
    const innerDir = join(rootDir, 'inner')
    const bundle = sampleBundle('batch-test-42')

    const stubRunner = vi.fn(async (command: string, args: string[]) => {
      expect(command).toBe('ssh')
      expect(args).toContain('-i')
      expect(args).toContain('/tmp/fake-id-ed25519')
      expect(args).toContain('ops_user@203.0.113.10')
      const remoteCmd = args.at(-1)!
      expect(remoteCmd).toContain('sudo')
      expect(remoteCmd).toContain('hachimi_svc')
      expect(remoteCmd).toContain('/opt/hachimi/apps/server/src/http/inner-export-cli.ts')
      expect(remoteCmd).toContain('--days')
      expect(remoteCmd).toContain('21')
      expect(remoteCmd).toContain('--no-composio')
      return {
        exitCode: 0,
        output: JSON.stringify(bundle),
        errors: '',
      }
    })

    const result = await pullRawFromVps({
      host: '203.0.113.10',
      sshKey: '/tmp/fake-id-ed25519',
      sshUser: 'ops_user',
      serviceUser: 'hachimi_svc',
      remoteDir: '/opt/hachimi',
      days: 21,
      noComposio: true,
      batchId: 'batch-test-42',
      outputDir: outDir,
      env: {},
      commandRunner: stubRunner,
    })

    expect(stubRunner).toHaveBeenCalledTimes(1)
    const canonicalOutDir = await realpath(outDir)
    expect(result.rawBundlePath).toBe(join(canonicalOutDir, 'raw-bundle.json'))

    const dirStat = await stat(canonicalOutDir)
    expect(dirStat.mode & 0o777).toBe(0o700)

    const fileStat = await stat(result.rawBundlePath)
    expect(fileStat.mode & 0o777).toBe(0o600)

    const loaded = JSON.parse(await readFile(result.rawBundlePath, 'utf8')) as RawExportBundle
    expect(loaded).toEqual(bundle)

    // Verify exported bundle feeds directly into scrubRawBatch without errors
    const scrubbed = await scrubRawBatch(loaded, {
      rawStagingDir: join(rootDir, 'scrub-staging'),
      innerDir,
      appendToExisting: false,
    })
    expect(scrubbed.totalRecords).toBe(1)
    expect(scrubbed.candidates).toHaveLength(2)
  })

  it('strictly projects only allowlisted fields in parseRawExportBundle and rejects secret-named keys', () => {
    const base = sampleBundle('batch-strict-1')
    const polluted = {
      ...base,
      unexpectedRootField: 'should-be-dropped',
      records: [
        {
          ...base.records[0]!,
          extraRecordField: 'drop-me',
        },
      ],
      conversations: [
        {
          ...base.conversations[0]!,
          extraConvField: 'drop-me',
          turns: [
            { ...base.conversations[0]!.turns[0]!, extraTurnField: 'drop-me' },
          ],
          activeMemory: [
            { ...base.conversations[0]!.activeMemory![0]!, extraMemField: 'drop-me' },
          ],
        },
      ],
      ambientMetadata: {
        grants: [
          {
            id: 'g-1',
            connectorKind: 'composio',
            accountId: 'acc-1',
            label: 'Work Gmail',
            grantedReadTools: ['GMAIL_FETCH_EMAILS'],
            allowedScope: 'gmail_inbox_sent_v3',
            scopeHint: 'Inbox',
            grantGeneration: 1,
            intervalMs: 900000,
            enabled: true,
            lastSyncAtMs: null,
            lastStatus: 'ready',
            createdAtMs: 1000,
            updatedAtMs: 2000,
            unexpectedGrantExtra: 'drop-me-too',
          },
        ],
        watches: [],
        alerts: [],
        notices: [],
        extraAmbientSection: ['drop-me'],
      },
      stats: {
        ...base.stats,
        extraStatsField: 999,
      },
    }

    const projected = parseRawExportBundle(polluted)
    const serialized = JSON.stringify(projected)
    expect(serialized).not.toContain('should-be-dropped')
    expect(serialized).not.toContain('drop-me')
    expect(serialized).not.toContain('unexpectedGrantExtra')
    expect(serialized).not.toContain('extraAmbientSection')
    expect(serialized).not.toContain('extraStatsField')
    expect(projected.ambientMetadata.grants).toHaveLength(1)
    expect(Object.keys(projected.ambientMetadata.grants[0]!)).not.toContain('unexpectedGrantExtra')

    expect(() => parseRawExportBundle({
      ...base,
      ambientMetadata: {
        ...base.ambientMetadata,
        grants: [{ connected_account_id: 'secret-leak' }],
      },
    })).toThrow(/forbidden secret-like key/u)

    expect(() => parseRawExportBundle({
      ...base,
      records: [{ ...base.records[0]!, access_token: 'tok-123' }],
    })).toThrow(/forbidden secret-like key/u)
  })
})
