# Move to Cloudflare with Alchemy

**Goal**: run casperengelmann.com on Cloudflare, with all infrastructure declared in
`alchemy.run.ts`, and migrate all data: every SQLite table (users, passkey credentials,
revisions, audit logs, OAuth tokens included) and every upload.

**Bar**: lasting work.

**Today**: Astro SSR on `@astrojs/node`, EmDash on SQLite (`data/data.db`) with local
uploads (`data/uploads`), Docker on Railway, and Redis as a one-hour cache for GitHub
starred repos.

## Decisions

- **D1. Database on D1, uploads on R2.** No extra scope, ≈4 files, hard to undo: where
  the data lives.
- **D2. Repeatable full SQLite dump into D1, uploads copied to R2.** Adds one script and
  a verify step, ≈2 files, easy to undo.
- **D3. Alchemy 2.0 beta** (`alchemy`, `@alchemy.run/cloudflare`). No extra scope, ≈1
  file, easy to undo.
- **D4. Alchemy state in the Cloudflare state store.** Adds one Alchemy-managed Worker, 0
  files, easy to undo.
- **D5. Rehearse into the prod D1 and R2 before DNS moves, wipe, then run for real.** No
  extra scope, easy to undo.
- **D6. Build with `@astrojs/cloudflare`, upload with an Alchemy `Worker` using
  `bundle: false`, plus EmDash's Cron Trigger.** Adds a wrangler config and a cron, ≈2
  files, easy to undo. EmDash only enables its Cloudflare paths when the adapter is
  named `@astrojs/cloudflare`, and Alchemy's Astro resource refuses a declared adapter.
- **D7. Railway rollback only while editing is frozen**, then a cold Railway snapshot.
  No extra scope, easy to undo.
- **D8. Redis cache replaced by Workers KV** [assumed]. Adds one KV namespace, ≈1 file,
  easy to undo.

### Migration script requirements

- Drop the statements D1 rejects: `PRAGMA`, `BEGIN`/`COMMIT`, and the `sqlite_schema`
  inserts for FTS tables.
- Drop the FTS virtual tables, their shadow tables, and their 6 triggers; let EmDash
  recreate and rebuild search after import.
- Apply `scripts/start-prod.sh`'s two SQL patches to the copy before import.
- Copy uploads to R2 under the same storage keys, with `httpMetadata.contentType` set.
- Verify by typed values per table (FTS excluded), passkey public-key bytes included,
  and per-file checksums.
- A `--reset` step wipes the D1 and R2 targets between rehearsal and the final run.
- Carry every `EMDASH_*` variable set on Railway, `EMDASH_ENCRYPTION_KEY` especially,
  into Alchemy secrets.

## Checks

The build is done when every check passes.

- **Same data**: every non-FTS table matches between the Railway SQLite file and D1 by
  value, passkey key bytes included.
- **Same uploads**: every upload is in R2 with the same checksum, and an existing image
  URL loads inline with its original content type.
- **CMS works on Workers**: admin login with an existing passkey, a D1 edit, an R2
  upload, and a scheduled publish that goes live.
- **Search works**: search returns results after the rebuild, and saving content does
  not error.
- **Reproducible**: a second `alchemy deploy` with no changes changes nothing.

**Test seams**: the migration script's verify step (D1, D2), and the deployed
workers.dev site (D6).

## For architect

- How `astro.config.mjs` switches between SQLite/local in dev and D1/R2 on Workers
  (`astro.config.mjs:94-100`).
- Where the KV cache binding is wired (`src/components/ui/github-starred.astro:56`).

## Milestones

1. **Run on Workers** (first): fresh install (lockfile pins EmDash 1.7.0, Astro 7.4.14);
   a spike on workers.dev proving login, D1, R2 and a scheduled publish; then the
   adapter, bindings, KV and `alchemy.run.ts`; preview with seed data. ~8 files.
2. **Data migration**: the script, secrets, a rehearsal into prod, and the checks. ~2
   files.
3. **Cutover**: freeze edits, final migration, domain and DNS, check the site, reopen
   edits, take a Railway snapshot, then delete `Dockerfile`, `docker-compose*.yaml`,
   `scripts/start-prod.sh`, `vercel.json` and the Railway host. ~5 files.

## Not in scope

- **CI deploys**: one person deploys from a laptop. Revisit when a second person deploys
  or deploys get frequent.
- **Staging stage**: the rehearsal runs in prod before cutover. Revisit when someone
  else edits content or the schema changes often.
- **Reverse transfer (D1 → SQLite)**: rollback ends when edits reopen. Revisit if a
  rollback days after cutover is needed.
- **Alchemy's Astro Website resource**: EmDash needs the `@astrojs/cloudflare` adapter
  name. Revisit when EmDash supports Alchemy's adapter.
- **Durable Object SQLite**: D1 has the import tooling. Revisit if write latency matters.
- **Migrating Redis contents**: it is a one-hour cache.
- **Content or schema changes, redesign**: the goal is a move.

## Outcome (2026-12-04)

Live on Cloudflare: casperengelmann.com and www are served by the Worker.

- **Deviation, domain**: Worker custom domains refuse hostnames that already
  have DNS records, and the available logins cannot edit DNS. The Worker
  serves both hostnames through zone routes instead (`alchemy.run.ts`), in
  front of the existing proxied records. Rollback is removing the routes.
- **Deviation, cache**: the starred-repos cache uses EmDash's `cachedQuery`
  with `kvCache`, so no separate KV service exists.
- **Deviation, search**: search tables are copied with their rows, not
  rebuilt; every table keeps its rowids, so search rows stay linked to content.
- **Deviation, reset**: there is no `--reset` flag. Every run replaces the
  whole target D1; R2 objects are written (overwriting the same key), never
  deleted.
- **Cost, D1 writes**: one migration run writes about 21,600 rows. Today's
  rehearsals and scratch runs used up the free plan's 100,000 rows per UTC day
  for the account, so D1 writes (CMS edits, passkey login) were refused for
  part of 2026-12-04 (seen at 09:10 UTC). The free limit would have reset at
  00:00 UTC on 2026-12-05; the account moved to Workers Paid the same day, and
  writes worked again by 10:20 UTC.
- **Not covered by the script**: UTF-16 sources, `-0.0` reals, tables over 49
  columns, values over about 50 KB, contentless FTS, and hand-edited
  `sqlite_sequence` states. None occur in this site's data.
- **Accepted, dev cost**: `astro dev` runs in workerd with local D1, R2 and KV,
  so a cold start's peak memory rose from about 2.0 GB to 2.8 GB (0.8 GB to
  1.6 GB once the first page has rendered) and startup from 6 to 14 s.
  Accepted: it is the dev setup EmDash supports on Cloudflare, and the
  alternative is a second Node/SQLite target that drifts from production.
- **Removed, content import**: `bun run migrate:emdash` and its script, which
  imported the old Astro content files into the SQLite file. Content now
  lives in D1, and the import had already run.
- **Accepted, build key**: each build makes a fresh Astro key, so a server
  island requested across a deploy can fail once, as on Railway.
- **Data**: the final Railway snapshot (SHA-256 `dbf641b6…`) matched D1 in all
  79 tables by value and all 24 triggers. Production had no uploads. A copy is
  in `~/Backups/casperengelmann.com/`.
- **Checks**: homepage text identical to Railway; search, starred repos,
  admin login page, and passkey options (`rpId` casperengelmann.com) work;
  the cron's `scheduled()` run succeeds; a second deploy plans no changes.
- **Owner checks**: a passkey login, a CMS edit, and an image upload to R2
  work on the live site, and a login email is delivered; the image is served
  with the same checksum it was uploaded with.
- **Scheduled publish**: not run on production (the owner skipped it). On the
  built Worker locally, against the real snapshot, the cron published two
  scheduled entries. A succeeding production cron run doesn't prove it:
  EmDash logs scheduled-task failures without failing the run.
- **Open, follow-up**: retiring the Railway project and its Redis; moving
  deploy secrets off `railway run` before that.
