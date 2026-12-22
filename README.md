# backupdrill — free, open-source Supabase backup CLI

Open-source CLI to back up a **Supabase** project to **your own** S3/R2/B2 bucket — the Postgres database and, once you configure its S3 keys, your Storage files — with a checksummed `manifest.json` so you can prove what was captured.

Backup is half the job. `backupdrill drill` restores your latest snapshot into a throwaway Postgres and **verifies it actually restores** — because a backup you've never restored is a guess.

Backups stream through the CLI on your machine (or your CI) straight to your bucket. **Your data never touches our servers, because there are none — this is just a CLI.**

> This is the exact engine the hosted service runs in production. Want it on a schedule, with drills that run themselves, alerts, and emailed reports? That's **[backupdrill.com](https://backupdrill.com)**. This CLI is the DIY layer; the cloud adds scheduling, alerting, and reports on top.

🎥 Prefer watching? [Where do your backups actually go — explained in about a minute](https://backupdrill.com/guides/test-supabase-backup-restore#explainer-video).

To see why a clean restore can still be missing recent data, try the [two-snapshot exercise](https://github.com/backupdrill/cli/tree/main/examples/restore-cutoff). It uses local PostgreSQL 17 without BackupDrill. For a full CLI run with generated data, see the [reproducible drill](https://github.com/backupdrill/cli/tree/main/examples/reproducible-drill).

## Why

- Supabase's own database restore only brings back `storage.objects` **metadata**, not your actual Storage files.
- Pro-plan backups keep 7 days and — on the physical backup process current projects use — can't be downloaded; PITR is $100/month per project.
- A `pg_dump` you've never restored is a guess.

This CLI gets your database into a bucket **you** control, with a manifest you can check.

## Requirements

- Node.js ≥ 20
- A source database on PostgreSQL 11 or newer (12 or newer for a separate `auth.dump`, see `BACKUPDRILL_AUTH` below). `backup` checks the version before it creates a snapshot.
- `pg_dump` whose **major version ≥ your Supabase Postgres version** (Supabase runs PG 15–17). On macOS: `brew install libpq` then add it to `PATH`, or point `BACKUPDRILL_PG_DUMP` at the binary. The CLI checks this and refuses to run a mismatched dump.
- For `drill` and database restores (including `restore --dry-run` and `--finish`), a `pg_restore` (and, for Auth users, a `psql` from the same package) of at least 14.25, 15.20, 16.16, 17.12 or 18.7 in its series, or a 19+ release. Before the November 2026 fix (CVE-2026-116314), a crafted archive could run code on the machine through `pg_restore`; the August 2026 fix (CVE-2026-18408) closed a separate way to run code through `psql` during a restore. The CLI checks the version of the binaries it runs and refuses older ones before opening an archive. PostgreSQL 13 clients get no fix.

## Install

```bash
npm install -g backupdrill
# or run without installing:
npx backupdrill backup
```

## Use it from Claude Code or Cursor

The [`plugin/`](https://github.com/backupdrill/cli/tree/main/plugin) folder is a plugin for Claude Code and Cursor. It teaches the agent to run `estimate`, `backup`, `drill` and `restore` for you. Its instructions keep your keys in a gitignored `.env.backupdrill` that the agent is told never to open, and have it do a dry run before every restore. In Claude Code:

```
/plugin marketplace add backupdrill/cli
/plugin install backupdrill@backupdrill
```

Details are in [plugin/README.md](https://github.com/backupdrill/cli/blob/main/plugin/README.md).

## Use it from Pi

This npm package is also a Pi package. Installing it gives Pi the same skill the Claude Code plugin uses:

```sh
pi install npm:backupdrill
```

Start a new Pi session and ask it to back up your Supabase project or run a restore drill. The skill runs the CLI through `npx`, so Node.js 20 or newer has to be on your `PATH`. Everything else it needs, and where your keys go, is in [plugin/README.md](https://github.com/backupdrill/cli/blob/main/plugin/README.md).

## Usage

Configure via **env vars**, a **config file**, or **flags** (precedence: flags > env > file).

### Env vars

```bash
export BACKUPDRILL_DATABASE_URL="postgresql://postgres.<ref>:<pw>@<pooler-host>:5432/postgres"
export BACKUPDRILL_PROJECT_NAME="my-app"
export BACKUPDRILL_S3_ENDPOINT="https://<account>.r2.cloudflarestorage.com"  # omit for AWS S3
export BACKUPDRILL_S3_REGION="auto"
export BACKUPDRILL_S3_BUCKET="my-backups"
export BACKUPDRILL_S3_ACCESS_KEY_ID="…"
export BACKUPDRILL_S3_SECRET_ACCESS_KEY="…"

backupdrill backup
```

All recognized variables:

| Variable | Purpose | Default |
|---|---|---|
| `BACKUPDRILL_DATABASE_URL` | Source connection string (falls back to `DATABASE_URL`) | — (required) |
| `BACKUPDRILL_PROJECT_NAME` | Readable name used in object keys and the manifest | `supabase` |
| `BACKUPDRILL_SCHEMAS` | Comma-separated `pg_dump --schema` patterns, such as `public,app_*`. See [Choosing schemas](#choosing-schemas) | `public` |
| `BACKUPDRILL_AUTH` | On PostgreSQL 12+, BackupDrill tries to write Supabase Auth users to `auth.dump` beside `dump.pgcustom` if the backup role can read every row in `auth.users` and `auth.identities`. `off` skips only `auth.dump`. `on` saves the database backup and exits with code 3 if neither archive contains both tables. Also set with `--auth`, `--no-auth` or `"auth": true/false`. See [Choosing schemas](#choosing-schemas). | on when possible |
| `BACKUPDRILL_S3_ENDPOINT` | S3-compatible endpoint (R2/B2/self-hosted; omit for AWS S3) | — |
| `BACKUPDRILL_S3_REGION` | Destination bucket region | `auto` |
| `BACKUPDRILL_S3_BUCKET` | Destination bucket | — (required) |
| `BACKUPDRILL_S3_ACCESS_KEY_ID`, `BACKUPDRILL_S3_SECRET_ACCESS_KEY` | Destination credentials | — (required) |
| `BACKUPDRILL_S3_PREFIX` | Key prefix inside the bucket | `backupdrill` |
| `BACKUPDRILL_S3_FORCE_PATH_STYLE` | `true`/`false` — path-style addressing (R2/MinIO) | `true` when an endpoint is set |
| `BACKUPDRILL_SUPABASE_STORAGE_*` | Storage-file source (endpoint/region/keys/buckets) — see [Backing up Storage files](#backing-up-storage-files-too) | — |
| `BACKUPDRILL_PG_DUMP` | Path to the `pg_dump` binary to use | `pg_dump` on `PATH` |
| `BACKUPDRILL_PG_RESTORE` | Path to `pg_restore` (used by `drill` and `restore`) | next to `BACKUPDRILL_PG_DUMP`, else `pg_restore` on `PATH` |
| `BACKUPDRILL_PSQL` | Path to `psql`, which `restore` uses for snapshots with Auth users | next to `pg_restore`, else `psql` on `PATH` |
| `BACKUPDRILL_STATE_DIR` | Where `restore` keeps its record of restores with Auth users, for `--status` and `--finish` | `~/.backupdrill/restores` |
| `BACKUPDRILL_PING_URL` | Healthchecks.io ping URL for `backup` and `drill` — see [Alerts with Healthchecks.io](#alerts-with-healthchecksio) | — |

### Choosing schemas

`BACKUPDRILL_SCHEMAS` and `--schema` take `pg_dump --schema` patterns. Outside double quotes, ASCII letters become lowercase and `*` and `?` act as wildcards, so `app_*` matches every schema whose name starts with `app_`. To match `Sales` exactly, quote it: `export BACKUPDRILL_SCHEMAS='"Sales"'`. Leave out the database name. A name containing a comma can't go in the variable; use `--schema` or the config file's `schemas` array.

`manifest.json` lists the schemas the patterns matched, with their tables and grants. Before it creates a snapshot, BackupDrill checks that at least one schema matches and that none of them are PostgreSQL system schemas such as `pg_catalog` or `information_schema`. After the dump it matches the patterns again and fails the backup if a different set of schemas matches.

If your patterns select `auth`, BackupDrill skips `auth.dump` and lets `pg_dump` export the `auth` schema. If `dump.pgcustom` includes `auth.users`, any pending password-reset and confirmation tokens stay intact. BackupDrill also skips `auth.dump` unless every matched schema name starts with a lowercase ASCII letter or `_` and contains only lowercase ASCII letters, digits and `_`. When BackupDrill writes a separate `auth.dump`, it clears those tokens before upload.

Two known limits, until a later release checks the dump's own table list:

- If a schema name has non-ASCII characters and the client encoding isn't UTF-8, `manifest.json` can list a schema that `pg_dump` didn't dump. Run the backup with `PGCLIENTENCODING=UTF8` and leave `client_encoding` out of the connection string.
- A schema renamed and renamed back, or an Auth table dropped, while the backup runs can go unnoticed. Don't change the database structure during a backup.

### Config file

Copy `backupdrill.config.example.json` → `backupdrill.config.json` (it's gitignored) and fill it in. Keep secrets in env vars even when using a file. To also back up Storage files, start from `backupdrill.config.with-storage.example.json` instead — only copy the `supabaseStorage` block once you actually have S3 access keys for your project's Storage.

```bash
backupdrill backup --config backupdrill.config.json
```

## Get the connection string

Use the **Session pooler** string: in the Supabase dashboard, open your project, click **Connect** at the top of the page and pick **Session pooler**. Copy the whole string rather than typing the host yourself, because the pooler host can't be worked out from the region. Replace `[YOUR-PASSWORD]` with the database password (percent-encode characters like `@` or `#`). The default `postgres` user works as-is — it owns your tables, so `pg_dump` passes row-level security.

**Least-privilege role (advanced, usually not viable on Supabase):** `pg_dump` needs `select` on *sequences* too, and it **errors on any RLS-enabled table the role can't bypass** — and most Supabase tables have RLS on, while `bypassrls` can't be granted without superuser. Only use a dedicated role if your schema has no RLS tables:

```sql
-- replace <generate-a-strong-password> before running
create role backup_reader with login password '<generate-a-strong-password>';
grant usage on schema public to backup_reader;
grant select on all tables in schema public to backup_reader;
grant select on all sequences in schema public to backup_reader;
alter default privileges in schema public grant select on tables to backup_reader;
alter default privileges in schema public grant select on sequences to backup_reader;
```

## Backing up Storage files too

Supabase's own database restore only brings back `storage.objects` **metadata** — not the files. To capture the actual files, give the CLI read access to your project's Storage via its S3-compatible endpoint:

1. Dashboard → Project → **Storage → Settings → S3 Access Keys** → enable the S3 connection and generate an **Access Key ID + Secret Access Key** (these bypass RLS; keep them server-side).
2. Copy the **endpoint** and **region** from the same page.
3. Provide them (env shown; config-file keys are `supabaseStorage.*` — see `backupdrill.config.with-storage.example.json`):

```bash
export BACKUPDRILL_SUPABASE_STORAGE_ENDPOINT="https://<ref>.storage.supabase.co/storage/v1/s3"
export BACKUPDRILL_SUPABASE_STORAGE_REGION="<project-region>"
export BACKUPDRILL_SUPABASE_STORAGE_ACCESS_KEY_ID="…"
export BACKUPDRILL_SUPABASE_STORAGE_SECRET_ACCESS_KEY="…"
# optional: only specific buckets — BACKUPDRILL_SUPABASE_STORAGE_BUCKETS="avatars,uploads"
```

With those set, `backupdrill backup` also copies every Storage file into your bucket and records each file's checksum in the manifest. Omit them to back up the database only.

Since 2.12.0, if the Storage copy is incomplete, the snapshot still holds the database dump and any Auth archive, provided BackupDrill can save the manifest and recovery guide afterwards; `backup` then exits with code 3. Files deleted from your project between listing and copying go in `storage.vanished` and aren't counted as missing. A file is skipped if reading it stalls for two minutes, its full key in the backup location would be longer than 1,024 bytes, or the destination hasn't confirmed its upload 15 minutes after the read finished. The snapshot keeps the files that copied, and `storage.partial` counts the skipped ones by reason. If Storage listing, reading or writing fails outright, the manifest lists no Storage files and `storageFailure` records why. That includes a listing request getting no answer for two minutes, or a single upload request for 15 minutes. Files uploaded before the failure may still be in the backup bucket.

## Egress & cost — read this before scheduling daily backups

A backup pulls data **out** of Supabase, which counts as **egress on your Supabase bill**. Verified rates (2026-07-10, [egress docs](https://supabase.com/docs/guides/platform/manage-your-usage/egress) + [pricing](https://supabase.com/pricing)):

- Backup traffic (pg_dump + first-time file downloads) is **uncached egress: $0.09/GB** above your plan's included allowance.
- Included uncached egress: **Free 5 GB · Pro 250 GB · Team 250 GB** per month.
- **Spend Cap exists only on Pro, and it's ON by default.** With it on, going past the quota isn't billed. Supabase emails your billing address and starts a grace period, and if usage stays over it **restricts your organization's projects** (your app, not just the backup) until the next billing cycle or until you turn Spend Cap OFF. The grace period isn't renewed every time: go over again before the dashboard's notice clears (that takes several billing cycles under the limits) and the restriction can start right away. Turn Spend Cap OFF up front to be billed the overage instead.
- **Team has no Spend Cap**, so egress past the included 250 GB is always billed at $0.09/GB.
- **Free never bills overage.** Exceeding the included 5 GB/month starts Supabase's Fair Use process: a notification to your billing email, then a grace period, then egress restrictions if usage stays over (the restriction clears at the next billing cycle or when you upgrade). Sustained large backups are not viable on Free.

Rough cost (Pro, Spend Cap OFF, backups = your only egress):

| DB + Storage | Weekly | Daily |
|---|---|---|
| 10 GB | $0/month (within 250 GB) | ~$4.50/month |
| 50 GB | ~$0/month | **~$112/month** ⚠ |

Cost scales with **size × frequency**. Run `backupdrill estimate` to project it for *your* project, and prefer weekly (or a smaller scope) once your data is large. The compressed dump is smaller than raw DB size, so one dump's real DB egress is below the `estimate` upper bound. If the database connection drops partway, `backupdrill backup` starts the dump over up to twice, and each attempt adds egress. For Storage, `estimate` totals the file sizes from the current listing, and the next backup's egress depends on what it actually downloads.

```bash
backupdrill estimate --plan pro   # measures your DB + Storage, prints the projection + warnings
```

## What lands in your bucket

```
<prefix>/<project>/<timestamp>/
  ├── dump.pgcustom              # pg_dump --format=custom (public schema by default)
  ├── auth.dump                  # Auth users: auth.users + auth.identities (2.10.0+, when the role can read them)
  ├── storage/<bucket>/<key>     # your Storage files (if configured)
  ├── RECOVERY.md                # how to restore this snapshot
  └── manifest.json              # schemas, tables, row counts, grants, file list, sizes + sha256
<prefix>/<project>.drills/<finished-at>-<passed|failed>-<tag>.json  # only with drill --record: one file per drill
```

Versions up to 2.7.1 took an empty `BACKUPDRILL_PROJECT_NAME` (what an unset GitHub Actions secret becomes) as the project name, so those backups sit under `<prefix>//<timestamp>/`. Later versions treat it as unset and take the name from your config file, or use `supabase` if the file doesn't set one. To drill or restore one of the older snapshots, pass `--project-name ''`, as its RECOVERY.md already does.

## Restoring & drilling

Prove a backup is restorable, without touching anything real — `drill` restores the latest snapshot into a throwaway Postgres and checks it. It needs **Docker** (for the throwaway Postgres) and **`pg_restore`** (same major-version rule as `pg_dump`; set `BACKUPDRILL_PG_RESTORE` if it's not on your `PATH`):

```bash
backupdrill drill                    # latest snapshot; add --snapshot <timestamp> to pick one
backupdrill drill --verify-all-files # also checksum every Storage file, not just a sample
```

After the restore, the drill counts the rows of every table in the sandbox and compares each count with the number of rows that table has in the backup file. One row more or less in any table fails the drill. The backup's count comes from reading the dump itself, not from your database, so this adds no queries against production; it costs the drill one extra read of the dump. Materialized views and partitioned parent tables have no rows of their own in the dump, and tables created by an extension hold rows the extension adds itself, so these are checked for being non-empty instead. `restore` runs the same comparison on the target project.

If you also keep a written record of each drill for your team or an audit (which snapshot, how long the restore took, who checked the app afterwards), there's a free [restore drill log template](https://tally.so/templates/database-restore-drill-log/mZBx5m) on Tally with those fields. `--record` below stores the machine-readable side of the same result in your bucket.

Backups record your installed Postgres extensions in the manifest, and the drill pre-installs them in the sandbox before restoring. The standard sandbox image doesn't include pgvector, PostGIS or pgRouting, so databases that use them get a different one.

For databases without PostGIS or pgRouting, each drill first pulls `postgres:<major>-alpine` from Docker Hub, or `pgvector/pgvector:pg<major>` if you use pgvector. An image you already have is updated to the latest published build of that tag. For databases with PostGIS or pgRouting, the drill builds `backupdrill-sandbox:pg<major>-postgis` on your machine. It starts from the pgvector image and installs PostGIS and pgRouting from PostgreSQL's apt repository. The first build needs internet access and typically takes a minute or two. On later drills, Docker checks for a newer base image and reuses cached layers when it can. After the November 2026 PostgreSQL security fix, older versions of `pg_dump` can write `pg_attver` into a backup, and a sandbox without the fix rejects that option. If you already have the image and the update fails or takes more than 5 minutes, the drill uses your copy and prints a warning.

The sandbox restore runs up to 4 parallel `pg_restore` jobs, sized from the CPUs and memory Docker reports, so a 2 vCPU / 8 GB machine gets 2. Table data and index builds run in parallel. Foreign keys, triggers and policies run on a single connection to keep their error messages separate, including errors about Supabase-managed objects such as `auth.users`. `backupdrill restore` into a real Supabase project stays on a single connection.

For a snapshot with Auth users, the drill does more once its usual checks are done. In the same sandbox it restores the two Auth tables and compares their row counts with the backup. It adds the foreign keys into them that it otherwise skips, recreates the triggers on them that a restore would recreate (the rest are listed as manual steps), and simulates an email sign-up as `supabase_auth_admin`, the role Supabase Auth uses, then rolls it back. If a trigger fails on that test sign-up (an email sign-up with no user metadata), the report says so. The result is an `auth` section in the report. For now it doesn't change whether the drill passes.

Ctrl+C (or a SIGTERM from whatever runs the drill) stops it and cleans up: the CLI stops a running `--check-cmd` and `pg_restore`, removes the sandbox container and its volume, deletes the downloaded dump, and exits with 130 (143 for SIGTERM). `--keep` doesn't apply to an interrupted drill. Press Ctrl+C a second time to exit without waiting for the cleanup.

### Run your own checks against the restored copy

The drill's structural checks (tables, rows, checksums) can't know what "working" means for *your* app — business invariants only have answers in your code. `--check-cmd` hands you the restored sandbox before it's destroyed:

```bash
backupdrill drill --check-cmd "npm run smoke"   # BACKUPDRILL_SANDBOX_URL points at the restored copy
```

Your command runs after all structural checks pass, with `BACKUPDRILL_SANDBOX_URL` set to the sandbox's connection string. Exit 0 means pass; the result shows up in the report as an `app checks` line, and a non-zero exit fails the drill (the report keeps structural and app-level failures clearly separate). Entirely optional — without the flag, nothing changes and the report has no `app checks` line. There's a 10-minute timeout (the whole process tree is killed), and `--keep` leaves the sandbox container running when a drill fails so you can inspect it — the report JSON then includes a `keptSandbox` object with the container id and connection string (`docker rm -f <id>` when done). The Auth sign-up test only runs when the backup has at least one custom Auth trigger to recreate. BackupDrill waits for any `--check-cmd` to finish, then disconnects the sandbox from its Docker networks before running the test. If the drill fails with `--keep`, BackupDrill skips the sign-up test so you can still connect.

**What this can and cannot verify, honestly:** `BACKUPDRILL_SANDBOX_URL` connects as the sandbox **superuser**, and superusers bypass row-level security. The sandbox does carry a stub of the Supabase runtime — an `auth` schema whose `uid()`/`jwt()`/`role()`/`email()` return null, and the `anon`/`authenticated`/`service_role` roles — so functions, column defaults and policies that reference them restore instead of being skipped. The sandbox deliberately does not create Supabase-managed *tables* such as `auth.users`: an index, constraint or policy that points at one is reported as a skipped managed object (these are restored in a second, post-data pass where that exemption applies). A skipped foreign key into `auth.users` still matters for a real restore, see [Tables that reference auth.users](#tables-that-reference-authusers). A *view* over one is created in the strict first pass instead, and fails the drill — a real gap in what a public-only backup can rebuild, shown rather than hidden. A function *body* that selects from `auth.users` is different: PostgreSQL does not validate string-literal bodies (`AS $$ … $$`) during a restore (`check_function_bodies` is off in every dump), so such a function is recreated and the drill passes — it would only fail when called. The exception is an SQL-standard `BEGIN ATOMIC … END` body, which is parsed and dependency-checked at creation regardless of that setting, so one of those referencing a managed table fails the drill like a view does. That is exactly what `--check-cmd` is for: if your application depends on such a function, call it there. So use `--check-cmd` for data and business invariants ("orders reference existing users", "the row count I care about is sane"). It is **not** an RLS behavior test — `auth.uid()` is a stub and you are a superuser; verifying RLS takes an authenticated client stack with real JWTs, which no restore sandbox can fake generically.

When you actually need to recover, `restore` puts the database back into a fresh
target project (through the same engine the drills use, with verification) and
uploads the Storage files back — start with `--dry-run`, then confirm by typing
the target's project ref:

```bash
# credentials via hidden prompts (nothing lands in shell history); CI can inject
# BACKUPDRILL_TARGET_DATABASE_URL / BACKUPDRILL_TARGET_SERVICE_ROLE_KEY as managed secrets instead
backupdrill restore --database --target-supabase-url https://<ref>.supabase.co --dry-run
backupdrill restore --database --target-supabase-url https://<ref>.supabase.co --confirm-target <ref>
```

Prefer files on disk instead? Skip the Storage target and pass `--storage-dir ./recovered`.

To restore a backup downloaded with BackupDrill's download script, pass `--from-dir` the folder that holds `backupdrill-download.json`. The other restore flags work as usual (`--database`, `--target-supabase-url`, `--dry-run`, `--confirm-target`); leave out `--bucket`, `--endpoint`, `--region` and `--prefix`, which `restore` refuses with `--from-dir`. Before writing to the target, `restore` checks the size and SHA-256 of the database dump and of any Auth archive and Storage files the manifest lists, and stops if one is missing or doesn't match; rerun the download script, then retry. With `--finish`, the folder needs `backupdrill-download.json`, the manifest and the database dump; the Auth archive and Storage files can be missing.

The restore works from private copies of those files, kept in your system temp folder (`TMPDIR` if set) and removed when it finishes. Without copy-on-write support, allow room there for the database dump, any Auth archive and the Storage files; a database restore also writes its own working copy of the dump and Auth archive.

```bash
backupdrill restore --from-dir ./backupdrill-download --database --target-supabase-url https://<ref>.supabase.co --dry-run
```

`--dry-run` writes nothing to the target. Besides checking the target (not the source project, schemas empty, Postgres and `pg_restore` versions, extensions available), it downloads the dump to a temporary directory, checks its sha256 and looks for foreign keys that point outside the backup (see [Tables that reference auth.users](#tables-that-reference-authusers)). Roles aren't part of a database dump: if your RLS policies name roles you created yourself (`create policy … to app_staff`), create them on the new project first, with the same members as on the source. For snapshots taken with 2.18.1 or later, `--dry-run` lists the roles the access rules name that the target doesn't have, with the statements to create them; only the dry run looks them up. If the restore runs into a missing role, it rolls back and the error names the role and gives the statement. Create the roles named only by the Storage access rules before the restore too; without them, those rules can't be recreated once the database is restored. The real run repeats those checks, all but the role lookup, before it writes anything; a foreign key into a table that one of the recorded extensions creates is checked again once the extensions are installed. The database restore then runs in a single transaction: if any statement fails, nothing from the snapshot stays on the target, and you can run it again on the same project once you've fixed the cause. (If the connection drops while it commits, the error says so and asks you to check the target first.) Right after that transaction commits, the grants for `anon`, `authenticated` and `service_role` are set in a transaction of their own (see [Grants for anon, authenticated and service_role](#grants-for-anon-authenticated-and-service_role)). Foreign keys between two tables in the backup are the exception to the single transaction: they're added after that, in one more. If rows in your data already break one of them (deleting with triggers switched off, for example under `session_replication_role = replica`, can leave rows like that), the key is added as `NOT VALID` instead of failing the restore. Those rows come back as they are, new writes are still checked, and the report names the key and, when it can count them, how many rows break it. Keys on or into partitioned tables, keys into an extension's tables, and every key in an archive whose foreign key statements BackupDrill can't fully read stay in the main transaction, so a broken one rolls the whole restore back. A key over a generated column is added in the second step but is never relaxed, because the restore recomputes those values; if it breaks, that step fails. Keys added as `NOT VALID` don't fail a drill: the drill passes and lists them in its report. If a step after the main transaction fails for any other reason, the tables and data are already on the target and the error says so. Extensions the run installed stay installed, since the next run needs them too, and the empty-target check doesn't count objects that belong to an extension (except an extension's configuration tables, whose rows a dump can carry). One transaction holds a lock on every table, index and sequence until it commits, so a very large schema can run out of lock slots: on Supabase's smallest compute size, about a thousand tables (partitions count as tables). The restore then stops with nothing written and tells you how to raise `max_locks_per_transaction`.

Snapshots taken with 2.10.0 or later usually hold the Auth users as well. For those, `restore` writes the Auth users, the database and the triggers on the Auth tables that it can recreate in **one** transaction. Triggers it can't recreate, and policies on the Auth tables, are listed as manual steps. A foreign key like `profiles.id → auth.users` then finds its users. If anything fails before the commit, the target is left as it was. The grants and some foreign keys come after the commit, as with any restore (see above). A few things come with that:

- **`psql` is needed.** It comes from the same PostgreSQL client package as `pg_restore`, and both must be at least 14.25, 15.20, 16.16, 17.12 or 18.7 in their series, or a 19+ release (see [Requirements](#requirements)).
- **The target has to be a new project.** No Auth users, and no triggers or policies of its own on the Auth tables.
- **Links and codes from before don't work.** Password-reset, email-confirmation and email or phone change links that were pending at backup time are cleared.
- **Sessions don't carry over**, so users sign in again. Anonymous users can't get back into their old accounts, and users whose password hashes were encrypted with the old project's key need a password reset; the Auth notes from `backupdrill restore` and in the snapshot's `RECOVERY.md` give how many of each there are.
- **Auth settings are yours to set up again.** Sign-in providers, SMTP, redirect URLs and the site URL live in the Supabase dashboard, not in the database. Users who signed in with Google or GitHub keep that sign-in method; reconfigure the same OAuth app in the new project.
- **MFA factors aren't backed up.** Users who had MFA sign in with one factor until they enroll again.

If the restore is cut off while it commits, run `backupdrill restore --status` on the same machine with the same `BACKUPDRILL_TARGET_DATABASE_URL`:

- `in progress`: wait and run `--status` again.
- `aborted`: the restore rolled back. Fix the cause, then run the restore again.
- `committed`: the database transaction committed. If it says the grants or foreign keys after the commit may be missing, run `backupdrill restore --finish --confirm-target <ref>` with the original snapshot settings (including `--from-dir` if you used it); it can be run again safely.
- "This target isn't the database the record was written for": if `BACKUPDRILL_TARGET_DATABASE_URL` points somewhere else, set it to the target you restored into and run `--status` again. If the database was recreated since, its contents can't tell you what happened to the old one: check that the replacement has nothing in the schemas you restore before starting a new restore there.
- `unknown`, or no record on this machine: connect to the target and check for one of the snapshot's tables that wasn't there before, and whether `auth.users` has the snapshot's users. Run the restore again only once you've confirmed it rolled back.

`--skip-auth` leaves the Auth users out and restores the database the way 2.9 did; use it if you already copied the users into the target yourself.

Or restore by hand. For a snapshot with Auth users, follow step 4 of its `RECOVERY.md`, which restores `auth.dump` and `dump.pgcustom` in one transaction. For a snapshot without them, restore the dump into an **empty** database in one transaction too, without `--clean`; a `RECOVERY.md` written by 2.13.0 or later has the same commands. Install the extensions the snapshot lists first (step 2 of its `RECOVERY.md`, or `database.extensions` in `manifest.json`): the dump uses their types. If the snapshot's schema list includes `auth`, `storage` or `realtime`, keep in mind that a new Supabase project already has those schemas, with tables of their own: if the dump creates any of those tables again, the restore rolls back there. If that happens, email support@backupdrill.com with the project name and the snapshot time.

First save Supabase's root certificate as `supabase-ca.crt` in the folder you run the restore from. The connections below use it to check the Session Pooler's certificate, as the CLI does:

```bash
cat > supabase-ca.crt <<'PEM'
-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----
PEM
```

Before running the first `pg_restore` command below, check `pg_restore --version` and `psql --version` against the client versions under [Requirements](#requirements). Then write `database.list`, the archive's list without the `CREATE SCHEMA` entries for schemas the target already has (`public`, the ones you created for extensions, and the ones a new project comes with). The block uses `psql` to ask the target which schemas it has: when the terminal pauses, type the target's database password and press Enter (nothing shows while you type, and the password stays out of the URL, the command line and your shell history). Go on only if it prints `database.list is ready`; if it fails, fix the error and run it again:

```bash
(
  set -euo pipefail
  work=$(mktemp -d backupdrill-restore.XXXXXX)
  trap 'rm -rf "$work"' EXIT
  rm -f database.list
  IFS= read -rs PGPASSWORD || exit; export PGPASSWORD   # hidden prompt
  unset PGHOSTADDR PGOPTIONS PGSERVICE PGSERVICEFILE
  export PGGSSENCMODE=disable
  pg_restore -l dump.pgcustom > "$work/full.list"
  schema_entry='^[0-9]+; [0-9]+ [0-9]+ SCHEMA - '
  while IFS= read -r entry; do
    if [[ $entry =~ $schema_entry ]]; then
      printf '%s\n' "$entry" > "$work/entry.list"
      create=$(pg_restore -O -L "$work/entry.list" -f - dump.pgcustom | sed -n '/^CREATE SCHEMA /,$p')
      exists=$(psql -X -At -v ON_ERROR_STOP=1 -v create="$create" --dbname "postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt" <<'SQL'
select exists (select 1 from pg_namespace n,
  lateral (values ('CREATE SCHEMA "' || replace(n.nspname, '"', '""') || '";'),
                  (case when n.nspname ~ '^[a-z_][a-z0-9_]*$' then 'CREATE SCHEMA ' || n.nspname || ';' end)) c(s)
  where starts_with(:'create', c.s || E'\n'));
SQL
      )
      if [ "$exists" = t ]; then continue; fi
    fi
    printf '%s\n' "$entry"
  done < "$work/full.list" > "$work/database.list"
  mv "$work/database.list" database.list
  echo "database.list is ready"
)
```

Then restore. Use a `pg_restore` at least as new as the `pg_dump` that wrote the archive (`database.pgDumpVersion` in `manifest.json`). pg_restore 17 and newer write `SET transaction_timeout`, which PostgreSQL 16 and older reject, so with those the target has to run PostgreSQL 17 or newer. Type the password again when the terminal pauses, and wait for `restore committed` before you set the grants:

```bash
(
  set -euo pipefail
  IFS= read -rs PGPASSWORD || exit; export PGPASSWORD   # hidden prompt
  unset PGHOSTADDR PGOPTIONS PGSERVICE PGSERVICEFILE
  export PGGSSENCMODE=disable
  pg_restore --single-transaction --exit-on-error --no-owner --no-privileges -L database.list \
    --dbname "postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt" dump.pgcustom
  echo "restore committed"
)
```

An error before the commit rolls the restore back: the snapshot's tables aren't left on the target, but extensions you installed first stay, and a sequence that already existed there can keep a new value. If the connection drops during the commit, reconnect and check for one of the snapshot's tables that wasn't on the target before. Run it again only once you've confirmed the restore rolled back. If a foreign key into `auth.users` fails with `is not present in table "users"`, some restored rows point at users the target doesn't have; copy them in first, keeping their IDs (see [Tables that reference auth.users](#tables-that-reference-authusers)). If another foreign key reports a missing parent row, use the table and key values in the error to see what the restore is missing. If you need the data before you can fix that, delete that key's `FK CONSTRAINT` line from `database.list` (and its `COMMENT ... CONSTRAINT` line, if the key has a comment), run the restore again, and add the key back after fixing the reference. `backupdrill restore` can add such a key as `NOT VALID` after the commit when the snapshot has both tables and their data. That excludes keys involving partitioned tables, extension tables or generated columns, and if the CLI can't match the foreign key definitions to the archive's list, it keeps all of them in the main transaction. Don't use `--clean` against a Supabase project: it drops and recreates the `public` schema, and with it the grants Supabase put on it. `backupdrill restore` runs these steps for you and checks the target before and after; it doesn't copy in Auth users the snapshot doesn't have.

### Grants for anon, authenticated and service_role

supabase-js and the other client libraries reach your tables through the Data API, as `anon`, `authenticated` or `service_role`. Postgres refuses any table those roles have no grant on, with `42501 permission denied`, before row-level security even runs.

The dump doesn't carry grants, so a restored table only gets what the target project hands out by default. Supabase used to grant every new table in `public` to all three roles. It stopped doing that for new projects on May 30, 2026, and for existing projects on October 30, 2026 ([Supabase's announcement](https://github.com/orgs/supabase/discussions/45329)). On a project that has switched, a plain `pg_restore` brings back every table and row, and the app still gets `42501` on all of them. If the target grants `anon` access to new `public` tables by default, restored tables inherit those grants, including tables you kept private on the source. Views use their owner's rights by default and can expose rows if the owner bypasses RLS. A `security_invoker` view uses the caller's rights.

So each backup also records, in `manifest.json` under `database.grants`, what `anon`, `authenticated`, `service_role` and `PUBLIC` were granted on every table, view, sequence and function in the backed-up schemas (column-level grants and schema `USAGE` included). It reads them right before and right after the dump and keeps only the grants both reads agree on, for objects that weren't dropped and recreated in between. A grant added or removed while the dump runs is left off until the next backup. One taken away and given back during the dump looks unchanged to both reads, so it is kept. After the data is in, `restore` and `drill` take those four roles off every restored object and grant back exactly what the source had, whatever the target's defaults are, then read the grants back to check they took. Objects that belong to an extension are left alone. The report has an `API grants` line. `pg_restore` runs in its own process, so the grants can't go into its transaction: for the moment between its commit and the grants, the restored objects have the target's defaults. If setting the grants fails, `restore` tries to revoke those roles' access to the restored objects instead. If that works, your app gets `42501` until you grant what it needs; if it fails too, the error tells you to check the target's default grants before the app goes live.

Snapshots taken before 2.9.0 have no record. Restoring one of those, the CLI gives the three roles Supabase's old default access to every table, sequence and function in `public`, which is what those projects had unless you revoked it, and the `API grants` line says so. Revoke it on anything you had kept private. For tables in your own schemas, the CLI leaves the target's default grants as they are.

Restoring by hand, set the grants after `pg_restore`. A snapshot made with 2.9.1 or later has the SQL in its `RECOVERY.md`: one `do` block that does what `restore` does. It takes those roles off everything the restore created, grants back what the source had, and skips with a warning any grant whose object isn't there. 2.9.0 wrote a revoke and the grants for each recorded object instead, which misses objects that changed while the backup ran, so restore those snapshots with `backupdrill restore`. Snapshots from before 2.9.0 have no record: run this to give the three roles Supabase's old defaults in `public`, then revoke on the tables you keep private:

```sql
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;
```

### Storage access rules

Private buckets rely on the policies on `storage.objects` (and sometimes `storage.buckets`) to decide who can read and upload which files. They live in the `storage` schema, which isn't in the dump unless you back it up on purpose, so a new project gets your files back with no rules at all, and nobody can reach them through the API.

Since 2.16.0, each backup also records those policies in `manifest.json` under `storagePolicies`: name, table, permissive or restrictive, command, roles, and the `USING` and `WITH CHECK` expressions. It reads them before the dump and again after the Storage copy, and keeps them only if both reads match. If they changed in between, or the backup's role can't read them, the manifest says why and the restore leaves them to you, as before. A backup whose schema list already includes `storage` has the policies in the dump and doesn't record them separately.

When the same run also uploads the files into the target project (`--target-supabase-url`), `restore` creates the recorded policies after the data and the grants are in, in one transaction, and reads them back. A restore of the database alone leaves the target's Storage policies as they are and points you to the SQL in `RECOVERY.md`. If any one of the policies fails (say it calls a function from a schema that isn't in the backup, or names a role the new project doesn't have), none are created, so a restrictive rule can't go missing while the permissive ones it limits are in place. It also creates none if the target's Storage tables already hold files or buckets, which the recorded policies could open up, already have policies that differ from the recorded ones, or have row level security turned off. In those cases, and when it can't check or create the policies, `restore` doesn't upload the files either.

Restored files come back without an owner and with new upload times and metadata. A policy can read those columns in a way that changes what it allows: `owner_id IS NULL`, for example, matches every restored file. So `restore` leaves all the policies to you when one reads a column that changes, uses `owner` or `owner_id` other than in a plain `=` comparison, or passes the file's columns to a function of your own. The files are still uploaded, and nobody can reach them through the API until the policies exist. Set the columns the policies need, then run the SQL in `RECOVERY.md`.

Whenever `restore` tries to create the recorded policies and doesn't, the database restore still stands, `restore` exits with status 1 and says why, and `RECOVERY.md` has the SQL. A database-only restore of a snapshot with files doesn't create them, but it checks the target's Storage tables without changing them: if row level security is off there, or policies other than the recorded ones are already in place, it says the files shouldn't be uploaded yet and exits with status 1. `restore --finish` creates the policies only if the restore it finishes was uploading the files too. When the snapshot has no copy of the policies (they changed during the backup, or couldn't be read), `restore` prints a warning and you recreate them from your own migrations. `drill` rebuilds the policies one by one in the sandbox against empty copies of the Storage tables and fails if one can't be created; a policy that needs something the sandbox doesn't have, such as `auth.users` or a Storage function of your own, is reported as not checked.

Restoring by hand, run the SQL in step 6 of the snapshot's `RECOVERY.md` after the grants. It stops without changing anything if the project's Storage tables already have policies or have row level security turned off.

### Tables that reference auth.users

This section is about snapshots without Auth users: those taken before 2.10.0, with `--no-auth`, or by a role that couldn't read the Auth tables, and restores with `--skip-auth`. (A snapshot's `manifest.json` says under `auth` whether it has them.) Plenty of Supabase apps have a table like `profiles` whose `id` is a foreign key to `auth.users(id)`. When the restore recreates that key in a new project, Postgres checks every `profiles` row against `auth.users`, and in a new project that table is empty, so the restore fails.

A drill of such a snapshot can't catch this. Its sandbox has no `auth.users` at all, so the drill reports that foreign key as a skipped Supabase-managed object and passes. `restore --dry-run` checks it against the real target and tells you how many rows have nothing to point at:

```
✗ references outside the backup: public.profiles → auth.users (profiles_id_fkey): 200 of 200 row(s) point at auth.users rows the target doesn't have
```

While that check fails, no snapshot data is written. Copy the users into the new project first, then run the restore. While the old project is still reachable, the Postgres tools can do it. Use the Session pooler string of each project and save `supabase-ca.crt` as shown under the manual restore above. When the terminal pauses, type the old project's database password and press Enter, then the new project's (nothing shows while you type, and the passwords stay out of your shell history):

```bash
read -rs OLD_PW; read -rs NEW_PW
PGGSSENCMODE=disable PGPASSWORD="$OLD_PW" pg_dump --data-only --table=auth.users --table=auth.identities \
  "postgresql://postgres.<old-ref>@<old-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt" |
  PGGSSENCMODE=disable PGPASSWORD="$NEW_PW" psql -v ON_ERROR_STOP=1 \
  "postgresql://postgres.<new-ref>@<new-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt"
unset OLD_PW NEW_PW
```

Copy `auth.identities` with `auth.users` to keep the sign-in records, and set up the providers again in the new project. A recreated SSO provider gets a new ID, so check whether its users can still reach their original accounts. Users can keep their old passwords if the new project can read their password hashes; users whose hashes were encrypted with the old project's key need a password reset. If the old project is gone, the users can only come from a backup that includes them: a backupdrill snapshot taken with 2.10.0 or later, or Supabase's own daily backups on a paid plan.

Triggers you created on `auth.users`, such as the common one that inserts a `profiles` row on sign-up, belong to that table, so a snapshot without Auth users doesn't have them either. Create them again after the restore.

## 2.0 migration — `restore` flags changed

Restore now refuses to take credentials on the command line (argv is visible to
every process on the machine):

- `--target-database-url <url>` was **removed**. Set `BACKUPDRILL_TARGET_DATABASE_URL`
  (or let the hidden prompt ask) and pass `--database` to say you want the
  database restored.
- Writing to a target now requires `--confirm-target <target-ref>` — type the
  target project's ref to confirm. Run `--dry-run` first to preview every check.
- The service-role key for Storage upload comes from
  `BACKUPDRILL_TARGET_SERVICE_ROLE_KEY` (or the hidden prompt), never a flag.

`backup`, `drill` and `estimate` are unchanged.

## GitHub Action / scheduled backups

Want this running on a schedule without paying for a server? Use the [Supabase Backup with BackupDrill](https://github.com/backupdrill/supabase-backup-action) action. It installs `pg_dump` 17 from the PostgreSQL apt repo (PGDG), runs `backupdrill backup` with the newest 2.x release of this CLI, and with `drill: "true"` restores the new snapshot into a throwaway Postgres on the runner and checks it.

```yaml
# .github/workflows/supabase-backup.yml in your own (private) repo
name: supabase-backup
on:
  schedule:
    - cron: "0 3 * * 0" # weekly; read the egress section above before going daily
  workflow_dispatch: {}
permissions:
  contents: read
concurrency:
  group: supabase-backup
  cancel-in-progress: false
jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: backupdrill/supabase-backup-action@v1
        with:
          database-url: ${{ secrets.BACKUPDRILL_DATABASE_URL }}
          s3-bucket: ${{ secrets.BACKUPDRILL_S3_BUCKET }}
          s3-access-key-id: ${{ secrets.BACKUPDRILL_S3_ACCESS_KEY_ID }}
          s3-secret-access-key: ${{ secrets.BACKUPDRILL_S3_SECRET_ACCESS_KEY }}
          s3-endpoint: ${{ secrets.BACKUPDRILL_S3_ENDPOINT }}
          s3-region: ${{ secrets.BACKUPDRILL_S3_REGION }}
          drill: "true"
```

Add the secrets under Settings → Secrets and variables → Actions:

- **Required:** `BACKUPDRILL_DATABASE_URL`, `BACKUPDRILL_S3_BUCKET`, `BACKUPDRILL_S3_ACCESS_KEY_ID`, `BACKUPDRILL_S3_SECRET_ACCESS_KEY`
- **Optional (destination):** `BACKUPDRILL_S3_ENDPOINT` (for R2/B2) and `BACKUPDRILL_S3_REGION` (AWS S3 needs the bucket's region; R2 works with the default `auto`). A readable project name goes in the `project-name` input.
- **Optional (alerts):** `BACKUPDRILL_PING_URL`, passed as `ping-url`. See [Alerts with Healthchecks.io](#alerts-with-healthchecksio).
- **Optional (Storage files):** the four `BACKUPDRILL_SUPABASE_STORAGE_*` values, passed as the `supabase-storage-endpoint`, `-region`, `-access-key-id` and `-secret-access-key` inputs. Leave them out to back up the database only.

The action's README lists every input and output.

Prefer a plain workflow file? [`examples/scheduled-backup.yml`](https://github.com/backupdrill/cli/blob/main/examples/scheduled-backup.yml) runs the backup without the action and without a drill. Copy it into your own repo at `.github/workflows/scheduled-backup.yml` and add the same secrets. (It lives under `examples/` here so GitHub doesn't try to run it in this repo.) It runs daily and can also be started by hand from the Actions tab.

Before switching to a **daily** schedule, read the egress-cost section above — every run is egress on your Supabase bill.

## Docker / scheduled backups on your own server

If you'd rather run backups on a machine you already have (a home server, a NAS, Unraid, any Docker host), use the image at `ghcr.io/backupdrill/backupdrill`. The image includes the CLI and `pg_dump` 17. It contains no credentials; configure it with the `BACKUPDRILL_*` environment variables listed above.

Set `BACKUPDRILL_CRON` and the container stays up and runs `backupdrill backup` on that schedule. The time zone comes from `TZ` (UTC if unset). If a scheduled backup is still running when the next one is due, the scheduler skips that run. A backup you start yourself with `docker exec` isn't covered by this and can overlap with a scheduled one.

```bash
docker run -d --name backupdrill --restart unless-stopped \
  -e BACKUPDRILL_CRON="0 3 * * 0" \
  -e TZ="Europe/Berlin" \
  -e BACKUPDRILL_DATABASE_URL="postgresql://postgres.<ref>:<pw>@<pooler-host>:5432/postgres" \
  -e BACKUPDRILL_PROJECT_NAME="my-app" \
  -e BACKUPDRILL_S3_ENDPOINT="https://<account>.r2.cloudflarestorage.com" \
  -e BACKUPDRILL_S3_BUCKET="my-backups" \
  -e BACKUPDRILL_S3_ACCESS_KEY_ID="…" \
  -e BACKUPDRILL_S3_SECRET_ACCESS_KEY="…" \
  -e BACKUPDRILL_PING_URL="https://hc-ping.com/<uuid>" \
  ghcr.io/backupdrill/backupdrill:latest
```

- Without `BACKUPDRILL_CRON` the container runs one backup and exits with the CLI's exit code, which suits a host cron job or a scheduler you already use.
- Arguments go straight to the CLI: `docker run --rm -e … ghcr.io/backupdrill/backupdrill estimate` or `… --help`. To start a backup now in a running scheduled container: `docker exec backupdrill backupdrill backup`.
- `BACKUPDRILL_CRON` takes a standard 5-field expression or a shortcut such as `@daily`. Anything else stops the container at start (exit code 64) instead of leaving it idle.
- `drill` needs Docker to start its throwaway Postgres, and the image doesn't get access to your Docker daemon, so run drills where Docker is available (your machine, or the GitHub Action with `drill: "true"`).
- Tags: `latest`, the CLI version (e.g. `2.11.1`), and `sha-<commit>`. Images are built for amd64 and arm64.

## Alerts with Healthchecks.io

A scheduled backup can fail quietly, or not run at all: a cron entry that never fires, a runner that dies, a workflow GitHub disabled. `backup` and `drill` can report every run to a [Healthchecks.io](https://healthchecks.io) check (a self-hosted Healthchecks works the same), and Healthchecks alerts you when a run fails or a success ping doesn't arrive on time.

Create a check whose schedule and grace time match your job, copy its ping URL, then:

```bash
export BACKUPDRILL_PING_URL="https://hc-ping.com/<uuid>"
backupdrill backup
```

`--ping-url <url>` and a `"pingUrl"` key in the config file work too (same precedence as everything else). Each run sends a start ping, then either a success or a failure ping:

- `<url>/start` before it begins, so Healthchecks shows how long the run took and alerts if it runs past the grace time;
- `<url>` when it succeeds, with a one-line summary in the body (tables, Storage files and the snapshot name; for `drill`, rows restored and restore time);
- `<url>/fail` when it fails, with the error in the body. For a drill that ran but didn't pass, that's the failed checks. Before it's sent, the CLI filters out the connection strings, passwords, hostnames, IP addresses, project refs and bucket keys it can recognise, plus the parts of Postgres errors that usually quote row values or SQL (`DETAIL`, `CONTEXT`, `Command was`). It's a filter, not a guarantee: a sensitive value it doesn't recognise can still reach Healthchecks. The full error stays in the job's own output.

Both pings of a run carry the same `rid`, so Healthchecks pairs them even if two runs overlap. If you schedule both `backup` and `drill`, give each its own check: on a shared check, the daily backup's success pings would keep it up while a weekly drill that stopped running went unnoticed.

A ping never changes the result of a run. Each request times out after 10 seconds and is retried twice on network errors and 5xx responses; if it still fails, the CLI prints a warning and carries on, with the same exit code it would have had without a ping URL.

## Prometheus metrics

`backupdrill exporter` serves [Prometheus](https://prometheus.io) metrics about the backups in your bucket, and about the restore drills you run with `--record`. It reads the bucket each time Prometheus scrapes it and never writes, so a key with read-only access to the bucket is enough.

```bash
# reads the same BACKUPDRILL_S3_* and BACKUPDRILL_PROJECT_NAME settings as backup and drill
backupdrill exporter                  # http://127.0.0.1:10059/metrics
backupdrill exporter --host 0.0.0.0   # when Prometheus runs on another machine
```

It listens on `127.0.0.1` unless you pass `--host`, because every scrape costs a few requests against your bucket and the port shouldn't end up open to the internet by accident. `--port` changes the port.

Drill results only show up if the drill leaves them in the bucket. Add `--record` to your drill job: when the drill finishes, it writes one small JSON file to `<prefix>/<project>.drills/`, named after the time it finished, whether it passed and a random tag (`2026-10-20T04-12-09-311Z-passed-3f9a1c07.json`). Each drill writes a file under its own name instead of updating a shared one, so the order in which two overlapping drills finish writing doesn't matter. Only the outcome, the time, the snapshot name and the restore time are stored, never the check details. A drill that stops early (Docker isn't running, the bucket is empty) is recorded as not passed. `--record` needs write access to the bucket; if the write fails, the drill prints a warning and its own result and exit code stay the same. Without `--record`, `drill` only reads the bucket, as before.

```bash
backupdrill drill --record
```

Point Prometheus at it. One exporter watches one project. The exporter doesn't add a project label, so set one in the scrape config:

```yaml
scrape_configs:
  - job_name: backupdrill
    scrape_interval: 1m
    static_configs:
      - targets: ["backup-host:10059"]
        labels:
          project: my-app
```

For a second project, run a second exporter with `--project-name` and a different `--port`.

| Metric | Meaning |
|---|---|
| `backupdrill_up` | 1 if the bucket was read, 0 if not (the reason goes to the exporter's log) |
| `backupdrill_scrape_duration_seconds` | How long reading the bucket took |
| `backupdrill_build_info{version}` | CLI version, always 1 |
| `backupdrill_snapshots` | Snapshot folders for the project, complete or not |
| `backupdrill_backup_last_success_timestamp_seconds` | When the newest complete snapshot finished (`createdAt` in its `manifest.json`); 0 if there is none |
| `backupdrill_latest_snapshot_dump_bytes` | Size of the database dump in that snapshot |
| `backupdrill_latest_snapshot_storage_files`, `_storage_bytes` | Storage files in that snapshot and their total size; 0 for a database-only backup |
| `backupdrill_latest_snapshot_tables`, `_estimated_rows` | Tables captured, and the row count Postgres estimated at backup time |
| `backupdrill_drill_last_run_timestamp_seconds` | When the last recorded drill finished, passed or not; 0 if none |
| `backupdrill_drill_last_run_passed` | 1 if that drill passed, 0 if not |
| `backupdrill_drill_last_success_timestamp_seconds` | When the last recorded drill that passed finished; 0 if none |
| `backupdrill_drill_last_success_restore_duration_seconds` | How long the database restore took in that drill |

A snapshot counts as complete once its `manifest.json` exists, because the backup writes it last. While there is no complete snapshot, the `latest_snapshot` metrics are left out. `backupdrill_drill_last_run_passed` appears once a drill has been recorded, and the restore duration once a recorded drill has passed. A manifest dated more than 10 minutes in the future counts as a failed read (`backupdrill_up 0`), and a drill file named with such a time is skipped with a warning in the log: either would hold back the alerts that work out an age from that timestamp. Check the clock on the machine that wrote it.

Alert rules to start from. Save them as `backupdrill-alerts.yml`, list that file under `rule_files` in `prometheus.yml` and reload Prometheus; `promtool check rules` passes on them:

```yaml
groups:
  - name: backupdrill
    rules:
      - alert: BackupdrillBucketUnreadable
        expr: backupdrill_up == 0
        for: 15m
      - alert: SupabaseBackupMissing
        # daily backups; use 8 * 86400 for weekly
        expr: time() - backupdrill_backup_last_success_timestamp_seconds > 26 * 3600
        for: 15m
      - alert: SupabaseBackupShrank
        expr: backupdrill_latest_snapshot_dump_bytes < 0.7 * max_over_time(backupdrill_latest_snapshot_dump_bytes[7d])
      - alert: SupabaseRestoreDrillFailed
        expr: backupdrill_drill_last_run_passed == 0
      - alert: SupabaseRestoreDrillMissing
        # weekly drills
        expr: time() - backupdrill_drill_last_success_timestamp_seconds > 8 * 86400
        for: 1h
```

What a scrape costs: one list request per 1,000 snapshot folders and one per 1,000 drill files, plus reads of the newest `manifest.json` and the newest passing drill file. The manifest is fetched with `If-None-Match`, so when it hasn't changed the bucket answers `304 Not Modified` and nothing is downloaded. That matters once you back up Storage files, since the manifest lists every file. At a one-minute interval this comes to about 86,000 list requests and 86,000 small reads a month; check your storage provider's request pricing. Each read of the bucket stops half a second before Prometheus's scrape timeout (10 seconds if there's no Prometheus header), so a slow bucket shows up as `backupdrill_up 0` instead of a failed scrape.

## Roadmap

- [x] Database backup → your bucket, with checksummed manifest
- [x] **Storage file sync** (the files Supabase restores leave behind)
- [x] `estimate` — project your monthly Supabase egress cost before you schedule
- [x] `drill` — restore a snapshot into an ephemeral Postgres and prove it comes back
- [x] Storage-file integrity check inside the drill (checksums, sampled by default)
- [x] `restore` — recover a snapshot into a fresh Supabase project: database through the drill-grade engine with verification, Storage uploaded back with per-file reconciliation (local download remains an option)
- [x] GitHub Action wrapper
- [x] `exporter` — Prometheus metrics for backups and recorded drills
- [x] Auth users (`auth.users`, `auth.identities`): backed up, restored in the same transaction as the database, checked in drills

For scheduling, automated restore drills, and alerting, use the hosted service at [backupdrill.com](https://backupdrill.com).

## Versioning & stability

`backupdrill` follows [semantic versioning](https://semver.org/). From **1.0.0** onwards the
following is the stable public surface — breaking it requires a major version bump:

- the commands (`backup`, `drill`, `restore`, `estimate`, `exporter`) and their flags
- the `BACKUPDRILL_*` environment variables and the config-file keys
- the layout written to your bucket, and the shape of `manifest.json` and the drill record files
- the names and meaning of the metrics `exporter` serves

`manifest.json` carries a `schemaVersion` so the format can evolve safely. A snapshot whose
`schemaVersion` is newer than this CLI supports is **refused with a clear message** rather than parsed on a best-effort basis —
for a backup tool, silently misreading an archive is the worst possible failure. Snapshots taken
before 1.0 have no `schemaVersion` and are treated as version 1, so older backups stay readable.

The package's **JavaScript exports are internal** to the hosted BackupDrill product and are not
covered by this promise; they may change in any release. Use the CLI if you need a stable contract.

## Elsewhere

- The PostgreSQL.org software catalogue lists backupdrill under [Administration/development tools](https://www.postgresql.org/download/products/1-administrationdevelopment-tools/).
- The [pgAdmin blog aggregator](https://www.pgadmin.org/blogs/) carries our guide to backing up a Supabase database with pgAdmin's Backup and Restore dialogs.
- [backupdrill on StackShare](https://stackshare.io/backupdrill).
- A [ZAP success story](https://www.zaproxy.org/success/backupdrill/) describes the weekly ZAP baseline scan we run against our website.
- The agent skill in [`plugin/`](https://github.com/backupdrill/cli/tree/main/plugin) is also published on the [Tessl registry](https://tessl.io/registry/backupdrill/supabase-backup) and [LobeHub](https://lobehub.com/skills/backupdrill-cli-supabase-backup).
- The [backupdrill/supabase-backup orb](https://circleci.com/developer/orbs/orb/backupdrill/supabase-backup) runs backups and restore drills in CircleCI pipelines.
- [Our HackerNoon author page](https://hackernoon.com/u/superlede), with an article on five ways Supabase backups fail and how to test restores for each.

## License

MIT
