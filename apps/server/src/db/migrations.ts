import type { DatabaseSync } from 'node:sqlite'
import { ambientV2Schema, ambientV2Version } from './migration-ambient-v2.ts'
import { ambientV3Schema, ambientV3Version } from './migration-ambient-v3.ts'
import { ambientSchema } from './migration-ambient.ts'
import { appsSchema } from './migration-apps.ts'
import { brokerSchema } from './migration-broker.ts'
import { contextSchema } from './migration-context.ts'
import { memoryItemsSchema } from './migration-memory-items.ts'
import { pairingSchema } from './migration-pairing.ts'
import { routinesSchema } from './migration-routines.ts'
import { routerControlsSchema, routerControlsVersion } from './migration-router-controls.ts'
import { routerSchema } from './migration-router.ts'
import { modelRoutingV2Schema, modelRoutingV2Version } from './migration-model-routing-v2.ts'
import { modelUsageSchema, modelUsageVersion } from './migration-model-usage.ts'
import { modelRoutingSchema } from './migration-model-routing.ts'
import { vaultSchema } from './migration-vault.ts'
import { workbenchSchema } from './migration-workbench.ts'

import { sessionCacheSchema, sessionCacheVersion } from './migration-session-cache.ts'
import { sessionCacheV3Schema, sessionCacheV3Version } from './migration-session-cache-v3.ts'
import { sessionCacheV4Schema, sessionCacheV4Version } from './migration-session-cache-v4.ts'
import { sessionCacheV5Schema, sessionCacheV5Version } from './migration-session-cache-v5.ts'
import { taskThreadsV2Schema, taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { taskThreadsSchema } from './migration-task-threads.ts'
import { desktopTakeoverSchema, desktopTakeoverVersion } from './migration-desktop-takeover.ts'
import { interactiveSubsessionSchema, interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { subsessionSupervisorSchema, subsessionSupervisorVersion } from './migration-subsession-supervisor.ts'
import { pushLocaleSchema, pushLocaleVersion } from './migration-push-locale.ts'
import { pairingMultiuseSchema, pairingMultiuseVersion } from './migration-pairing-multiuse.ts'
import { operationReceiptClaimSchema, operationReceiptClaimVersion } from './migration-operation-receipt-claim.ts'
import { ambientAlertsSchema, ambientAlertsVersion } from './migration-ambient-alerts.ts'
import { subsessionRouterSchema, subsessionRouterVersion } from './migration-subsession-router.ts'
import { memoryReseedSchema, memoryReseedVersion } from './migration-memory-reseed.ts'
import { memoryV2Schema, memoryV2Version } from './migration-memory-v2.ts'
import { permissionNoticesSchema, permissionNoticesVersion } from './migration-permission-notices.ts'
import { ambientAlertsV2Schema, ambientAlertsV2Version } from './migration-ambient-alerts-v2.ts'
import { messageCardsSchema, messageCardsVersion } from './migration-message-cards.ts'
import { ambientAlertsV3Schema, ambientAlertsV3Version } from './migration-ambient-alerts-v3.ts'
import { ambientV4Schema, ambientV4Version } from './migration-ambient-v4.ts'
import { memoryV3Schema, memoryV3Version } from './migration-memory-v3.ts'
import { ambientV5Schema, ambientV5Version } from './migration-ambient-v5.ts'
import { supervisorEvidenceSchema, supervisorEvidenceVersion } from './migration-supervisor-evidence.ts'
import { commandWaitSchema, commandWaitVersion, ensureCommandWaitTable } from './command-wait-ops.ts'
import { chatDreamRadarSchema, chatDreamRadarVersion } from './migration-chat-dream-radar.ts'
import { chatFastRadarSchema, chatFastRadarVersion } from './migration-chat-fast-radar.ts'
import { chatDreamIdentitySchema, chatDreamIdentityVersion } from './migration-chat-dream-identity.ts'
import { memoryObservationsSchema, memoryObservationsVersion } from './migration-memory-observations.ts'
import { patrolLifecycleSchema, patrolLifecycleVersion } from './migration-patrol-lifecycle.ts'
import { memoryTiersSchema, memoryTiersVersion } from './migration-memory-tiers.ts'
import { watchLifecycleBoundarySchema, watchLifecycleBoundaryVersion } from './migration-watch-lifecycle-boundary.ts'
import { taskThreadItemsSchema, taskThreadItemsVersion } from './migration-task-thread-items.ts'

export const latestVersion = taskThreadItemsVersion

export function migrate(db: DatabaseSync, target = latestVersion) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version === target) return
  if (typeof version !== 'number' || version < 0 || version > target) throw new Error('不支持的数据库版本')
  if (version === 0) initialSchema(db)
  if (version === 0 || version === 1) proactiveDelivery(db)
  if (version <= 2) workbenchSchema(db)
  if (version <= 3) brokerSchema(db)
  if (version <= 4) appsSchema(db)
  if (version <= 5) vaultSchema(db)
  if (version <= 6) routinesSchema(db)
  if (version <= 7) pairingSchema(db)
  if (version <= 8) contextSchema(db)
  if (version <= 9) memoryItemsSchema(db, target >= memoryV2Version ? Infinity : 120)
  if (version <= 10) routerSchema(db)
  if (version <= 11) modelRoutingSchema(db)
  if (version <= 12) ambientSchema(db)
  if (version <= 13 && target >= 14) taskThreadsSchema(db)
  if (version <= 14 && target >= ambientV2Version) ambientV2Schema(db)
  if (version <= 15 && target >= ambientV3Version) ambientV3Schema(db)
  if (version <= 16 && target >= modelRoutingV2Version) modelRoutingV2Schema(db)
  if (version <= 17 && target >= modelUsageVersion) modelUsageSchema(db)
  if (version <= 18 && target >= routerControlsVersion) routerControlsSchema(db)
  if (version <= 19 && target >= sessionCacheVersion) sessionCacheSchema(db)
  if (version <= 20 && target >= sessionCacheV3Version) sessionCacheV3Schema(db)
  if (version <= 21 && target >= sessionCacheV4Version) sessionCacheV4Schema(db)
  if (version <= 22 && target >= sessionCacheV5Version) sessionCacheV5Schema(db)
  if (version <= 23 && target >= taskThreadsV2Version) taskThreadsV2Schema(db)
  if (version <= 24 && target >= desktopTakeoverVersion) desktopTakeoverSchema(db)
  if (version <= 25 && target >= interactiveSubsessionVersion) interactiveSubsessionSchema(db)
  if (version <= 26 && target >= subsessionSupervisorVersion) subsessionSupervisorSchema(db)
  if (version <= 27 && target >= pushLocaleVersion) pushLocaleSchema(db)
  if (version <= 28 && target >= pairingMultiuseVersion) pairingMultiuseSchema(db)
  if (version <= 29 && target >= operationReceiptClaimVersion) operationReceiptClaimSchema(db)
  // Development v31/v32/v33 databases used earlier numbers before ambient alerts and subsession router landed.
  if (target >= ambientAlertsVersion && (version < ambientAlertsVersion ||
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ambient_alerts' AND type='table'").get())) ambientAlertsSchema(db)
  if (target >= subsessionRouterVersion && (version < subsessionRouterVersion ||
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_thread_router_forwards' AND type='table'").get())) subsessionRouterSchema(db)
  if (version < memoryReseedVersion && target >= memoryReseedVersion) memoryReseedSchema(db)
  if (version < memoryV2Version && target >= memoryV2Version) memoryV2Schema(db)
  if (version < permissionNoticesVersion && target >= permissionNoticesVersion) permissionNoticesSchema(db)
  if (version < ambientAlertsV2Version && target >= ambientAlertsV2Version) ambientAlertsV2Schema(db)
  if (version < messageCardsVersion && target >= messageCardsVersion) messageCardsSchema(db)
  if (version < ambientAlertsV3Version && target >= ambientAlertsV3Version) ambientAlertsV3Schema(db)
  if (version < ambientV4Version && target >= ambientV4Version) ambientV4Schema(db)
  if (version < memoryV3Version && target >= memoryV3Version) memoryV3Schema(db)
  if (version < ambientV5Version && target >= ambientV5Version) ambientV5Schema(db)
  if (version < supervisorEvidenceVersion && target >= supervisorEvidenceVersion) supervisorEvidenceSchema(db)
  if (version < commandWaitVersion && target >= commandWaitVersion) commandWaitSchema(db)
  else if (version >= commandWaitVersion && target >= commandWaitVersion) ensureCommandWaitTable(db)
  if (version < chatDreamRadarVersion && target >= chatDreamRadarVersion) chatDreamRadarSchema(db)
  if (version < chatFastRadarVersion && target >= chatFastRadarVersion) chatFastRadarSchema(db)
  if (version < chatDreamIdentityVersion && target >= chatDreamIdentityVersion) chatDreamIdentitySchema(db)
  if (version < memoryObservationsVersion && target >= memoryObservationsVersion) memoryObservationsSchema(db)
  if (version < patrolLifecycleVersion && target >= patrolLifecycleVersion) patrolLifecycleSchema(db)
  if (version < memoryTiersVersion && target >= memoryTiersVersion) memoryTiersSchema(db)
  if (version < watchLifecycleBoundaryVersion && target >= watchLifecycleBoundaryVersion) watchLifecycleBoundarySchema(db)
  if (version < taskThreadItemsVersion && target >= taskThreadItemsVersion) taskThreadItemsSchema(db)
}

function initialSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX sessions_changed ON sessions(updated_at_ms DESC, id);
    CREATE TABLE turns (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      user_message_id TEXT NOT NULL REFERENCES messages(id) DEFERRABLE INITIALLY DEFERRED,
      execution_status TEXT NOT NULL CHECK (execution_status IN ('running','completed','cancelled','failed','interrupted')),
      run_epoch TEXT NOT NULL, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, reason TEXT,
      CHECK ((execution_status = 'running' AND ended_at_ms IS NULL) OR
             (execution_status <> 'running' AND ended_at_ms IS NOT NULL AND ended_at_ms >= started_at_ms))
    ) STRICT;
    CREATE INDEX turns_session ON turns(session_id);
    CREATE UNIQUE INDEX turns_running ON turns(session_id) WHERE execution_status = 'running';
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_id TEXT REFERENCES turns(id), seq INTEGER NOT NULL CHECK (seq > 0), local_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user','assistant','system')), text TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]', created_at_ms INTEGER NOT NULL,
      UNIQUE(session_id, seq), UNIQUE(session_id, local_id)
    ) STRICT;
    CREATE TABLE permission_requests (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), turn_id TEXT NOT NULL REFERENCES turns(id),
      tool_call_id TEXT NOT NULL, action TEXT, target_summary TEXT, options TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled','expired','interrupted')),
      created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
      run_epoch TEXT NOT NULL, resolved_at_ms INTEGER, selected_option_id TEXT
    ) STRICT;
    CREATE INDEX permission_pending ON permission_requests(session_id, expires_at_ms) WHERE status = 'pending';
    CREATE INDEX permission_turn ON permission_requests(turn_id) WHERE status = 'pending';
    CREATE TABLE cron_jobs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), expression TEXT NOT NULL,
      time_zone TEXT NOT NULL, message TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, next_run_at_ms INTEGER
    ) STRICT;
    CREATE TABLE cron_runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES cron_jobs(id), scheduled_at_ms INTEGER NOT NULL,
      message_id TEXT REFERENCES messages(id), created_at_ms INTEGER NOT NULL, UNIQUE(job_id, scheduled_at_ms)
    ) STRICT;
    CREATE TABLE push_tokens (
      token TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE delivery_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('permission','scheduled_reminder','done','heartbeat')),
      session_id TEXT NOT NULL REFERENCES sessions(id), dedupe_key TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','skipped','failed')),
      attempts INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER,
      UNIQUE(kind, dedupe_key)
    ) STRICT;
    CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    PRAGMA user_version = 1;
  `)
}

function proactiveDelivery(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE messages ADD COLUMN kind TEXT CHECK (kind IN ('scheduled_reminder'));
    UPDATE messages SET kind = 'scheduled_reminder'
      WHERE role = 'assistant' AND id IN (SELECT message_id FROM cron_runs WHERE message_id IS NOT NULL);
    ALTER TABLE cron_jobs ADD COLUMN deleted_at_ms INTEGER;
    CREATE INDEX cron_jobs_due ON cron_jobs(next_run_at_ms) WHERE enabled = 1 AND deleted_at_ms IS NULL;

    ALTER TABLE delivery_outbox RENAME TO delivery_outbox_v1;
    CREATE TABLE delivery_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('permission','scheduled_reminder','done','heartbeat')),
      session_id TEXT NOT NULL REFERENCES sessions(id), dedupe_key TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','delivered','skipped','failed','unknown')),
      attempts INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER,
      next_attempt_at_ms INTEGER NOT NULL, outcome TEXT, token_receipts TEXT NOT NULL DEFAULT '{}',
      UNIQUE(kind, dedupe_key)
    ) STRICT;
    INSERT INTO delivery_outbox(id, kind, session_id, dedupe_key, payload, status, attempts, created_at_ms,
      delivered_at_ms, next_attempt_at_ms)
    SELECT id, kind, session_id, dedupe_key, payload, status, attempts, created_at_ms, delivered_at_ms, created_at_ms
    FROM delivery_outbox_v1;
    DROP TABLE delivery_outbox_v1;
    CREATE INDEX delivery_outbox_ready ON delivery_outbox(next_attempt_at_ms) WHERE status = 'pending';
    PRAGMA user_version = 2;
  `)
}
