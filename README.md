# AI Companies Intelligence — API

Backend API for the AI Companies Intelligence platform. The service crawls company websites, extracts structured business data and provides a REST API for authentication, uploads, enrichment and exports.

> The frontend is available in a separate repository:
> https://github.com/EmilyStoyanova/-ai-first-companies-intelligence-fe

---

## Live Demo

**Frontend**

https://ai-first-companies-intelligence-fe.onrender.com

**Backend API**

https://ai-first-companies-intelligence-api.onrender.com

**Swagger UI**

https://ai-first-companies-intelligence-api.onrender.com/docs

---

## Technology Stack

| Layer | Technology |
|--------|------------|
| Runtime | Node.js + TypeScript |
| API | Express.js |
| ORM | Prisma |
| Database | PostgreSQL (Neon) |
| Queue | pg-boss |
| Crawling | Crawlee (CheerioCrawler + Playwright fallback) |
| AI | Local text-worker (Ollama), Groq fallback |
| Search | Playwright Google (`google.bg`); Serper/Brave only if Chromium cannot launch |
| Authentication | JWT |
| Documentation | Swagger UI |
| Email | Nodemailer |

---

# Local Development

## 1. Install dependencies

```bash
npm install
```

---

## 2. Configure the environment

Copy the example file:

```bash
cp .env.example .env
```

Configure your environment variables.

Minimum required:

```env
DATABASE_URL=
JWT_SECRET=
```

Optional (see `.env.example` for hybrid Vercel + Mac notes):

```env
QUEUE_DATABASE_URL=
GROQ_API_KEY=
TEXT_WORKER_URL=http://127.0.0.1:3002
TEXT_WORKER_API_KEY=
# Search is Playwright Google on the worker; Brave/Serper keys are launch fallbacks only
# BRAVE_SEARCH_API_KEY=
# SERPER_API_KEY=
FRONTEND_URL=http://localhost:3000
APP_URL=http://localhost:3001
STORAGE_BASE_PATH=./storage
WORKER_CONCURRENCY=5
```

Generate a secure JWT secret:

```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

---

## 3. Configure the database

Generate Prisma Client:

```bash
npm run db:generate
```

Run migrations:

```bash
npm run db:migrate
```

---

## 4. Start the application

```bash
npm run dev
```

This starts:

- Express API
- Background Worker (crawl queues + 24/7 search-queue scheduler)

Persona searches are no longer started immediately. Submitting the form adds an item to the priority list. The worker scheduler runs continuously, picks the queued item with the highest `priority` number, and starts that search. Equal priorities run oldest-first. Only one queued search runs at a time.

The API is available at

```
http://localhost:3001
```

Swagger UI

```
http://localhost:3001/docs
```

The frontend runs separately on

```
http://localhost:3000
```

---

# Production

Frontend

https://ai-first-companies-intelligence-fe.onrender.com

Backend

https://ai-first-companies-intelligence-api.onrender.com

Swagger

https://ai-first-companies-intelligence-api.onrender.com/docs

---

# Hybrid deploy (Vercel API + Mac worker)

The HTTP API can run on **Vercel Hobby** while crawl, persona discovery, and personalization run on an always-on machine (e.g. your Mac). Same GitHub repo — no separate worker project.

```
Browser / Frontend  →  Vercel (Express)  →  Neon (Prisma + pg-boss jobs)
                                              ↑
                         Mac: npm run start:worker (Playwright, local LLM / Groq, Google search)
```

## Vercel (API only)

1. Import this repository into a Vercel project.
2. Set environment variables:

| Variable | Notes |
|----------|--------|
| `DATABASE_URL` | Neon **pooler** URL |
| `QUEUE_DATABASE_URL` | Neon **direct** URL (no `-pooler`) for pg-boss |
| `JWT_SECRET` | Same secret as local / frontend expectations |
| `FRONTEND_URL` | Exact frontend origin (CORS) |
| `APP_URL` | Public API origin (email confirmation links) |
| `STORAGE_BASE_PATH` | `/tmp/storage` |
| `BREVO_API_KEY` / `EMAIL_FROM` | Verification emails |
| `ENABLE_EMBEDDED_WORKER` | **Do not set** |

`vercel.json` already skips Playwright browser download and builds with Prisma + Swagger + `tsc`. The entry is `api/index.ts`, which exports Express without importing the worker.

3. After deploy, check `GET /health` and `/docs`. `/health` never touches the database (so uptime monitors don't wake Neon); pending queue sizes are at `GET /api/admin/queues` (admin only).

## Mac (worker)

Clone **this same repository** on the Mac:

```bash
git clone <this-repo-url>
cd ai-first-companies-intelligence-api
npm ci
npx prisma generate
npx playwright install chromium
cp .env.example .env   # then edit
npm run build
npm run start:worker
```

Worker `.env` essentials:

| Variable | Notes |
|----------|--------|
| `DATABASE_URL` | Same Neon DB (direct or pooler for Prisma) |
| `QUEUE_DATABASE_URL` | Neon **direct** (recommended; same as Vercel) |
| `TEXT_WORKER_URL` / `TEXT_WORKER_API_KEY` | Local LLM via text-worker (`qwen3.6:35b-a3b`) |
| `GROQ_API_KEY` | Fallback when text-worker is down; also used if text-worker is unset |
| `BRAVE_SEARCH_API_KEY` / `SERPER_API_KEY` | Optional fallback if Playwright Chromium cannot launch |
| `WORKER_CONCURRENCY` | e.g. `5` |
| `ENABLE_EMBEDDED_WORKER` | **Do not set** |

No inbound ports or public URL are required. The worker polls Neon for pg-boss jobs enqueued by the Vercel API.

### Polling and Neon scale-to-zero

Neon suspends the compute after ~5 minutes without queries, and every query wakes it. The worker therefore polls adaptively (`src/worker/queuePoller.ts`) instead of pg-boss' fixed 2-second loop:

- while jobs are running it polls every `QUEUE_ACTIVE_POLL_SECONDS` (default 5) and drains queues back-to-back;
- after `QUEUE_IDLE_AFTER_SECONDS` (default 120) with no jobs it runs pg-boss maintenance once, closes its Prisma connections and polls only every `QUEUE_IDLE_POLL_SECONDS` (default 900 = 15 min).

**Trade-off:** when the worker is idle, a new batch can wait up to `QUEUE_IDLE_POLL_SECONDS` before it starts. Lower it for faster pickup, but keep it above 300 (Neon's suspend timeout) or the database never sleeps.

pg-boss' own `supervise` / `schedule` loops are off; the worker runs maintenance itself (startup, every `QUEUE_MAINTENANCE_INTERVAL_SECONDS` while busy, and on going idle). Set `QUEUE_SUPERVISE=true` to restore the built-in loop on a database where idle cost doesn't matter.

### Keep the worker running

- **pm2:** `pm2 start dist/worker/index.js --name ci-worker` then `pm2 save` / `pm2 startup`
- **launchd:** a LaunchAgent that runs `node dist/worker/index.js` with `WorkingDirectory` set to the repo and `KeepAlive` true
- Prevent sleep: System Settings → Energy → prevent automatic sleeping, or `caffeinate -dims &`

If the Mac is offline, jobs remain in Neon and batches stay `PROCESSING` until the worker starts again.

## Frontend

Point the frontend at the Vercel API:

```env
NEXT_PUBLIC_API_URL=https://<your-api>.vercel.app
```

Do not rely on the local `next.config.ts` rewrite to `localhost:3001` for production.

---

# Main Features

- JWT authentication
- Email confirmation
- Multi-tenant architecture
- Company website crawling
- Persona-based company discovery
- Directory search (Golden Pages, ngobg.info, optional CompanyBook) before Google
- CSV/XLSX upload
- CSV/XLSX export
- Background processing with pg-boss
- AI-assisted company filtering
- Swagger API documentation

---

# API Endpoints

All endpoints except `/api/auth/*` require

```
Authorization: Bearer <token>
```

| Method | Endpoint | Description |
|---------|----------|-------------|
| POST | `/api/auth/register` | Register user |
| POST | `/api/auth/login` | Login |
| GET | `/api/auth/confirm-email` | Confirm email |
| POST | `/api/batches/upload` | Upload CSV/XLSX |
| GET | `/api/batches` | List batches |
| GET | `/api/batches/:id` | Batch details |
| GET | `/api/batches/:id/companies` | Companies |
| GET | `/api/batches/:id/download` | Export |
| DELETE | `/api/batches/:id` | Delete batch |
| GET | `/api/companies/:domain` | Company profile |
| POST | `/api/persona-searches` | Add a persona search to the priority list (does not start crawling) |
| GET | `/api/search-queue` | List search-queue items |
| PATCH | `/api/search-queue/:id` | Update a queued search |
| POST | `/api/search-queue/:id/move` | Move a queued search up or down |
| POST | `/api/search-queue/reorder` | Reorder queued searches |
| DELETE | `/api/search-queue/:id` | Delete a queue item that is not running |

---

# Upload Format

Example CSV

```csv
domain
google.com
github.com
stripe.com
```

Domains are normalized automatically.

---

# Scripts

```bash
npm run dev                 # API + Worker
npm run dev:worker          # Worker only

npm run build               # Swagger + production build
npm run build:swagger       # Regenerate OpenAPI JSON

npm run start               # Start API
npm run start:worker        # Start worker (Mac / Docker companion)

npm run db:generate         # Prisma Client
npm run db:migrate          # Prisma migrations
npm run db:push             # Push schema
npm run db:studio           # Prisma Studio

npm test
```

---

# Directory search

Persona search can query directories before Google. Leave these off until you choose to enable them:

```env
DIRECTORY_SEARCH_ENABLED=false
COMPANYBOOK_ENABLED=false
COMPANYBOOK_API_KEY=
COMPANYBOOK_MAX_REQUESTS_PER_SEARCH=40
COMPANYBOOK_MAX_CONTACT_ONLY=20
DIRECTORY_MAX_REQUESTS_PER_SEARCH=60
```

When `DIRECTORY_SEARCH_ENABLED=true`, discovery runs CompanyBook (only if `COMPANYBOOK_ENABLED=true` and a key is set), then ngobg.info for NGO personas, then Golden Pages. Google runs only if those sources found fewer crawlable companies than `maxResults`. Companies without a working website can still be kept as contact-only leads.

The `DirectoryCache` table is created by the handwritten Prisma migration. Do not run `db:migrate` or `db:push` until you confirm which database `DATABASE_URL` points to. After the owner applies the migration, run `npm run db:generate`.

Manual check:

```bash
DIRECTORY_SEARCH_ENABLED=true npx ts-node scripts/test-discovery.ts "адвокати" "област Варна"
```

CompanyBook terms and GDPR for sole traders still need owner review before regular CompanyBook use.

---

# Multi-Tenancy

Each user belongs to a tenant.

All uploaded batches, discovered companies, exports and settings are isolated per tenant.