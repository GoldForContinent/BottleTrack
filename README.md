# MyKaunta

A bar inventory and sales ledger for Kenyan bars: counter sales (bottles, kegs, portions), stock and waste tracking, customer debt, staff shifts, and M-Pesa subscription billing — with an offline outbox so the counter keeps working when the connection drops.

Built with [TanStack Start](https://tanstack.com/start) (React 19 + Vite), [Supabase](https://supabase.com) (Postgres + Auth), and Zod. Originally scaffolded with [Lovable](https://lovable.dev).

## Quick start

```sh
npm ci
npm run dev
```

Node.js 22+ is required. `npm` is the reference toolchain (`package-lock.json`); all verification steps in `AGENTS.md` assume npm.

## Environment variables

Copy `.env.example` to `.env` and fill in the values. `.env` is gitignored — never commit secrets.

| Variable                                                            | Used by          | Purpose                                                                                         |
| ------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`                                                      | server           | Supabase project URL (auth + data access)                                                       |
| `SUPABASE_PUBLISHABLE_KEY`                                          | server           | Publishable/anon key for the user-scoped client                                                 |
| `SUPABASE_SERVICE_ROLE_KEY`                                         | server           | Service-role key for privileged server operations                                               |
| `VITE_SUPABASE_URL`                                                 | browser build    | Client-side fallback for `SUPABASE_URL`                                                         |
| `VITE_SUPABASE_PUBLISHABLE_KEY`                                     | browser build    | Client-side fallback for the publishable key                                                    |
| `MPESA_ENV`                                                         | server           | Daraja environment (`sandbox` or `production`)                                                  |
| `MPESA_CONSUMER_KEY` / `MPESA_CONSUMER_SECRET` / `MPESA_PASSPHRASE` | server           | Daraja API credentials                                                                          |
| `MPESA_TILL`                                                        | server           | Till/paybill number shown to paying owners                                                      |
| `DARAJA_CALLBACK_URL`                                               | server           | Public M-Pesa STK callback URL                                                                  |
| `LOVABLE_CRON_SECRET` (and `_PREVIOUS`)                             | server           | Bearer secret for protected/scheduled endpoints; the previous value stays valid during rotation |
| `DATABASE_URL`                                                      | drizzle-kit only | Direct Postgres URL used when generating drizzle migrations (not read by the app at runtime)    |

## Scripts

| Command                             | What it does                                                |
| ----------------------------------- | ----------------------------------------------------------- |
| `npm run dev`                       | Start the Vite dev server                                   |
| `npm run build` / `npm run preview` | Production build / preview it locally                       |
| `npm run typecheck`                 | `tsc --noEmit`                                              |
| `npm run lint`                      | ESLint (a handful of shadcn template warnings are expected) |
| `npm test` / `npm run test:watch`   | Vitest: rules, offline outbox, routing                      |

## Database migrations

Two migration systems coexist — read this before touching the schema:

1. `drizzle/migrations/` — historical drizzle-kit snapshots (`0000`–`0009`). Generated artifacts: never edit them by hand. `drizzle/schema.ts` is currently an empty placeholder, so there is nothing to regenerate from yet.
2. `sql-migrations/` — hand-maintained, production-safe SQL run manually in the Supabase SQL editor, in numeric order (`001` → `003`). These repair and upgrade live database functions (returns, shifts, report windows).

Runtime rules:

- **The live database is the source of truth** for function signatures. `src/integrations/supabase/types.ts` is kept in sync with it by hand — after any DB change, update `types.ts` to match, then run `npm run typecheck`.
- Known drift: `adjust_customer_debt` exists as a 3-argument function in `drizzle/migrations/0002` and as the 4-argument live version in `sql-migrations/001`. The 4-argument version is what the app calls.

## Verification

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

CI runs the same checklist on pushes to `main` and on pull requests (`.github/workflows/ci.yml`).

## Deploy notes

- Secrets live only in environment variables; `.env` is gitignored and must stay that way.
- Legacy static entry points (`public/kaunta.html`, `public/owner.html`, `public/admin.html`) are redirect stubs for old bookmarks — keep them.
- The landing-page signup stores the chosen plan/pay mode in account metadata; the owner desk preselects it until a subscription row exists.
