# Which backup contains booking B-102?

Try this before a migration handover. It uses made-up bookings and three temporary databases, one source and two restore targets.

## Before you run it

Use Bash, PostgreSQL 17 command-line and server tools, and an unprivileged local user on macOS or Linux. Put initdb, pg_ctl, psql, createdb, pg_dump and pg_restore on your PATH. Run the whole block in a fresh terminal. It creates a private temporary cluster with TCP disabled and stops it on exit. After the server stops, you can remove the temporary directory printed at the start.

## Predict the result

The booking app has 100 bookings when we export A. Two bookings arrive before we export B. If both files restore without errors, which restored copy should contain booking B-102?

```bash
env -i PATH="$PATH" LC_ALL=C /bin/bash -eu <<'LAB'
umask 077
lab="$(mktemp -d /tmp/bookings.XXXXXXXX)"
echo "Temporary lab directory: $lab"
cd "$lab"
export HOME="$lab" PGHOST="$lab" PGPORT=55672 PGUSER=local_lab PGDATABASE=postgres
initdb -D "$lab/db" -U local_lab --no-locale -E UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$lab/db" -l "$lab/server.log" -o "-c listen_addresses='' -k $lab -p 55672 -c unix_socket_permissions=0700" -w start
trap 'pg_ctl -D "$lab/db" -m fast -w stop' EXIT
for db in source_demo restore_a restore_b; do createdb "$db"; done

psql -X -v ON_ERROR_STOP=1 -d source_demo <<'SQL'
CREATE TABLE public.bookings(id integer PRIMARY KEY, reference text UNIQUE NOT NULL);
INSERT INTO public.bookings SELECT n, 'B-'||n FROM generate_series(1,100) AS n;
SQL
pg_dump -Fc -f before.dump source_demo
psql -X -v ON_ERROR_STOP=1 -d source_demo -c "INSERT INTO public.bookings VALUES (101,'B-101'),(102,'B-102');"
pg_dump -Fc -f after.dump source_demo

pg_restore --exit-on-error --no-owner --no-privileges --dbname=restore_a before.dump
pg_restore --exit-on-error --no-owner --no-privileges --dbname=restore_b after.dump
for db in source_demo restore_a restore_b; do
  psql -X -At -v ON_ERROR_STOP=1 -d "$db" -c "SELECT current_database(), count(*), count(*) FILTER (WHERE reference='B-102') FROM public.bookings"
done
LAB
```

## Compare your results

Local run on PostgreSQL 17.12, 22 December 2026. Columns show the database, total bookings and the number of matches for B-102.

```text
source_demo|102|1
restore_a|100|0
restore_b|102|1
```

Both restores completed successfully. A contains every booking that existed at its snapshot time. If the handover needs all 102 bookings, only B will do.

## Apply it to a handover

Agree on the last write that must be included. Pick a harmless reference known to exist by that point. Restore the backup somewhere isolated and look for that record. Check required files separately. Finding one booking doesn’t prove every row, file or app workflow came back.

This exercise covers plain PostgreSQL only. It does not run BackupDrill or test a hosted Supabase project.

To see what the CLI checks against a snapshot, run the [reproducible drill](../reproducible-drill/) or read the [sample report](https://backupdrill.com/drill-report). The [Supabase restore testing guide](https://backupdrill.com/guides/test-supabase-backup-restore#snapshot-cutoff) explains how to choose a record to check.
