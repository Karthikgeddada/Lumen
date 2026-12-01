# Environment Variables

Copy the `.env.example` in each package to `.env` (backend) / `.env.local` (frontend) and fill in the values. Everything below is required for a production deployment unless marked optional.

## Backend (`backend/.env`)

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string (Render Postgres, Supabase, Neon, RDS…). Must include `?sslmode=require` for managed providers. |
| `AUTH_SECRET` | yes | Signs access and refresh JWTs. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. Rotating it signs out every user. |
| `FRONTEND_URL` | yes | Exact deployed frontend origin (no trailing slash), used in invitation/reset links and CORS. |
| `ALLOWED_ORIGINS` | yes | Comma-separated browser origins allowed by CORS. Include production + any preview URLs. |
| `PORT` | dev | Render injects this automatically; fallback `4000` locally. |
| `NODE_ENV` | auto | `production` on Render; set `development` locally. |
| `SMTP_HOST` / `SMTP_PORT` | yes (prod) | Any SMTP provider — Resend, Postmark, SES, Gmail app password. Used for verification codes, password reset, invitations. |
| `SMTP_USER` / `SMTP_PASSWORD` | yes (prod) | SMTP credentials. |
| `MAIL_FROM` | yes (prod) | From-address, e.g. `"Lumen <no-reply@yourdomain.com>"`. |
| `MAIL_DEV_MODE` | dev only | Logs emails to console instead of sending. **Never enable in production.** |
| `AI_PROVIDER_API_KEY` | recommended | Key for any OpenAI-compatible provider. When empty, retrieval falls back to keyword search and AI features degrade gracefully. |
| `AI_BASE_URL` | recommended | Defaults to `https://api.openai.com/v1`; change for Azure gateways, OpenRouter, Together… |
| `AI_CHAT_MODEL` | recommended | e.g. `gpt-4o-mini`. Used for summaries, assistant answers, extraction, questionnaires. |
| `AI_EMBEDDING_BASE_URL` | optional | Defaults to the same `AI_BASE_URL`. Set to `local` to run the embedding model **in-process** via transformers.js — no API or key needed (e.g. with OpenRouter, which has no embeddings endpoint). |
| `AI_EMBEDDING_MODEL` | recommended | API model (e.g. `text-embedding-3-small`), or with `AI_EMBEDDING_BASE_URL=local`, an open-source model id like `Xenova/all-MiniLM-L6-v2` (384-dim, ONNX). Used to embed chunks for semantic retrieval. |
| `AI_TIMEOUT_MS` | optional | Abort timeout for every AI provider HTTP call, in milliseconds (default 60000). A hung provider request can never pin a worker. |
| `STORAGE_DRIVER` | optional | `s3` forces the S3-compatible client; `db` stores files inside Postgres. Default: `s3` when the `STORAGE_*` credentials are set, otherwise `db` (zero-config fallback). Production should use `s3` — see [`docs/INFRASTRUCTURE.md`](./docs/INFRASTRUCTURE.md). |
| `STORAGE_ENDPOINT` | yes (prod) | S3-compatible endpoint — **Supabase Storage** (recommended: `https://<project-ref>.supabase.co/storage/v1/s3`), Cloudflare R2, Backblaze B2, MinIO… Render disks are ephemeral, so uploads must live in object storage. |
| `STORAGE_REGION` / `STORAGE_BUCKET` | yes (prod) | Bucket region and name for document storage. |
| `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` | yes (prod) | Bucket credentials with put/get/delete on the bucket. On Supabase: Storage → Settings → S3 access keys. |
| `MAX_UPLOAD_MB` | optional | Max upload size (default 500). |
| `LUMEN_PYTHON_BIN` | optional | Interpreter for the in-process Python parsers (`backend/python-pipelines/` — pdfplumber reconstructs PDF financial tables, python-docx true body order, openpyxl values+formulas). Default `python3`; on Render set by render.yaml to the build-time venv (`/opt/py/bin/python`). Unset/unavailable = the worker logs the reason and falls back to its JS parsers. |
| `LUMEN_PYTHON_PARSERS` | optional | `false` / `0` / `off` disables the in-process Python parsers (JS parsers only). Default: enabled. |
| `LUMEN_PYTHON_SCRIPT` | optional | Override for the parse script path (default `python-pipelines/parse_once.py`, relative to `backend/`). |
| `PARSE_TIMEOUT_MS` | optional | Timeout for Python parse runs (in-process spawn and remote), in milliseconds (default 120000). On timeout the worker falls back to the JS parsers and logs the reason. |
| `PARSE_SERVICE_URL` / `PIPELINES_TOKEN` | optional | Escape hatch: point the worker at a **remote** Python sidecar instead of the in-process runner (takes precedence when set) — e.g. if the Python workload is ever split onto its own service. |

## Frontend (`frontend/.env.local`)

| Variable | Required | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_API_URL` | yes | Base URL of the backend, no trailing slash. Vercel: your Render URL. Local dev: `http://localhost:4000`. |

## Notes

* Access tokens live in memory only; refresh tokens in httpOnly cookies — no secrets are stored in the browser.
* The seed script (`npx prisma db seed`) inserts built-in extraction/questionnaire templates plus the reference demo dataset (all rows flagged `isDemo`). It is idempotent per database — run once per environment.
* If you run the worker separately from the API (not required on Render — `render.yaml` runs both as one service), the same env applies.
