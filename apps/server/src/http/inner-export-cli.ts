import { parseArgs } from 'node:util'
import { exportInnerRawBundle } from '../services/inner-export.ts'

const CLI_HELP = [
  'Usage: node apps/server/src/http/inner-export-cli.ts [options]',
  'Options:',
  '  --days <n>          Number of recent days to export (default: 14, range: 1..3650)',
  '  --db <path>         Path to Hachimi SQLite database (or HACHIMI_DATABASE)',
  '  --data-dir <path>   Path to data dir containing vault.enc (or HACHIMI_DATA_DIR / dirname(db))',
  '  --vault-keys <path> Path to vault.keys.json (or HACHIMI_VAULT_KEYS_PATH)',
  '  --batch-id <id>     Override batchId in RawExportBundle',
  '  --no-composio       Skip in-place Composio connector read',
  '  -h, --help          Show this help message on stderr',
].join('\n')

function parseDays(raw: string | undefined): number {
  if (raw === undefined) return 14
  if (!/^\d{1,4}$/u.test(raw)) {
    throw new Error(`Invalid --days value '${raw}': expected positive integer in 1..3650`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    throw new Error(`Invalid --days value '${raw}': expected integer in 1..3650`)
  }
  return value
}

export async function runInnerExportCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      days: { type: 'string' },
      db: { type: 'string' },
      'data-dir': { type: 'string' },
      'vault-keys': { type: 'string' },
      'batch-id': { type: 'string' },
      'no-composio': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })

  if (values.help) {
    process.stderr.write(CLI_HELP + '\n')
    return 0
  }

  const dbPath = (values.db ?? env.HACHIMI_DATABASE)?.trim()
  if (!dbPath) {
    throw new Error('Missing database path: pass --db <path> or set HACHIMI_DATABASE')
  }

  const days = parseDays(values.days)
  const bundle = await exportInnerRawBundle({
    dbPath,
    days,
    batchId: values['batch-id']?.trim() || undefined,
    dataDir: values['data-dir']?.trim() || undefined,
    vaultKeysPath: values['vault-keys']?.trim() || undefined,
    includeComposio: !values['no-composio'],
    env,
    onDiagnostic: (message) => {
      process.stderr.write(message + '\n')
    },
  })

  process.stdout.write(JSON.stringify(bundle) + '\n')
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await runInnerExportCli(process.argv.slice(2), process.env)
  } catch (error) {
    process.stderr.write(`inner-export-cli error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
