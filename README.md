# MATHCOUNTS Test Platform

## What it supports

- Teacher, student, and administrator accounts, with teacher-managed student rosters and student histories.
- Teachers can show students their own Elo rating and per-test rating changes. A separate setting shares the anonymous class average when at least five students are active. Both settings are off by default. Students can refresh their dashboard to see a teacher’s changes.
- A shared searchable problem bank grouped by contest year and level, with an Original practice group for the platform’s own questions. Teachers can choose any bank problem for Sprint tests. A Target assignment uses eight problems and creates four ordered two-problem stages.
- Timed Sprint tests and Target assignments. Each Target assignment creates four ordered tests of two problems each, and students must submit one stage before the next unlocks. Drafts save to the student’s account as they work. Closing the test pauses the timer at the last saved checkpoint. Teachers can approve a resume or review results from **Manage Test**. Teachers can delete a test or full Target assignment with its attempts while keeping shared Elo ratings and history.
- Assignments close at the end of the due date in the teacher’s browser time zone. Existing assignments and API requests without a time zone use UTC. The deadline caps every test timer and prevents new starts and resumes. In **Manage Test**, **Post solutions** makes assigned worked solutions and per-question feedback visible to students who submitted, after the assigned roster has submitted or the deadline and 30-second submission grace period have passed. Manage Test shows how many assigned problems have a worked solution and whether the posting is pending or visible to students.
- Teachers assign each test to all current students or a selected group. The review screen lists the exact questions in order, including the pairs for a Target assignment. The confirmation reports the counts saved by the server. Each assignment keeps its original roster.
- Competition-format practice uses 30 questions in 40 minutes for Sprint and four six-minute pairs for Target. Each catalog question can specify how answers must be written. Practice points combine results across assignments. Teachers can download scores for their own assignments as CSV. Students can download a summary of their practice history from their dashboard.

Administrators provision, recover, deactivate, and reactivate teacher accounts. Teachers can manage their students, issue temporary passwords for their own students, and choose problems from the shared bank. Administrators manage catalog content, image descriptions, and source permissions. Student submissions from all classes contribute to each problem's shared Elo.

Each assignment saves the questions, answers, and image references it was created with. Catalog edits apply to future assignments. Problems used by an existing test cannot be deleted from the bank. When upgrading, existing assignments use the catalog content available at the time of migration.

The catalog editor supports required answer formats, including whole numbers, reduced fractions, decimal precision, and scientific notation. New assignments preserve that choice. For a new or updated source-derived problem, an administrator records the source and license or written permission reference and confirms the review before saving. New images must be uploaded into the platform and include a description that supplies the details a student needs to solve the problem. Add descriptions to older image problems before using them in a new assignment.

Before assigning new students a practice test already in use, create another assignment. On upgrade, existing tests keep students who were on the roster when the test was created and students who already opened or submitted it. Deactivating a student ends access. If that student had an unfinished test, early answer release waits until the deadline.

## Run locally

Requirements: Node.js 20 or newer, npm, and Docker Desktop (or Docker Engine with Compose).

1. Configure a local-only PostgreSQL password for Docker Compose:

   ```sh
   cp .env.example .env
   openssl rand -hex 24
   ```

   Paste the generated value after `POSTGRES_PASSWORD=` in the root `.env` file.

2. Start the local PostgreSQL database:

   ```sh
   npm run db:up
   ```

3. In `backend/`, copy `.env.example` to `.env`, replace the database password with the value from the root `.env`, and replace `JWT_SECRET` with a private random value:

   ```sh
   cp backend/.env.example backend/.env
   openssl rand -base64 48
   ```

   Paste the generated JWT value into `backend/.env`. The API database URL should use the same local password as Docker Compose.

4. Install dependencies once in each app folder, then start the API and frontend in separate terminals:

   ```sh
   cd backend && npm install && npm run dev
   ```

   ```sh
   cd frontend && npm install && npm run dev
   ```

   Vite forwards `/api` and `/uploads` requests to `http://localhost:3001`. Requests use the frontend's own origin unless `VITE_API_URL` is set. On the first development seed, the API prints random local-only passwords for the sample admin, teacher, and students. Store them privately; each student account shares one generated password.

Stop PostgreSQL with `npm run db:down`. This keeps its named volume and data. To permanently erase the local database, run `docker compose down -v` from this folder.

### Reviewed 2024–2025 competition catalog

In the local problem bank, filter by year, level and round to find the imported MATHCOUNTS problems. The archive import loads the 288 Sprint, Target, and Team problems. Saved tests that used a since-archived problem retain that question and their results. A problem can show the original typeset statement and a separate text version with its diagram description. The practice input shows the answer-blank unit and any supported format requirement.

The private import bundle is under `backend/.licensed-catalog/mathcounts-2024-2025/` in this workspace. To restore it to an initialized local development database, run the following from `backend/` using the username of an active local administrator.

```sh
node import-reviewed-catalog.js .licensed-catalog/mathcounts-2024-2025/manifest.json admin
```

The import is atomic, checks image digests and storage quotas, and skips identical entries on a retry. It stops on conflicts so existing catalog edits are preserved. See the rights record for source coverage. [Problem content rights record](backend/PROBLEM_CONTENT_RIGHTS.md)

### Reviewed worked solutions

The 2024–2025 catalog has reviewed solutions for its 288 active archival problems. Chapter and State problems use official MATHCOUNTS excerpts. The National problems and eight starter problems show AI-written explanations. Students see the origin alongside each released solution. [Problem content rights record](backend/PROBLEM_CONTENT_RIGHTS.md)

To validate and load an approved solution manifest into an initialized local development database, run the command below from `backend/` with the username of the reviewing administrator.

```sh
node import-reviewed-solutions.js .licensed-catalog/mathcounts-2024-2025/reviewed-solutions.json admin
```

Keep the manifest and its images private. Bring the problem catalog up to date before loading its solutions. A manifest records `rightsReference` and a `solutions` array. Each entry identifies the exact catalog `source`, `question`, and `answer`, plus `imageAlt` and `imageSha256` for an image problem. An AI-written entry has `origin: "ai_written"` and worked `solution` text. An official entry has `origin: "official"`, its `sourceUrl` and `sourcePages`, and solution text or individual PNG excerpts under `official-assets/`. Each excerpt records its file, SHA-256 and alternative text. The importer checks the catalog match and file hashes, records the reviewing administrator, and commits after all rows validate. An official entry can replace an AI-written explanation matched to the same problem version.

## Configuration

The API reads its environment from `backend/.env`. See [backend/.env.example](backend/.env.example). The frontend reads `frontend/.env`; see [frontend/.env.example](frontend/.env.example). For a separately hosted API, set `VITE_API_URL` to its origin. For a same-origin deployment, leave it empty and configure the web server or platform to route `/api` and `/uploads` to the backend.

`JWT_SECRET` is required in every environment and must be at least 32 characters, randomly generated, and not a placeholder. Do not commit `.env` files or share the value.

The API allows `http://localhost:5173` and `http://127.0.0.1:5173` in development. Production allows no cross-origin browser requests unless `CORS_ORIGINS` is set to a comma-separated list of exact trusted origins. Same-origin hosting needs no CORS entry. The API sends `X-Content-Type-Options: nosniff`; uploaded images are checked against their declared MIME type and file signature.

To add a teacher, sign in as an administrator and go to **Admin Portal → Manage teachers → Create teacher account**. Enter the teacher's username and share the generated temporary password privately. Only administrators can create teacher accounts in the app, in both local development and production. Temporary passwords expire after 24 hours and must be changed after sign-in.

Successful sign-ins do not consume the failure limit. The login service limits failed attempts both per account on a given network and across the network. Passwords must contain at least 12 characters and at most 72 UTF-8 bytes. Set `PRIVACY_POLICY_URL` and `SUPPORT_URL` to the approved HTTPS pages for the people using the instance.

Catalog image uploads are limited to 5 MB each. Administrators may store up to 50 MB each. The 200 MB platform cap includes stored catalog uploads and reviewed solution excerpts, with a separate 2 MB limit per excerpt. Quotas are checked under database advisory locks. Images used by an assignment are retained and counted toward storage quotas even after a catalog edit. Stale unreferenced uploads are garbage-collected in a separate committed transaction before quota checks, so a rejected upload does not roll back cleanup. Unreferenced image rows are removed when problems are deleted. Other unreferenced rows remain counted for up to 24 hours to allow an uploaded image to be attached to a problem. For a generic reverse proxy, set `TRUST_PROXY` to the exact number of trusted proxy hops so IP throttles use the client address. Leave it unset for direct connections. The Render Blueprint uses Cloudflare's `CF-Connecting-IP` header. Missing or invalid values share one conservative rate-limit key and never fall back to the socket address.

## Production first administrator

Set `NODE_ENV=production`, `DATABASE_URL`, and a private random `JWT_SECRET` of at least 32 characters in the production API environment. The shared starter bank includes five licensed problems from the 2022 MATHCOUNTS National Sprint Round and three original practice problems, enough for a full Target assignment. Startup adds missing entries and uses the same source labels on each run. The content rights and attribution are recorded in [PROBLEM_CONTENT_RIGHTS.md](backend/PROBLEM_CONTENT_RIGHTS.md). For a brand-new production database, set both `BOOTSTRAP_ADMIN_USERNAME` and `BOOTSTRAP_ADMIN_PASSWORD` in the API's private environment settings to create one administrator. Use a unique username and a strong password of at least 12 characters. Remove these bootstrap variables after the first administrator is created. If users already exist, startup does not add another administrator. Local development accounts and sample content require explicit `NODE_ENV=development`.

For relaunch, use a new empty production database and leave the old database untouched; the old accounts and data are not needed for that fresh start.

## Organizational hosting and free preview hosting

[Organizational deployment and operations](docs/operations.md) covers staging, backups, and support. Use [render-organization.yaml](render-organization.yaml) for organization-managed staging and production. It uses always-on compute and approved teacher provisioning. New organizational databases skip the original starter questions pending Foundation content review.

The [free Render Blueprint](render.yaml) serves the API and frontend together for a demonstration. Create a new empty PostgreSQL database with a provider that does not expire it, then create a Blueprint in Render from this repository and supply `DATABASE_URL`, `BOOTSTRAP_ADMIN_USERNAME`, and `BOOTSTRAP_ADMIN_PASSWORD` when prompted. Render generates `JWT_SECRET`. If using Supabase, copy its **Shared Pooler, Session mode** connection string from the Connect dialog. After the first successful deploy and admin creation, remove the two bootstrap variables from the Render service settings. [Supabase connection guidance](https://supabase.com/docs/guides/database/connecting-to-postgres)

The free Render API sleeps after 15 minutes without traffic, and its local filesystem is ephemeral; this app stores uploaded images in Postgres. The frontend and API share the service, while the database stays outside Render so it will not be subject to Render's 30-day free-Postgres expiration. The Render free service can take about a minute to wake after idle. Supabase Free is one $0 database option (500 MB); it pauses projects after a week of low activity but retains their data. See [Render free-service limits](https://render.com/docs/free) and [Supabase's free-project pause policy](https://supabase.com/kb/faqs/platform/free-project-pausing).

For Supabase, set `DATABASE_SSL_CA_BASE64` before the first deploy: download `prod-ca-2021.crt` from the authenticated project's Database Settings, encode it locally with `base64 -i prod-ca-2021.crt | tr -d '\n'`, then add the result in Render's environment settings. The Render Blueprint declares this variable as `sync: false`. The certificate is a public trust anchor; preserve its integrity and update the value if Supabase rotates its database root certificate. Production PostgreSQL TLS keeps `rejectUnauthorized: true`; the supplied PEM is used for certificate-chain and hostname verification. The application strips SSL-related query parameters from the production `DATABASE_URL` so they cannot weaken or override that explicit TLS configuration. It does not log the CA or its encoded value.

The Express backend connects directly to PostgreSQL using the role that owns the application tables. Startup applies [the database access migration](backend/database-access.sql) to new and existing tables. The migration enables row-level security and removes direct table and sequence grants for Supabase's `anon` and `authenticated` roles and for PostgreSQL's `PUBLIC` role. Application users access their data through the Express API. To apply the same migration to an existing Supabase project before the next app deploy, run that file in the project's SQL Editor and rerun Security Advisor. The advisor may list “RLS Enabled No Policy” under Info because direct access is intentionally closed. [Supabase row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security)

## OPLET partnership prototype preview

The separate [Render preview Blueprint](render-oplet-demo.yaml) is for a fictional partnership demo. It runs in production mode with its own `DEMO_DATABASE_URL`, JWT secret, and teacher/student credentials; it never falls back to `DATABASE_URL`. Create a **new empty Supabase project** for the preview. Do not reuse the production database URL or copy production rows into it. The preview startup refuses a database that contains existing application data.

1. Create a separate Supabase Free project for the demo. Copy its PostgreSQL connection string in **Shared Pooler, Session mode** and retrieve the project CA certificate as described above.
2. In Render, create a Blueprint from this repository on the `codex/oplet-partnership-prototype` branch and select `render-oplet-demo.yaml`. Enter the new database connection string as `DEMO_DATABASE_URL` and the new project's CA as `DATABASE_SSL_CA_BASE64`. The Blueprint sets `PUBLIC_SITE_URL` to the preview's own Render hostname so its sitemap and canonical links cannot point to production. Never provide the production `DATABASE_URL` to this service.
3. Render generates the demo JWT secret. The public fictional logins are `demo-teacher` / `teacher-preview-26` and `demo-student` / `student-preview-26`; the login page has buttons to fill them. These passwords are intentionally public for this isolated demo and must never be reused elsewhere. Five fictional student accounts share the student password for the interactive demo and synthetic aggregate sample.

The preview shows a persistent shared-state banner. The sample student can take each assignment once and can resume saved work from the dashboard while the assignment and timer are still open. Later reviewers can use the teacher login to create fresh Sprint or Target tests. Previous submissions and ELO changes remain in the isolated demo database. The demo reports only aggregate trends and does not expose student rosters or individual profiles. Signup, catalog edits, uploads, PDF imports, Gemini processing, and administrator routes are disabled. The catalog questions and aggregate results are fictional, and the interface describes OPLET as a proposed concept rather than a live integration or partnership.

This service is intended for a limited demonstration, not production use. A Render Free web service can sleep after 15 minutes idle, and Supabase Free projects may pause after a week of low activity. See [Render Free service limits](https://render.com/docs/free) and [Supabase Free project limits](https://supabase.com/docs/guides/platform/billing-on-supabase) before sharing a demo date.
