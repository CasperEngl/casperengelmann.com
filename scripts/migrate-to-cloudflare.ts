/// <reference types="bun" />
/**
 * Copies a full EmDash SQLite snapshot (and its uploads) into Cloudflare D1
 * and R2, then proves every row arrived.
 *
 *   bun scripts/migrate-to-cloudflare.ts --snapshot prod.db --database <d1-name> \
 *     [--cache <kv-namespace-id>] [--uploads ./uploads --bucket <r2-name>] [--dry-run]
 *
 * Repeatable: each run replaces everything in the target D1 database, so a
 * rehearsal and the final run use the same command.
 *
 * D1 rejects the raw `.dump` (PRAGMA, BEGIN/COMMIT, writes to sqlite_schema),
 * so the SQL is generated table by table:
 *   1. drop everything the target holds (it may have auto-migrated empty);
 *   2. create the ordinary tables and insert their rows;
 *   3. create indexes, then the FTS5 search tables with their rows copied
 *      as-is, then triggers last so the inserts above don't fire them.
 * `--cache` empties EmDash's KV object cache afterwards, which otherwise keeps
 * serving what the site read before the import for up to an hour.
 * Verification compares each table's rows by value (`quote()` renders blobs
 * such as passkey public keys as hex) and each upload's SHA-256.
 */
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    snapshot: { type: 'string' },
    database: { type: 'string' },
    uploads: { type: 'string' },
    bucket: { type: 'string' },
    cache: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
})

const { snapshot, database, uploads: uploadsDir, bucket, cache } = args
if (!snapshot || !database) {
  console.error(
    'Usage: --snapshot <file.db> --database <d1-name> [--uploads <dir> --bucket <r2-name>] [--dry-run]',
  )
  process.exit(1)
}
if (Boolean(uploadsDir) !== Boolean(bucket)) {
  console.error('--uploads and --bucket go together.')
  process.exit(1)
}

interface SchemaRow {
  readonly type: 'table' | 'index' | 'trigger' | 'view'
  readonly name: string
  readonly tbl_name: string
  readonly sql: string | null
}

const FTS_PREFIX = '_emdash_fts_'
// FTS5 keeps its index in these shadow tables; creating the virtual table
// recreates them.
const FTS_SHADOW = /_(data|idx|content|docsize|config)$/

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
const str = (value: string) => `'${value.replaceAll("'", "''")}'`

// 1. Work on a copy, with the SQL fixes the Railway boot script (start-prod.sh)
//    applied at every start, so D1 gets the shape the old server ran with.
const workDir = mkdtempSync(join(tmpdir(), 'cf-migrate-'))
const sourcePath = join(workDir, 'source.db')
copyFileSync(snapshot, sourcePath)
const source = new Database(sourcePath)
source.exec(`
  UPDATE _emdash_fields
  SET type = 'string', widget = 'date:date',
      validation = '{"pattern":"^\\\\d{4}-\\\\d{2}-\\\\d{2}$"}'
  WHERE type = 'date';
  UPDATE _emdash_collections
  SET supports = CASE
        WHEN EXISTS (SELECT 1 FROM json_each(_emdash_collections.supports) WHERE value = 'preview')
        THEN supports ELSE json_insert(supports, '$[#]', 'preview') END,
      url_pattern = '/'
  WHERE slug IN ('experience', 'projects');
`)

const schema = source
  .query<SchemaRow, []>(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid",
  )
  .all()

const isFtsVirtual = (row: SchemaRow) =>
  row.type === 'table' &&
  row.name.startsWith(FTS_PREFIX) &&
  /CREATE VIRTUAL TABLE/i.test(row.sql ?? '')
const ftsTables = schema.filter(isFtsVirtual)
const isFtsShadow = (row: SchemaRow) =>
  row.type === 'table' &&
  ftsTables.some(
    (fts) =>
      row.name.startsWith(fts.name) &&
      FTS_SHADOW.test(row.name.slice(fts.name.length)),
  )
const plainTables = schema.filter(
  (row) => row.type === 'table' && !isFtsVirtual(row) && !isFtsShadow(row),
)
const indexes = schema.filter(
  (row) =>
    row.type === 'index' &&
    row.sql &&
    !ftsTables.some((fts) => row.tbl_name.startsWith(fts.name)),
)
const triggers = schema.filter((row) => row.type === 'trigger' && row.sql)
const views = schema.filter((row) => row.type === 'view' && row.sql)
const verifiedTables = [...plainTables, ...ftsTables].map((row) => row.name)

function columns(db: Database, table: string) {
  return db
    .query<{ name: string }, []>(
      `SELECT name FROM pragma_table_info(${str(table)})`,
    )
    .all()
    .map((column) => column.name)
}

/** Search rows keep their rowid: the triggers key them to content rowids. */
function insertStatements(table: string, { keepRowid = false } = {}) {
  const cols = columns(source, table)
  const selected = (keepRowid ? ['rowid', ...cols] : cols).map(
    (col) => `quote(${ident(col)})`,
  )
  const target = (
    keepRowid ? ['rowid', ...cols.map(ident)] : cols.map(ident)
  ).join(', ')
  return source
    .query<{ v: string }, []>(
      `SELECT ${selected.join(` || ',' || `)} AS v FROM ${ident(table)}`,
    )
    .all()
    .map((row) => `INSERT INTO ${ident(table)}(${target}) VALUES (${row.v});`)
}

/** One line per row, `quote()`-rendered, sorted: identical on SQLite and D1. */
function fingerprintQuery(table: string, cols: ReadonlyArray<string>) {
  return `SELECT ${cols.map((col) => `quote(${ident(col)})`).join(` || '|' || `)} AS r FROM ${ident(table)} ORDER BY r`
}

function digest(lines: ReadonlyArray<string>) {
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

// 2. Generate the import SQL.
async function wrangler(argv: ReadonlyArray<string>) {
  const proc = Bun.spawn(['bunx', 'wrangler', ...argv], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0)
    throw new Error(
      `wrangler ${argv.slice(0, 3).join(' ')} failed:\n${stderr || stdout}`,
    )
  return stdout
}

// An arrow defined after the argument check keeps `database` narrowed.
const d1Query = async <T>(sql: string): Promise<T[]> => {
  const out = await wrangler([
    'd1',
    'execute',
    database,
    '--remote',
    '--json',
    '--command',
    sql,
  ])
  const parsed = JSON.parse(out) as Array<{ results: T[] }>
  return parsed.flatMap((batch) => batch.results)
}

// Newest first: a child table is dropped before the parent it references.
const existing = await d1Query<SchemaRow>(
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid DESC",
)
// Drop FTS virtual tables (which drop their shadows), then everything else.
const existingFts = existing.filter(isFtsVirtual)
const existingFtsShadow = existing.filter(
  (row) =>
    row.type === 'table' &&
    existingFts.some(
      (fts) =>
        row.name.startsWith(fts.name) &&
        FTS_SHADOW.test(row.name.slice(fts.name.length)),
    ),
)
const drops = [
  ...existing
    .filter((row) => row.type === 'trigger')
    .map((row) => `DROP TRIGGER IF EXISTS ${ident(row.name)};`),
  ...existing
    .filter((row) => row.type === 'view')
    .map((row) => `DROP VIEW IF EXISTS ${ident(row.name)};`),
  ...existingFts.map((row) => `DROP TABLE IF EXISTS ${ident(row.name)};`),
  ...existing
    .filter(
      (row) =>
        row.type === 'table' &&
        !existingFts.includes(row) &&
        !existingFtsShadow.includes(row),
    )
    .map((row) => `DROP TABLE IF EXISTS ${ident(row.name)};`),
]

const sql = [
  'PRAGMA defer_foreign_keys = true;',
  ...drops,
  ...plainTables.map((row) => `${row.sql};`),
  ...plainTables.flatMap((row) => insertStatements(row.name)),
  ...indexes.map((row) => `${row.sql};`),
  ...ftsTables.map((row) => `${row.sql};`),
  ...ftsTables.flatMap((row) =>
    insertStatements(row.name, { keepRowid: true }),
  ),
  ...views.map((row) => `${row.sql};`),
  ...triggers.map((row) => `${row.sql};`),
].join('\n')

const sqlPath = join(workDir, 'import.sql')
writeFileSync(sqlPath, sql)
console.log(
  `SQL: ${plainTables.length} tables, ${ftsTables.length} search tables, ${indexes.length} indexes, ${triggers.length} triggers, ${drops.length} drops → ${sqlPath}`,
)

// Uploads: relative path → SHA-256.
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(join(dir, entry.name))
      : [join(dir, entry.name)],
  )
}
const uploads = uploadsDir
  ? listFiles(uploadsDir)
      .filter((file) => !file.endsWith('.gitkeep'))
      .map((file) => ({
        key: relative(uploadsDir, file),
        file,
        sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      }))
  : []
const mimeByKey = new Map(
  source
    .query<{ storage_key: string; mime_type: string }, []>(
      'SELECT storage_key, mime_type FROM media',
    )
    .all()
    .map((row) => [row.storage_key, row.mime_type]),
)
console.log(`Uploads: ${uploads.length} files, ${mimeByKey.size} media rows`)

if (args['dry-run']) {
  console.log('Dry run: nothing written.')
  process.exit(0)
}

// 3. Import and copy.
await wrangler([
  'd1',
  'execute',
  database,
  '--remote',
  '--file',
  sqlPath,
  '--yes',
])
console.log('Imported into D1.')

for (const upload of uploads) {
  const contentType = mimeByKey.get(upload.key)
  if (!contentType)
    throw new Error(
      `No media row names ${upload.key}, so its content type is unknown.`,
    )
  await wrangler([
    'r2',
    'object',
    'put',
    `${bucket}/${upload.key}`,
    '--file',
    upload.file,
    '--content-type',
    contentType,
    '--remote',
  ])
}
if (uploads.length > 0) console.log(`Copied ${uploads.length} uploads to R2.`)

if (cache) {
  const keys = JSON.parse(
    await wrangler(['kv', 'key', 'list', '--namespace-id', cache, '--remote']),
  ) as Array<{ name: string }>
  if (keys.length > 0) {
    const keysPath = join(workDir, 'cache-keys.json')
    writeFileSync(keysPath, JSON.stringify(keys.map((key) => key.name)))
    await wrangler([
      'kv',
      'bulk',
      'delete',
      keysPath,
      '--namespace-id',
      cache,
      '--remote',
      '--force',
    ])
  }
  console.log(`Cleared ${keys.length} object-cache keys.`)
}

// 4. Verify.
const failures: string[] = []
for (const table of verifiedTables) {
  const cols = columns(source, table)
  const local = source
    .query<{ r: string }, []>(fingerprintQuery(table, cols))
    .all()
    .map((row) => row.r)
  const remote = (
    await d1Query<{ r: string }>(fingerprintQuery(table, cols))
  ).map((row) => row.r)
  if (local.length !== remote.length || digest(local) !== digest(remote)) {
    failures.push(
      `${table}: ${local.length} rows locally, ${remote.length} in D1, contents ${digest(local) === digest(remote) ? 'match' : 'differ'}`,
    )
  }
}
for (const upload of uploads) {
  const tmp = join(workDir, 'download')
  await wrangler([
    'r2',
    'object',
    'get',
    `${bucket}/${upload.key}`,
    '--file',
    tmp,
    '--remote',
  ])
  const sha256 = createHash('sha256').update(readFileSync(tmp)).digest('hex')
  if (sha256 !== upload.sha256)
    failures.push(`upload ${upload.key}: checksum differs`)
}
const remoteTriggers = await d1Query<{ n: number }>(
  "SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'",
)
if (remoteTriggers[0]?.n !== triggers.length) {
  failures.push(
    `triggers: ${triggers.length} locally, ${remoteTriggers[0]?.n} in D1`,
  )
}

if (failures.length > 0) {
  console.error(`❌ ${failures.length} mismatches:\n${failures.join('\n')}`)
  process.exit(1)
}
console.log(
  `✅ ${verifiedTables.length} tables match by value, ${uploads.length} uploads match by SHA-256, ${triggers.length} triggers present.`,
)
