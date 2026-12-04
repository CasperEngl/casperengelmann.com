/// <reference types="bun" />
/**
 * Copies a full EmDash SQLite snapshot (and its uploads) into Cloudflare D1
 * and R2, then proves every row arrived.
 *
 *   bun scripts/migrate-to-cloudflare.ts --snapshot prod.db --database <d1-name> \
 *     [--cache <kv-namespace-id>] [--uploads ./uploads --bucket <r2-name>] \
 *     [--dry-run] [--keep-work-dir]
 *
 * `--database` is the D1 database's real name (`wrangler d1 list`; buckets:
 * `wrangler r2 bucket list`), not the
 * name in wrangler.jsonc: Alchemy names the resources per stage.
 *
 * Repeatable: each run replaces everything in the target D1 database, so a
 * rehearsal and the final run use the same command. Cost: one run of the
 * production snapshot writes about 21,600 D1 rows. On the free plan the whole
 * account gets 100,000 per UTC day, after which every D1 write is refused
 * (logins included), so plan rehearsals and scratch runs against that. R2 objects are written
 * (overwriting the same key), never deleted: a file removed between runs
 * stays in the bucket.
 *
 * D1 rejects the raw `.dump` (PRAGMA, BEGIN/COMMIT, writes to sqlite_schema),
 * so the SQL is generated table by table:
 *   1. drop everything the target holds (it may have auto-migrated empty);
 *   2. create the ordinary tables and insert their rows, rowids included;
 *   3. create indexes, then the FTS5 search tables with their rows copied
 *      as-is (their rowids point at content rowids, which step 2 kept), then
 *      triggers last so the inserts above don't fire them.
 * Text is sent hex-encoded, so a NUL byte can't truncate it.
 * `--cache` empties EmDash's KV object cache afterwards, which otherwise keeps
 * serving what the site read before the import for up to an hour.
 * Verification compares each row's rowid, column types and bytes, the
 * sqlite_sequence state, every index and trigger definition, and each
 * upload's SHA-256.
 */
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'

import { Schema } from 'effect'

const { values: args } = parseArgs({
  options: {
    snapshot: { type: 'string' },
    database: { type: 'string' },
    uploads: { type: 'string' },
    bucket: { type: 'string' },
    cache: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    'keep-work-dir': { type: 'boolean', default: false },
  },
})

const { snapshot, database, uploads: uploadsDir, bucket, cache } = args
if (!snapshot || !database) {
  console.error(
    'Usage: --snapshot <file.db> --database <d1-name> [--cache <kv-id>] [--uploads <dir> --bucket <r2-name>] [--dry-run] [--keep-work-dir]',
  )
  process.exit(1)
}
if (Boolean(uploadsDir) !== Boolean(bucket)) {
  console.error('--uploads and --bucket go together.')
  process.exit(1)
}

// D1 limits each SQL statement to 100,000 bytes.
const D1_MAX_STATEMENT_BYTES = 100_000

const SchemaRowSchema = Schema.Struct({
  type: Schema.String,
  name: Schema.String,
  tbl_name: Schema.String,
  sql: Schema.NullOr(Schema.String),
})
type SchemaRow = typeof SchemaRowSchema.Type

// Literal prefixes: in LIKE, `_` matches any character.
const INTERNAL_FILTER =
  "substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'"
const FTS_PREFIX = '_emdash_fts_'
// FTS5 keeps its index in these shadow tables; creating the virtual table
// recreates them.
const FTS_SHADOW = /_(data|idx|content|docsize|config)$/

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
const str = (value: string) => `'${value.replaceAll("'", "''")}'`

/** A column as an SQL literal: text hex-encoded so NUL bytes survive. */
const literal = (col: string) =>
  `CASE typeof(${col}) WHEN 'text' THEN 'CAST(X''' || hex(${col}) || ''' AS TEXT)' ELSE quote(${col}) END`

const workDir = mkdtempSync(join(tmpdir(), 'cf-migrate-'))
// The work dir holds a full copy of the database, auth records included.
process.on('exit', () => {
  if (!args['keep-work-dir']) rmSync(workDir, { recursive: true, force: true })
})

// 1. Work on a copy, with the SQL fixes the Railway boot script (start-prod.sh)
//    applied at every start, so D1 gets the shape the old server ran with.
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
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${INTERNAL_FILTER} ORDER BY rowid`,
  )
  .all()

const isFtsVirtual = (row: SchemaRow) =>
  row.type === 'table' &&
  row.name.startsWith(FTS_PREFIX) &&
  /CREATE VIRTUAL TABLE/i.test(row.sql ?? '')
const ftsShadowOf = (fts: ReadonlyArray<SchemaRow>) => (row: SchemaRow) =>
  row.type === 'table' &&
  fts.some(
    (table) =>
      row.name.startsWith(table.name) &&
      FTS_SHADOW.test(row.name.slice(table.name.length)),
  )
const ftsTables = schema.filter(isFtsVirtual)
const isFtsShadow = ftsShadowOf(ftsTables)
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

// Reset the target's sequence state whenever AUTOINCREMENT tables exist, so
// the rows D1 records during the inserts can't outlive a source whose
// sequence entry was deleted by hand.
const hasSequence = plainTables.some((table) =>
  /\bAUTOINCREMENT\b/i.test(table.sql ?? ''),
)

function columns(table: string) {
  return source
    .query<{ name: string }, []>(
      `SELECT name FROM pragma_table_info(${str(table)})`,
    )
    .all()
    .map((column) => column.name)
}

/**
 * The name the hidden rowid answers to: the first of rowid, _rowid_ and oid
 * that no declared column (generated ones included) takes. Undefined for
 * WITHOUT ROWID tables, which have none.
 */
function rowidName(table: string) {
  const withoutRowid =
    source
      .query<{ wr: number }, []>(
        `SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ${str(table)}`,
      )
      .get()?.wr !== 0
  if (withoutRowid) return undefined
  const declared = new Set(
    source
      .query<{ name: string }, []>(
        `SELECT name FROM pragma_table_xinfo(${str(table)})`,
      )
      .all()
      .map((column) => column.name.toLowerCase()),
  )
  const name = ['rowid', '_rowid_', 'oid'].find((alias) => !declared.has(alias))
  if (!name) {
    console.error(
      `${table} declares columns named rowid, _rowid_ and oid, so its hidden rowid can't be copied.`,
    )
    process.exit(1)
  }
  return name
}

function insertStatements(table: string) {
  const rowid = rowidName(table)
  const all = [...(rowid ? [rowid] : []), ...columns(table).map(ident)]
  const values = all.map(literal)
  return source
    .query<{ v: string }, []>(
      `SELECT ${values.join(` || ',' || `)} AS v FROM ${ident(table)}`,
    )
    .all()
    .map(
      (row) =>
        `INSERT INTO ${ident(table)}(${all.join(', ')}) VALUES (${row.v});`,
    )
}

/**
 * Each column's type and exact bytes as separate result columns. D1 caps
 * expression depth at 100, so the row line is joined here, not in SQL.
 */
function fingerprintQuery(table: string) {
  const rowid = rowidName(table)
  const all = [...(rowid ? [rowid] : []), ...columns(table).map(ident)]
  return `SELECT ${all.map((col, i) => `typeof(${col}) AS t${i}, hex(${col}) AS h${i}`).join(', ')} FROM ${ident(table)}`
}

/** Rows as sorted lines, so SQLite and D1 compare equal by value. */
function fingerprintLines(rows: ReadonlyArray<Record<string, unknown>>) {
  return rows
    .map((row) =>
      Object.entries(row)
        .map(([, value]) => String(value))
        .join('|'),
    )
    .sort()
}

function digest(lines: ReadonlyArray<string>) {
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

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
const d1Query = async <A, I>(sql: string, row: Schema.Codec<A, I>) => {
  const out = await wrangler([
    'd1',
    'execute',
    database,
    '--remote',
    '--json',
    '--command',
    sql,
  ])
  const batches = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Array(Schema.Struct({ results: Schema.Array(row) })),
    ),
  )(out)
  return batches.flatMap((batch) => batch.results)
}

const FingerprintRow = Schema.Record(Schema.String, Schema.String)

// 2. Check uploads against the media rows before writing anything.
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(join(dir, entry.name))
      : [join(dir, entry.name)],
  )
}
const uploads =
  uploadsDir && existsSync(uploadsDir)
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
const uploadKeys = new Set(uploads.map((upload) => upload.key))
const missingFiles = [...mimeByKey.keys()].filter((key) => !uploadKeys.has(key))
const unknownFiles = uploads.filter((upload) => !mimeByKey.has(upload.key))
if (missingFiles.length > 0 || unknownFiles.length > 0) {
  console.error(
    [
      ...missingFiles.map((key) => `media row ${key} has no file in --uploads`),
      ...unknownFiles.map(
        (upload) => `${upload.key} has no media row, so its type is unknown`,
      ),
    ].join('\n'),
  )
  process.exit(1)
}
console.log(`Uploads: ${uploads.length} files for ${mimeByKey.size} media rows`)

// 3. Generate the import SQL.
// Newest first: a child table is dropped before the parent it references.
const existing = await d1Query(
  `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${INTERNAL_FILTER} ORDER BY rowid DESC`,
  SchemaRowSchema,
)
// Drop FTS virtual tables (which drop their shadows), then everything else.
const existingFts = existing.filter(isFtsVirtual)
const isExistingFtsShadow = ftsShadowOf(existingFts)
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
        !isExistingFtsShadow(row),
    )
    .map((row) => `DROP TABLE IF EXISTS ${ident(row.name)};`),
]

const sequence = hasSequence
  ? [
      'DELETE FROM sqlite_sequence;',
      ...source
        .query<{ v: string }, []>(
          "SELECT quote(name) || ',' || quote(seq) AS v FROM sqlite_sequence",
        )
        .all()
        .map(
          (row) => `INSERT INTO sqlite_sequence(name, seq) VALUES (${row.v});`,
        ),
    ]
  : []

const statements = [
  'PRAGMA defer_foreign_keys = true;',
  ...drops,
  ...plainTables.map((row) => `${row.sql};`),
  ...plainTables.flatMap((row) => insertStatements(row.name)),
  ...sequence,
  ...indexes.map((row) => `${row.sql};`),
  ...ftsTables.map((row) => `${row.sql};`),
  ...ftsTables.flatMap((row) => insertStatements(row.name)),
  ...views.map((row) => `${row.sql};`),
  ...triggers.map((row) => `${row.sql};`),
]
const oversized = statements.filter(
  (statement) => Buffer.byteLength(statement) > D1_MAX_STATEMENT_BYTES,
)
if (oversized.length > 0) {
  console.error(
    `${oversized.length} statements exceed D1's ${D1_MAX_STATEMENT_BYTES}-byte limit, starting: ${oversized[0]?.slice(0, 120)}`,
  )
  process.exit(1)
}

const sqlPath = join(workDir, 'import.sql')
writeFileSync(sqlPath, statements.join('\n'))
console.log(
  `SQL: ${plainTables.length} tables, ${ftsTables.length} search tables, ${indexes.length} indexes, ${triggers.length} triggers, ${drops.length} drops`,
)

if (args['dry-run']) {
  console.log('Dry run: nothing written.')
  process.exit(0)
}

// 4. Import and copy.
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
  await wrangler([
    'r2',
    'object',
    'put',
    `${bucket}/${upload.key}`,
    '--file',
    upload.file,
    '--content-type',
    mimeByKey.get(upload.key) ?? '',
    '--remote',
  ])
}
if (uploads.length > 0) console.log(`Copied ${uploads.length} uploads to R2.`)

if (cache) {
  const keys = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String }))),
  )(await wrangler(['kv', 'key', 'list', '--namespace-id', cache, '--remote']))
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

// 5. Verify.
const failures: string[] = []
for (const table of verifiedTables) {
  const query = fingerprintQuery(table)
  const local = fingerprintLines(
    source.query<Record<string, string>, []>(query).all(),
  )
  const remote = fingerprintLines(await d1Query(query, FingerprintRow))
  if (local.length !== remote.length || digest(local) !== digest(remote)) {
    failures.push(
      `${table}: ${local.length} rows locally, ${remote.length} in D1, contents ${digest(local) === digest(remote) ? 'match' : 'differ'}`,
    )
  }
}

if (hasSequence) {
  const query = 'SELECT name, seq FROM sqlite_sequence'
  const local = fingerprintLines(
    source.query<Record<string, string>, []>(query).all(),
  )
  const remote = fingerprintLines(
    await d1Query(
      query,
      Schema.Record(
        Schema.String,
        Schema.Union([Schema.String, Schema.Number]),
      ),
    ),
  )
  if (digest(local) !== digest(remote)) {
    failures.push(
      `sqlite_sequence: ${local.length} rows locally, ${remote.length} in D1, contents differ`,
    )
  }
}

const definitions = (rows: ReadonlyArray<SchemaRow>) =>
  rows
    .filter(
      (row) => (row.type === 'index' || row.type === 'trigger') && row.sql,
    )
    .map((row) => `${row.type} ${row.name} ${row.sql}`)
    .sort()
const remoteSchema = await d1Query(
  `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${INTERNAL_FILTER}`,
  SchemaRowSchema,
)
const localDefinitions = definitions([...indexes, ...triggers])
const remoteDefinitions = definitions(
  remoteSchema.filter(
    (row) =>
      !ftsTables.some((fts) => row.tbl_name.startsWith(fts.name)) ||
      row.type === 'trigger',
  ),
)
if (digest(localDefinitions) !== digest(remoteDefinitions)) {
  failures.push(
    `indexes and triggers: ${localDefinitions.length} locally, ${remoteDefinitions.length} in D1, definitions differ`,
  )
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

if (failures.length > 0) {
  console.error(`❌ ${failures.length} mismatches:\n${failures.join('\n')}`)
  process.exit(1)
}
console.log(
  `✅ ${verifiedTables.length} tables match by rowid, type and bytes; ${localDefinitions.length} index and trigger definitions match; ${uploads.length} uploads match by SHA-256.`,
)
