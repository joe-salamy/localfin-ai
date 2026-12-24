# Agent Instructions

The live repo and `data/budget.db` are on inspiron-3535. The OMEN checkout is dev-only (`.env` → `data/testing/dev-scratch.db`); never ingest, categorize or apply there.

User files go through `~/Downloads`: bank CSVs in, reports and review sheets out. Pass explicit output paths; never leave files in the repo root.

**Reminders:** read `data/notes.md` (gitignored, this host only) at the start of each task; act on what applies and delete items once done.

## Transaction questions

For questions about the user's transactions ("did I get reimbursed for X?"), query `data/budget.db` directly (read-only `better-sqlite3`; the description column is `transactions.name`). Don't use `recall`, `reflect` or other Hindsight memory.

## New transactions

- Bank feed: `npm run ingest:simplefin -- --dry-run`, then without `--dry-run`. The Bridge allows only a few runs per day; a daily timer lives in `ops/systemd/`.
- CSVs in `~/Downloads`: `npm run ingest:downloads -- --dry-run`, then without `--dry-run`. Unmatched files: `npm run ingest:csv -- --file ~/Downloads/<file>.csv --account "<name>"`.
- Re-runs and feed/CSV overlap are deduplicated. Then categorize per `skill://localfin-categorization`.

## Bitcoin

The `Bitcoin` asset account holds `btc` from `data/bitcoin-holdings.json`; `npm run bitcoin:value` marks it to the Coinbase spot price (monthly timer in `ops/systemd/`). For each purchase: add a `+amount` transfer on `Bitcoin` dated like the checking leg, add the BTC bought to `btc`, then run `npm run bitcoin:value`. Moving coins to a self-custody wallet needs no entry.

## Dashboard

Run `npm run report:dashboard -- --start YYYY-MM-DD --end YYYY-MM-DD --out ~/Downloads/dashboard-<start>-<end>.html`; don't modify the implementation unless asked. No range given: Jan 1 through today (YTD). Reply with the path and range.
