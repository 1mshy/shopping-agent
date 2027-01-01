# Backup and restore

Agentic Dasher keeps everything in one SQLite file on the `data` volume (`/data/agentic-dasher.db` in the container), plus one key file beside it (`/data/secret.key`) that encrypts stored secrets such as channel tokens.

## What the app backs up

Once a day (03:15 UTC), the app writes a complete copy of the database with SQLite's `VACUUM INTO`, while it keeps running. The copies land in `/data/backups/` as `agentic-dasher-<UTC date>T<UTC time>Z.db`, and the seven newest are kept. A start makes one too when there is none since the last 03:15 UTC, so a machine that is off at that hour still has its copy, and restarts do not push older copies out. A copy is written under a `.partial` name and renamed when it is complete, so a file with the final name is always a whole database.

Before an upgrade changes the database, the app writes one more copy, named after the schema level it holds: `agentic-dasher-level-17-before-upgrade-20261125T100000Z.db` is the database as the version with level 17 left it. The last two of these are kept, apart from the seven. If the upgrade fails after its copy, the log says `The database was not upgraded`, what failed, whether anything was changed, and the name of the copy. The container then starts over and over, and the copy is not made again. The app deletes only copies that it named itself; a file you put there under another name stays.

If that copy cannot be written, the upgrade does not run, nothing is changed and the app does not start. The log then begins `The database was not upgraded.` and says what to do: make room, put the rights of the folder in order, or restore a backup where the database file is damaged. With no room left at all, where `/data` itself cannot be written, or where the database file is too damaged to be opened, the app stops before it comes to the upgrade: the log then shows only the error of the database (`disk I/O error`, `attempt to write a readonly database`, `database disk image is malformed`, `file is not a database`). The same remedies hold.

These copies protect you from a bad write or a failed upgrade. They sit on the same volume as the live database, so they do not protect you from losing the volume. Copy them somewhere else on your own schedule:

```sh
docker compose cp core:/data/backups/. ./agentic-dasher-backups
docker compose cp core:/data/secret.key ./agentic-dasher-backups/secret.key
```

Keep `secret.key` with the backups and treat it like a password. Without it the database still opens and your watches and price history are intact, but stored channel tokens cannot be read and have to be entered again. If you set `SECRET_KEY` in the core's environment instead, there is no key file: keep that value safe.

Compose does not hand `SECRET_KEY` over from your shell or `.env`: the name is a common one, and another program's key would stop the start or make the stored tokens unreadable. To set it on purpose, put this in `compose.override.yaml` beside the root `compose.yaml`, and `DASHER_SECRET_KEY` in `.env`: 32 bytes in base64 (`openssl rand -base64 32`), or, on an app that already has a key file, the text of that file, or the stored secrets cannot be read.

```yaml
services:
  core:
    environment:
      SECRET_KEY: ${DASHER_SECRET_KEY:?}
```

## Never open the live database from the host

Do not run `sqlite3`, a database browser or a copy command against `agentic-dasher.db` while the container is running. The app holds the file in WAL mode, and a second program on the host can corrupt it or copy a torn file. Take a backup from `/data/backups/`, or stop the app first.

## Restore

Run these commands in the folder you start the app from. Compose names the volume after that folder, so from a renamed or a second folder they work on another, empty volume.

1. Stop the app.

   ```sh
   docker compose down
   ```

2. List the backups.

   ```sh
   docker compose run --rm --no-deps --entrypoint ls core -l /data/backups
   ```

   Put the one you want in place of the live database: replace the file name in the `cp` line. The old database is kept in the folder `/data/before-restore`, with its write-ahead files, which can hold its last changes.

   ```sh
   docker compose run --rm --no-deps --entrypoint sh core -c '
     cd /data &&
     cp backups/agentic-dasher-20261125T031500Z.db restored.db &&
     mkdir before-restore &&
     mv agentic-dasher.db* before-restore/ &&
     mv restored.db agentic-dasher.db
   '
   ```

   If it reports an error, do not start the app before you have read it. With a wrong file name, nothing was moved. If it says that `before-restore` exists, nothing was moved either: an earlier restore left that folder. Look at what is in it before you remove or rename it, then run the command again. (A file `restored.db` that is left over is replaced by the next run.)

   ```sh
   docker compose run --rm --no-deps --entrypoint ls core -l /data/before-restore
   docker compose run --rm --no-deps --entrypoint mv core /data/before-restore /data/before-restore-1
   ```

   The second command renames it to `before-restore-1` (or another free name): where that name is taken, the folder would land inside the older one.

   To restore from a copy on the host, write it into the volume first, then run the restore command of this step with its name. Do not use `docker compose cp` for this: it needs a container, which `down` removed, and the file keeps your host user's id, so the app may not be able to read it.

   ```sh
   docker compose run --rm -T --no-deps --entrypoint sh core -c '
     umask 077 && mkdir -p /data/backups && cat > /data/backups/agentic-dasher-20261125T031500Z.db
   ' < ./agentic-dasher-backups/agentic-dasher-20261125T031500Z.db
   ```

   If this is not the volume that the backup was made on, write the backup's key into it too, also when the app has already been started on it. Without that key the stored secrets cannot be read.

   ```sh
   docker compose run --rm -T --no-deps --entrypoint sh core -c '
     cd /data && umask 077 && cat > restored.key &&
     if [ -e secret.key ]; then mv secret.key secret.key.$(date +%Y%m%dT%H%M%S); fi &&
     mv restored.key secret.key
   ' < ./agentic-dasher-backups/secret.key
   ```

   A key that was there is kept beside it, with the time in its name.

   On a new volume, before the app's first start, there is no old database to move and no backups folder. Write the key with the command above and the database straight into place. If this one says `File exists`, the volume has a database already and nothing was written: use the commands before it.

   ```sh
   docker compose run --rm -T --no-deps --entrypoint sh core -c '
     umask 077 && set -C && cat > /data/agentic-dasher.db
   ' < ./agentic-dasher-backups/agentic-dasher-20261125T031500Z.db
   ```

3. Start the app.

   ```sh
   docker compose up -d
   ```

4. Check `http://localhost:8080/api/health`. `db` should be `ok`, and `migrationLevel` shows the schema level. A backup made by an older build is upgraded at start-up; a backup made by a newer build than the one you are running is refused, and the log says so.

The folder `/data/before-restore` can stay: it only takes space. The next restore refuses to run until it is renamed, with the command in step 2.

### Go back to the version before an upgrade

An older version refuses a database that a newer one has upgraded. To go back, stop the app, check out and build the version you had (`git checkout <commit>`, `docker compose build`), and restore the `-before-upgrade-` copy with the steps above. What was recorded since the upgrade is not in it. Where the log said that nothing was changed, there is nothing to restore: build the version you had and start it. With the newer version still installed the same copy is only upgraded again.

## When a table takes no more rows

The app lets SQLite number its rows. A row added by hand with an id of its own can leave a table with no id for the next one: a row with the id -1, one with a lower id when the table holds no higher one, or, in the chat's tables, one near the largest id there is. An edit of the `sqlite_sequence` table can do the same to the chat. Since schema level 16 the database refuses most such rows, not all. An upgrade does not repair a table that is already stopped: it succeeds, and `/api/health` still says `ok`.

What you see, by the table that is stopped:

- **Price observations, alerts or deliveries:** the sweep logs a line with `"event":"check_error"` for each listing concerned, whose error begins `DrizzleQueryError: Failed query: insert into` and names the table (`price_observation`, `notification_event` or `delivery`). The line does not say why the insert was refused.
- **Price observations, in a search:** the search ends as completed without the listings it could not store, and logs `"event":"read_not_saved"`.
- **The chat:** opening a chat or sending a message fails with a server error, or a watch the assistant proposes is not saved, which logs `"event":"tool_error"`.

Restore the newest backup from before the row was added or the table edited. A backup made after it holds the same fault.

## What a restore does not bring back

Anything that happened after the backup was made: price observations, alerts and settings changed since then. Pending notifications that were already sent before the backup will not be sent again; ones recorded but not yet accepted by a channel at backup time will be retried.
