import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { Config, Schema } from 'effect'
import * as Effect from 'effect/Effect'

/**
 * The adapter's generated config (`astro build` writes it from wrangler.jsonc
 * plus the bindings the adapter adds, such as SESSION and IMAGES). Reading it
 * keeps one list of binding names: a binding kind this file doesn't know
 * fails the deploy instead of silently going unbound.
 */
const Binding = Schema.Struct({ binding: Schema.String })

const BuiltWranglerConfig = Schema.Struct({
  main: Schema.String,
  compatibility_date: Schema.String,
  compatibility_flags: Schema.Array(Schema.String),
  assets: Schema.Struct({ binding: Schema.String, directory: Schema.String }),
  triggers: Schema.optional(
    Schema.Struct({ crons: Schema.optional(Schema.Array(Schema.String)) }),
  ),
  d1_databases: Schema.optional(Schema.Array(Binding)),
  r2_buckets: Schema.optional(Schema.Array(Binding)),
  kv_namespaces: Schema.optional(Schema.Array(Binding)),
  images: Schema.optional(Binding),
})

const JsonObject = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown),
)

const KNOWN_KEYS = new Set([
  '$schema',
  'name',
  'main',
  'rules',
  'no_bundle',
  'compatibility_date',
  'compatibility_flags',
  'assets',
  'triggers',
  'observability',
  'exports',
  'd1_databases',
  'r2_buckets',
  'kv_namespaces',
  'images',
  'topLevelName',
  'configPath',
  'userConfigPath',
  'definedEnvironments',
  'legacy_env',
  'dev',
  'unsafe',
  'python_modules',
  'jsx_factory',
  'jsx_fragment',
  'secrets_store_secrets',
  // Worker Previews (a separate version upload) and source maps: not used.
  'previews',
  'upload_source_maps',
])

const builtConfigPath = resolve('dist/server/wrangler.json')

function readBuiltConfig() {
  const config = Schema.decodeUnknownSync(JsonObject)(
    readFileSync(builtConfigPath, 'utf8'),
  )
  const unknownKeys = Object.entries(config)
    .filter(([key, value]) => !KNOWN_KEYS.has(key) && !isEmpty(value))
    .map(([key]) => key)
  if (unknownKeys.length > 0) {
    throw new Error(
      `alchemy.run.ts doesn't bind ${unknownKeys.join(', ')} from ${builtConfigPath}. Add them before deploying.`,
    )
  }
  return Schema.decodeUnknownSync(BuiltWranglerConfig)(config)
}

// Empty binding groups, such as `{ bindings: [] }`, bind nothing.
function isEmpty(value: unknown) {
  const pending = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (next === undefined || next === null) continue
    if (typeof next !== 'object') return false
    pending.push(...Object.values(next))
  }
  return true
}

const built = readBuiltConfig()
const serverDir = dirname(builtConfigPath)

// Secrets come from the deploy environment (`railway run` or a shell export).
const secret = (name: string) => Config.Redacted(name)

export default Alchemy.Stack(
  'casperengelmann-com',
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const d1 = Object.fromEntries(
      (built.d1_databases ?? []).map(({ binding }) => [
        binding,
        Cloudflare.D1.Database(`D1-${binding}`),
      ]),
    )
    const r2 = Object.fromEntries(
      (built.r2_buckets ?? []).map(({ binding }) => [
        binding,
        Cloudflare.R2.Bucket(`R2-${binding}`),
      ]),
    )
    const kv = Object.fromEntries(
      (built.kv_namespaces ?? []).map(({ binding }) => [
        binding,
        Cloudflare.KV.Namespace(`KV-${binding}`),
      ]),
    )
    const images = built.images
      ? {
          [built.images.binding]: Cloudflare.Images.Images(
            built.images.binding,
          ),
        }
      : {}

    // Routes put the Worker in front of the zone's existing proxied records,
    // so the cutover needs no DNS change and rolls back by removing them.
    const zoneName = 'casperengelmann.com'
    const routes = [zoneName, `www.${zoneName}`].map((host) => ({
      pattern: `${host}/*`,
      zoneName,
    }))

    const worker = yield* Cloudflare.Worker('Site', {
      main: resolve(serverDir, built.main),
      bundle: false,
      compatibility: {
        date: built.compatibility_date,
        flags: [...built.compatibility_flags],
      },
      assets: { directory: resolve(serverDir, built.assets.directory) },
      crons: [...(built.triggers?.crons ?? [])],
      observability: { enabled: true },
      workersDev: true,
      routes,
      env: {
        ...d1,
        ...r2,
        ...kv,
        ...images,
        GITHUB_API_KEY: secret('GITHUB_API_KEY'),
        RESEND_API_KEY: secret('RESEND_API_KEY'),
        EMAIL_FROM: Config.String('EMAIL_FROM'),
      },
    })

    return { url: worker.url.as<string>() }
  }),
)
