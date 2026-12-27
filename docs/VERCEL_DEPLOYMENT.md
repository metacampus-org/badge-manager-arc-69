# Deploy `badge-manager-arc-69` on Vercel with Neon Postgres

This guide sets up the database for a hosted `badge-manager-arc-69` deployment on Vercel. It covers creating a Neon Postgres database, pointing the Vercel project at it with `DATABASE_URL`, letting the app create its tables, and setting up the first campus so the Treasury login (`/auth/treasury-login`) can show its QR code.

The hosted app is served at `https://badge-manager.metacampus.org`. For deploying the Algorand auth and badge apps, see [`docs/TESTNET_REDEPLOY.md`](TESTNET_REDEPLOY.md). For the end-to-end TestNet check, see [`docs/TESTNET_SMOKE_TEST.md`](TESTNET_SMOKE_TEST.md).

## Why this matters

On the original 0.1.7 deployment, no database was created in Neon and `DATABASE_URL` was not set. The mC Badge Manager App Treasury login showed no QR code, because `GET /api/auth/treasury/campuses` returned `500` with "Could not load campuses". Without `DATABASE_URL`, the app falls back to a local SQLite file, which does not work on Vercel (see [Troubleshooting](#troubleshooting)).

## 1. Create the Neon database

1. In [Neon](https://neon.tech), create a project. Neon creates a default database with it; you can keep that database or create another one in the project.
2. Open the project's connection details and copy the connection string. It looks like:
   ```
   postgres://USER:PASSWORD@HOST/DBNAME?sslmode=require
   ```
   Treat it as a secret. Do not paste it into git, issues, chat, or any `NEXT_PUBLIC_*` variable.

## 2. Set `DATABASE_URL` on Vercel and deploy

1. In Vercel, open the `badge-manager-arc-69` project and go to **Settings** → **Environment Variables**.
2. Add `DATABASE_URL` with the Neon connection string as its value, and enable it for **Production** (add Preview too if you use preview deployments). Keep the name exactly `DATABASE_URL`: it is read on the server only. Never name it `NEXT_PUBLIC_DATABASE_URL` or any other `NEXT_PUBLIC_*` name, because `NEXT_PUBLIC_*` values are compiled into the browser bundle.
3. Make sure the project's Node.js version is **24.x**. `package.json` declares `"engines": { "node": "24.x" }`, and the Neon adapter (`@neondatabase/serverless`) needs the global `WebSocket` that Node 24 provides.
4. Deploy, or redeploy the latest deployment. Environment variable changes only apply to new deployments, so a deployment built before `DATABASE_URL` was set keeps running without it.

Never commit `DATABASE_URL` or a real connection string. Keep local values in `.env.local`, which is gitignored.

## 3. Let the app create its tables

Deploying does not create tables, and no manual SQL is needed. The app creates its Postgres schema (`lib/storage/postgres-schema.ts`) automatically, once, on the first database query. The statements are idempotent (`CREATE ... IF NOT EXISTS`), and the schema version is recorded in the `schema_version` table.

To trigger it:

1. Open `/auth/treasury-login` on the deployment, or request `GET /api/auth/treasury/campuses`. Either one reads the campus list from the database.
2. In the Neon console, open the database's tables and confirm the app tables are there, including `schema_version`, `campuses`, `departments`, `courses`, `students`, `campus_treasury_history`, `badge_requests` and `badge_issuances`.

At this point `GET /api/auth/treasury/campuses` should return `200` with `"success": true`. On a fresh database the list is empty, so the Treasury login shows "No campus has a Treasury set up yet." instead of a QR code. That is expected until step 4 is done.

## 4. Create a campus and set its Treasury

A fresh database has no campuses. Admin sign-in is on the path toward Institutional SSO and the mC Badge Manager App; for now, use the super admin sign-in to do this setup.

1. Sign in as a super admin. Only a super admin can create a campus or set a campus Treasury.
2. Open **Campuses** (`/university-admin/academics`) and create a campus on the **Campuses** tab.
3. On that campus row, use **Set Treasury** and save the campus Treasury address. It is stored on the campus, and the change is recorded in the campus Treasury history.
4. Open `/auth/treasury-login` again. The campus now appears in the list, and the QR code for signing in with the mC Badge Manager App appears (if more than one campus has a Treasury, pick the campus first).

## 5. Migrating old data (optional)

A fresh database does not need any import. Only if an older local SQLite database already holds real university sign-ups or transcripts, copy them into Postgres with the existing import script, `scripts/admin/import-university-records.ts`, as described in the README section [University sign-ups and transcripts](../README.md#university-sign-ups-and-transcripts).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `GET /api/auth/treasury/campuses` returns `500` "Could not load campuses", and the Treasury login shows no QR code | The database could not be read. Check the Vercel runtime logs for a line starting with `treasury campuses error:`, which records the underlying error. Common causes: `DATABASE_URL` is missing from the deployment (it was not set, or was set after the last deploy), the connection string is wrong, or the project is not on Node 24. |
| `DATABASE_URL` is not set | The app falls back to local SQLite (`data/metacampus.db`, or `SQLITE_DB_PATH`). On Vercel the disk is read-only, so opening or creating that file fails and database routes return `500`. Set `DATABASE_URL` for Production and redeploy. |
| The Treasury login says "No campus has a Treasury set up yet." | The database works, but no active campus has a Treasury. Create a campus and use **Set Treasury** on it (step 4). |
| `DATABASE_URL` was added but nothing changed | Redeploy. Environment variable changes only apply to new deployments. |

## Checklist

- [ ] Neon project and database created, connection string copied and kept secret.
- [ ] `DATABASE_URL` set on the Vercel project for Production (server-side name, not `NEXT_PUBLIC_*`).
- [ ] Node.js version 24.x.
- [ ] Deployed or redeployed after setting `DATABASE_URL`.
- [ ] `/auth/treasury-login` opened, and the tables appear in Neon.
- [ ] Campus created and its Treasury set by a super admin.
- [ ] `/auth/treasury-login` shows the QR code.
