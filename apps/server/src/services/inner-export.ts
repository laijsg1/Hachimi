import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import type { MemoryCategory } from '@hachimi/protocol'
import { ambientGrants } from '../db/ambient.ts'
import type { AmbientGrant } from '../db/ambient.ts'
import {
  createOnlineSnapshot,
  openLiveGrantChecker,
  openSnapshotReadOnly,
  readWhitelistedInnerSlice,
} from '../db/inner-export.ts'
import type {
  ExportedAmbientAlertMeta,
  ExportedAmbientGrantMeta,
  ExportedAmbientNoticeMeta,
  ExportedWatchMeta,
  PainPointFlag,
} from '../db/inner-export.ts'
import { createOutboundHttp } from '../security/outbound-http.ts'
import { defaultVaultKeysPath } from '../security/vault-keys.ts'
import { createVaultStore } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { ambientConnectorPort } from './ambient-composio.ts'
import type { AppsOauth } from './apps-oauth.ts'
import { createComposioApps } from './composio-apps.ts'
import { connectorCredentials } from './connector-credentials.ts'
import { connectorRegistry } from './connector-registry.ts'
import { gatewayAppsOptions } from './gateway-apps.ts'
import type { McpBroker } from './mcp-broker.ts'

export type ExportConnector =
  | 'gmail'
  | 'googlecalendar'
  | 'googledrive'
  | 'github'
  | 'notion'
  | 'linear'
  | 'slack'
  | 'confluence'
  | 'outlook'
  | 'todoist'

export type ExportDriveFormat = 'docs' | 'slides' | 'sheets' | 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'text'

export type RawExportRecord = {
  sourceRecordId: string
  connector: ExportConnector
  subject: string
  snippet?: string
  body: string
  recordedAt: string
  sender?: string
  senderName?: string
  direction?: 'inbound' | 'outbound'
  thread?: string
  repository?: string
  private?: boolean
  sourceKind?: 'github_star' | 'github_own_repo' | 'github_issue'
  timeUnknown?: boolean
  listRank?: number
  repoUpdatedAt?: string
  driveFormat?: ExportDriveFormat
  starred?: boolean
  modifiedByMe?: boolean
  viewedRecently?: boolean
  emptySnippet?: boolean
  isPromoOrOtp?: boolean
}

export type RawExportConversationTurn = {
  role: 'user' | 'assistant' | 'tool' | 'subsession'
  text: string
  timestamp?: string
}

export type RawExportMemoryItem = {
  id: string
  category: MemoryCategory
  factKey: string
  content: string
}

export type RawExportConversation = {
  sourceConversationId: string
  painPointTags?: PainPointFlag[]
  turns: RawExportConversationTurn[]
  activeMemory?: RawExportMemoryItem[]
}

export type RawExportBundle = {
  version: 1
  batchId: string
  exportedAt: string
  windowDays: number
  ownGithubOwners: string[]
  records: RawExportRecord[]
  conversations: RawExportConversation[]
  ambientMetadata: {
    grants: ExportedAmbientGrantMeta[]
    watches: ExportedWatchMeta[]
    alerts: ExportedAmbientAlertMeta[]
    notices: ExportedAmbientNoticeMeta[]
  }
  stats: {
    conversationCount: number
    painPointConversationCount: number
    memoryItemCount: number
    recordCount: number
    composioStatus: 'disabled' | 'ok' | 'vault_locked' | 'vault_unconfigured' | 'partial'
  }
}

export type ConnectorReaderInput = {
  snapshotPath: string
  afterMs: number
  untilMs: number
  signal: AbortSignal
  onDiagnostic: (message: string) => void
}

export type ConnectorReader = (input: ConnectorReaderInput) => Promise<{
  records: RawExportRecord[]
  status?: RawExportBundle['stats']['composioStatus']
}>

export type ExportInnerRawBundleOptions = {
  dbPath: string
  days: number
  nowMs?: number
  batchId?: string
  includeComposio?: boolean
  dataDir?: string
  vaultKeysPath?: string
  tempParentDir?: string
  env?: NodeJS.ProcessEnv
  credentials?: readonly string[]
  signal?: AbortSignal
  connectorReader?: ConnectorReader
  isGrantActive?: (grant: AmbientGrant) => boolean
  onDiagnostic?: (message: string) => void
  maxPagesPerGrant?: number
  maxRecordsPerGrant?: number
  maxDetailFetchesPerGrant?: number
}

const VALID_DRIVE_FORMATS = new Set<ExportDriveFormat>([
  'docs', 'slides', 'sheets', 'docx', 'pptx', 'xlsx', 'pdf', 'text',
])

const CONNECTOR_BY_TOOLKIT_OR_LABEL = new Map<string, ExportConnector>([
  ['gmail', 'gmail'],
  ['google calendar', 'googlecalendar'],
  ['googlecalendar', 'googlecalendar'],
  ['google drive', 'googledrive'],
  ['googledrive', 'googledrive'],
  ['github', 'github'],
  ['notion', 'notion'],
  ['linear', 'linear'],
  ['slack', 'slack'],
  ['confluence', 'confluence'],
  ['outlook', 'outlook'],
  ['todoist', 'todoist'],
])

function resolveConnectorKind(sourceLabel: string | undefined, toolName: string): ExportConnector | undefined {
  const fromLabel = sourceLabel ? CONNECTOR_BY_TOOLKIT_OR_LABEL.get(sourceLabel.trim().toLowerCase()) : undefined
  if (fromLabel) return fromLabel
  const prefix = toolName.split('_', 1)[0]?.toLowerCase()
  return prefix ? CONNECTOR_BY_TOOLKIT_OR_LABEL.get(prefix) : undefined
}

function asReadOnlyVault(vault: VaultStore): VaultStore {
  const denyWrite = (): never => {
    throw new Error('inner_export_read_only_vault')
  }
  return {
    assertReady: () => vault.assertReady(),
    status: () => vault.status(),
    write: denyWrite,
    writeRevision: denyWrite,
    collectEntries: denyWrite,
    use: (binding, version, consume) => vault.use(binding, version, consume),
    remove: denyWrite,
    withSecrets: (scrub) => vault.withSecrets(scrub),
    rotate: denyWrite,
    resetLockedStore: denyWrite,
  }
}

function parseTimestampIso(raw: string | undefined, fallbackMs: number): string {
  if (!raw) return new Date(fallbackMs).toISOString()
  if (/^\d{10,13}$/u.test(raw)) {
    const ms = Number(raw) * (raw.length === 10 ? 1000 : 1)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(fallbackMs).toISOString()
}

function makeDefaultBatchId(nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:.]/gu, '').slice(0, 15) + 'Z'
  return `vps-${stamp}-${randomUUID().slice(0, 6)}`
}

async function readLiveComposioRecords(input: {
  sourceDbPath: string
  snapshotPath: string
  afterMs: number
  untilMs: number
  signal: AbortSignal
  dataDir: string
  vaultKeysPath: string
  env: NodeJS.ProcessEnv
  credentials: readonly string[]
  isGrantActive?: (grant: AmbientGrant) => boolean
  onDiagnostic: (message: string) => void
  maxPagesPerGrant: number
  maxRecordsPerGrant: number
  maxDetailFetchesPerGrant: number
}): Promise<{ records: RawExportRecord[]; status: RawExportBundle['stats']['composioStatus'] }> {
  const rawVault = createVaultStore(input.dataDir, input.vaultKeysPath)
  const vaultState = rawVault.status().status
  if (vaultState !== 'ready') {
    input.onDiagnostic(`inner-export: vault status is '${vaultState}'; skipping live Composio pull`)
    return {
      records: [],
      status: vaultState === 'locked' ? 'vault_locked' : 'vault_unconfigured',
    }
  }

  const readOnlyVault = asReadOnlyVault(rawVault)
  const appsOpts = gatewayAppsOptions(input.env)
  const outbound = createOutboundHttp({
    isolated: false,
    localMode: input.env.HACHIMI_LOCAL_MODE === '1',
    env: input.env,
  })
  const readOnlyBroker = {
    publishConnector: () => undefined,
    disconnectAccount: () => undefined,
    connectorBudget: () => ({ usedBytes: 0, maxBytes: 0, remainingBytes: 0, overBudget: false, count: 0 }),
  } as unknown as McpBroker
  const readOnlyOauth = {
    cancel: () => undefined,
    start: () => {
      throw new Error('inner_export_read_only_oauth')
    },
    complete: async () => {
      throw new Error('inner_export_read_only_oauth')
    },
    bindLocalPort: () => undefined,
  } as unknown as AppsOauth

  const snapshotDb = openSnapshotReadOnly(input.snapshotPath)
  const liveGrantChecker = input.isGrantActive ? undefined : openLiveGrantChecker(input.sourceDbPath)
  const checkGrantStillActive = (grant: AmbientGrant): boolean => {
    if (input.isGrantActive) return input.isGrantActive(grant)
    return liveGrantChecker ? liveGrantChecker.isGrantActive(grant) : false
  }

  try {
    const composio = createComposioApps(
      {
        db: snapshotDb,
        vault: readOnlyVault,
        broker: readOnlyBroker,
        outbound,
        oauth: readOnlyOauth,
        credentials: connectorCredentials(readOnlyVault),
        registry: connectorRegistry(readOnlyBroker, () => []),
      },
      appsOpts.composioTestBase,
      appsOpts.composioBrokerUrl,
      appsOpts.composioBrokerRegistrationToken,
    )

    const port = ambientConnectorPort(
      readOnlyVault,
      composio.ambientAccounts,
      () => input.onDiagnostic('inner-export: ambient read denied'),
      input.credentials,
      outbound,
    )

    const grants: AmbientGrant[] = ambientGrants(snapshotDb).filter((grant) => grant.enabled)
    const records: RawExportRecord[] = []
    let hadGrantFailure = false

    for (const grant of grants) {
      const binding = port.match(grant)
      if (!binding) continue
      const toolName = binding.binding.toolName
      let cursorToken: string | undefined
      const seenTokens = new Set<string>()
      let grantRecordCount = 0
      let grantDetailCount = 0

      const fenceGrant = () => {
        if (input.signal.aborted) throw new Error('inner_export_aborted')
        if (!checkGrantStillActive(grant)) {
          throw new Error('inner_export_grant_disabled_mid_export')
        }
      }

      try {
        for (let pageIndex = 0; pageIndex < input.maxPagesPerGrant; pageIndex++) {
          if (input.signal.aborted || grantRecordCount >= input.maxRecordsPerGrant) break
          fenceGrant()

          const page = await port.read(
            grant,
            toolName,
            { after: input.afterMs, until: input.untilMs, historical: true, ...(cursorToken && { token: cursorToken }) },
            input.signal,
            fenceGrant,
          )
          fenceGrant()

          const pageRecords: RawExportRecord[] = []
          for (const row of page.rows) {
            if (grantRecordCount + pageRecords.length >= input.maxRecordsPerGrant) break
            fenceGrant()
            const rowId = row.id
            if (!rowId) continue
            const meta = page.metadata?.(row)
            const repo = page.repository?.(row)
            const connector = resolveConnectorKind(meta?.sourceLabel, toolName)
            if (!connector) continue

            let detailText: string | undefined
            if (page.detail && grantDetailCount < input.maxDetailFetchesPerGrant) {
              grantDetailCount++
              try {
                detailText = await page.detail(row)
              } catch (error) {
                if (!checkGrantStillActive(grant)) {
                  throw new Error('inner_export_grant_disabled_mid_export')
                }
                input.onDiagnostic(
                  `inner-export: detail read failed for ${connector}:${rowId}: ${error instanceof Error ? error.message : String(error)}`,
                )
              }
              fenceGrant()
            }

            const driveFormat = connector === 'googledrive' && meta?.format && VALID_DRIVE_FORMATS.has(meta.format as ExportDriveFormat)
              ? (meta.format as ExportDriveFormat)
              : undefined

            const record: RawExportRecord = {
              sourceRecordId: `${connector}:${grant.accountId}:${rowId}`,
              connector,
              subject: row.subject ?? '',
              ...(row.snippet !== undefined ? { snippet: row.snippet } : {}),
              body: detailText ?? row.bodyText ?? row.snippet ?? row.subject ?? '',
              recordedAt: parseTimestampIso(row.updatedAt, input.untilMs),
              ...(meta?.sender ?? row.from ? { sender: meta?.sender ?? row.from } : {}),
              ...(meta?.direction ? { direction: meta.direction } : {}),
              ...(row.threadId ? { thread: row.threadId } : {}),
              ...(repo?.publicRepository ? { repository: repo.publicRepository } : {}),
              ...(repo?.isPrivate !== undefined ? { private: repo.isPrivate } : {}),
              ...(meta?.sourceKind ? { sourceKind: meta.sourceKind } : {}),
              ...(meta?.timeUnknown !== undefined ? { timeUnknown: meta.timeUnknown } : {}),
              ...(meta?.listRank !== undefined ? { listRank: meta.listRank } : {}),
              ...(meta?.repoUpdatedAt !== undefined ? { repoUpdatedAt: new Date(meta.repoUpdatedAt).toISOString() } : {}),
              ...(driveFormat ? { driveFormat } : {}),
              ...(meta?.starred ? { starred: true } : {}),
              ...(meta?.modifiedByMe ? { modifiedByMe: true } : {}),
              ...(meta?.viewedRecently ? { viewedRecently: true } : {}),
              ...(row.snippet !== undefined && row.snippet.trim() === '' ? { emptySnippet: true } : {}),
            }

            pageRecords.push(record)
          }

          fenceGrant()
          records.push(...pageRecords)
          grantRecordCount += pageRecords.length

          if (!page.next || seenTokens.has(page.next)) break
          seenTokens.add(page.next)
          cursorToken = page.next
        }
      } catch (error) {
        hadGrantFailure = true
        input.onDiagnostic(
          `inner-export: composio grant ${grant.id} read aborted/failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    return {
      records,
      status: hadGrantFailure ? 'partial' : 'ok',
    }
  } finally {
    liveGrantChecker?.close()
    snapshotDb.close()
  }
}

export async function exportInnerRawBundle(options: ExportInnerRawBundleOptions): Promise<RawExportBundle> {
  if (!Number.isInteger(options.days) || options.days <= 0 || options.days > 3650) {
    throw new Error(`Invalid days option: ${options.days}. Expected integer in 1..3650.`)
  }
  const nowMs = options.nowMs ?? Date.now()
  const afterMs = nowMs - options.days * 86_400_000
  const env = options.env ?? process.env
  const onDiagnostic = options.onDiagnostic ?? ((msg: string) => {
    process.stderr.write(msg + '\n')
  })
  const signal = options.signal ?? new AbortController().signal
  const batchId = options.batchId ?? makeDefaultBatchId(nowMs)
  const resolvedDbPath = resolve(options.dbPath)
  const dataDir = resolve(options.dataDir ?? env.HACHIMI_DATA_DIR ?? dirname(resolvedDbPath))
  const vaultKeysPath = options.vaultKeysPath ?? env.HACHIMI_VAULT_KEYS_PATH ?? defaultVaultKeysPath

  const snapshot = await createOnlineSnapshot(resolvedDbPath, options.tempParentDir)
  try {
    const slice = readWhitelistedInnerSlice(snapshot.snapshotPath, { days: options.days, nowMs })

    let records: RawExportRecord[] = []
    let composioStatus: RawExportBundle['stats']['composioStatus'] = 'disabled'

    if (options.includeComposio !== false) {
      if (options.connectorReader) {
        const external = await options.connectorReader({
          snapshotPath: snapshot.snapshotPath,
          afterMs,
          untilMs: nowMs,
          signal,
          onDiagnostic,
        })
        records = external.records
        composioStatus = external.status ?? 'ok'
      } else {
        const live = await readLiveComposioRecords({
          sourceDbPath: resolvedDbPath,
          snapshotPath: snapshot.snapshotPath,
          afterMs,
          untilMs: nowMs,
          signal,
          dataDir,
          vaultKeysPath,
          env,
          credentials: options.credentials ?? [env.HACHIMI_AUTH_TOKEN ?? '', env.HACHIMI_VAULT_OPS_TOKEN ?? ''].filter(Boolean),
          isGrantActive: options.isGrantActive,
          onDiagnostic,
          maxPagesPerGrant: options.maxPagesPerGrant ?? 5,
          maxRecordsPerGrant: options.maxRecordsPerGrant ?? 200,
          maxDetailFetchesPerGrant: options.maxDetailFetchesPerGrant ?? 60,
        })
        records = live.records
        composioStatus = live.status
      }
    }

    const conversations: RawExportConversation[] = slice.conversations
      .filter((conv) => conv.messages.length > 0)
      .map((conv) => {
        const firstTurnMs = Math.min(
          ...conv.messages.map((msg) => msg.createdAtMs),
          ...conv.turns.map((turn) => turn.startedAtMs),
        )
        const activeMemory: RawExportMemoryItem[] = slice.memoryItems
          .filter((item) => item.createdAtMs <= firstTurnMs)
          .map((item) => ({
            id: item.id,
            category: item.category,
            factKey: item.factKey,
            content: item.content,
          }))

        return {
          sourceConversationId: conv.sessionId,
          painPointTags: conv.painPointFlags,
          turns: conv.messages.map((msg) => ({
            role: msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : 'subsession',
            text: msg.text,
            timestamp: new Date(msg.createdAtMs).toISOString(),
          })),
          activeMemory,
        }
      })

    const ownGithubOwners = [...new Set(
      records
        .filter((rec) => rec.sourceKind === 'github_own_repo' && rec.repository?.includes('/'))
        .map((rec) => rec.repository!.split('/')[0]!),
    )]

    const painPointConversationCount = conversations.filter((conv) => (conv.painPointTags?.length ?? 0) > 0).length

    return {
      version: 1,
      batchId,
      exportedAt: new Date(nowMs).toISOString(),
      windowDays: options.days,
      ownGithubOwners,
      records,
      conversations,
      ambientMetadata: slice.ambient,
      stats: {
        conversationCount: conversations.length,
        painPointConversationCount,
        memoryItemCount: slice.memoryItems.length,
        recordCount: records.length,
        composioStatus,
      },
    }
  } finally {
    await snapshot.cleanup()
  }
}
