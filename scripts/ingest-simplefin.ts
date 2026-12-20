// Pulls posted transactions from SimpleFIN Bridge (SIMPLEFIN_ACCESS_URL in
// .env) and imports them into the mapped accounts. Each SimpleFIN transaction
// id is recorded once: linked to the statement row it matches (same amount,
// date within a few days) or to the row it creates, so re-runs and overlapping
// statement CSVs never double-count.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getDb, resolveDatabasePath } from "../server/db/index.js";
import { getAccounts } from "../server/services/accounts.js";
import { localIsoDate } from "../server/services/dates.js";
import { cleanName, fidelityActionKind, TRANSFER_NAME_PATTERN } from "../server/services/parser.js";
import { createTransaction } from "../server/services/transactions/create.js";
import {
  type FeedLink,
  insertFeedLinks,
  linkedSimplefinIds,
  matchExistingRows,
} from "../server/services/transactions/feed-links.js";
import type { Account, ParsedStatementRow, TransactionKind } from "../shared/contracts/index.js";
import {
  inferTransactionKindForAccount,
  netWorthEffect,
  normalizeTransactionAmount,
  roundCurrencyAmount,
} from "../shared/finance/transactionAmounts.js";
import { isIsoDate } from "../shared/validation.js";
import { buildTransactionPayloads, resolveAccountName } from "./ingest-statement-csv.js";

const MAPPING_PATH = fileURLToPath(new URL("./simplefin-accounts.json", import.meta.url));
const JSONL_DIR = path.resolve("logs", "jsonl");
/** Bridge warns past 45 days per request and rejects past 90. */
const MAX_WINDOW_DAYS = 45;
/** Re-read this many days before the last sync to pick up late-posting rows. */
const LOOKBACK_DAYS = 7;
const DAY_SECONDS = 86_400;
// U.S. Bank feed descriptions append "MM/DD Card NNNN [#ref]", which its CSV names lack.
const CARD_SUFFIX_PATTERN = /\s+\d{2}\/\d{2}\s+Card\s+\d{4}(?:\s+#\d+)?$/i;

const ruleSchema = z
  .object({
    mask: z.string().regex(/^\d{4}$/),
    account: z.string().min(1),
    // Which SimpleFIN timestamp matches the bank's own CSV date column.
    date: z.enum(["posted", "transacted"]),
    actions: z.literal("fidelity").optional(),
  })
  .strict();
export type FeedRule = z.infer<typeof ruleSchema>;

export function loadFeedRules(file = MAPPING_PATH): FeedRule[] {
  return z.array(ruleSchema).parse(JSON.parse(readFileSync(file, "utf8")));
}

const transactionSchema = z.object({
  id: z.string().min(1),
  posted: z.number(),
  amount: z.string(),
  description: z.string(),
  payee: z.string().nullish(),
  transacted_at: z.number().nullish(),
});
const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  transactions: z.array(transactionSchema).default([]),
});
const responseSchema = z.object({
  errlist: z.array(z.object({ code: z.string(), msg: z.string() })).default([]),
  accounts: z.array(accountSchema),
});
export type FeedResponse = z.infer<typeof responseSchema>;
export type FeedTransaction = z.infer<typeof transactionSchema>;

/** [start, end) unix-second windows covering since..until, each at most MAX_WINDOW_DAYS. */
export function feedWindows(since: number, until: number): Array<[number, number]> {
  const windows: Array<[number, number]> = [];
  for (let start = since; start < until; start += MAX_WINDOW_DAYS * DAY_SECONDS) {
    windows.push([start, Math.min(start + MAX_WINDOW_DAYS * DAY_SECONDS, until)]);
  }
  return windows;
}

/** Fetches every window and merges accounts and transactions by id. */
export async function fetchFeed(accessUrl: string, since: number, until: number): Promise<FeedResponse> {
  const url = new URL(accessUrl);
  const auth = `Basic ${btoa(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`)}`;
  url.username = "";
  url.password = "";
  const base = url.href.replace(/\/$/, "");
  const accounts = new Map<string, { id: string; name: string; transactions: Map<string, FeedTransaction> }>();
  const errors = new Map<string, { code: string; msg: string }>();
  for (const [start, end] of feedWindows(since, until)) {
    const res = await fetch(`${base}/accounts?version=2&start-date=${start}&end-date=${end}`, {
      headers: { authorization: auth },
    });
    if (!res.ok) throw new Error(`SimpleFIN request failed: HTTP ${res.status}`);
    const page = responseSchema.parse(await res.json());
    for (const e of page.errlist) errors.set(`${e.code}|${e.msg}`, e);
    for (const a of page.accounts) {
      const entry = accounts.get(a.id) ?? { id: a.id, name: a.name, transactions: new Map() };
      for (const t of a.transactions) entry.transactions.set(t.id, t);
      accounts.set(a.id, entry);
    }
  }
  return {
    errlist: [...errors.values()],
    accounts: [...accounts.values()].map((a) => ({ ...a, transactions: [...a.transactions.values()] })),
  };
}

function utcIsoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/**
 * Date-only rows (U.S. Bank, Fidelity, Discover) are stamped at a fixed UTC
 * hour, so their UTC day is the bank's day; Chase's transacted_at is a real
 * swipe time, read on the user's local calendar like its CSV.
 */
export function feedDate(t: FeedTransaction, mode: FeedRule["date"]): string {
  return mode === "transacted" ? localIsoDate(new Date((t.transacted_at ?? t.posted) * 1000)) : utcIsoDate(t.posted);
}

/** Kind and LocalFin-signed amount for a feed amount (positive = money in for the holder). */
export function feedKindAndAmount(
  raw: number,
  name: string,
  description: string,
  account: Pick<Account, "type">,
  rule: Pick<FeedRule, "actions">,
): { kind: TransactionKind; amount: number } | null {
  let kind: TransactionKind | null;
  if (rule.actions === "fidelity") kind = fidelityActionKind(description);
  else if (TRANSFER_NAME_PATTERN.test(name)) kind = "transfer";
  else kind = inferTransactionKindForAccount(netWorthEffect(raw, account.type), account.type);
  if (kind === null) return null;
  // Transfers keep their direction, as in the statement parser.
  const amount =
    kind === "transfer"
      ? roundCurrencyAmount(netWorthEffect(raw, account.type))
      : normalizeTransactionAmount(Math.abs(raw), account.type, kind);
  return { kind, amount };
}

export interface FeedAccountStats {
  simplefinAccount: string;
  accountName: string;
  fetched: number;
  alreadyLinked: number;
  matched: number;
  created: number;
  zeroAmount: number;
  lookup: { exact: number; merchant: number };
  needsCategory: number;
  unrecognized: string[];
}

export interface FeedSyncResult {
  accounts: FeedAccountStats[];
  unmapped: string[];
}

/**
 * Plans and (unless dryRun) writes the feed. Mapping problems throw before any
 * write; each account's rows and links commit together.
 */
export function syncFeed(response: FeedResponse, rules: FeedRule[], dryRun: boolean): FeedSyncResult {
  const localAccounts = getAccounts();
  const unmapped: string[] = [];
  const jobs: Array<{ feed: FeedResponse["accounts"][number]; rule: FeedRule; account: Account }> = [];
  for (const feed of response.accounts) {
    const hits = rules.filter((r) => feed.name.endsWith(`(${r.mask})`));
    if (hits.length > 1) throw new Error(`SimpleFIN account "${feed.name}" matches ${hits.length} rules`);
    const rule = hits[0];
    if (!rule) {
      unmapped.push(feed.name);
      continue;
    }
    jobs.push({ feed, rule, account: resolveAccountName(rule.account, localAccounts) });
  }

  const results: FeedAccountStats[] = [];
  for (const { feed, rule, account } of jobs) {
    const linked = linkedSimplefinIds(feed.transactions.map((t) => t.id));
    const stats: FeedAccountStats = {
      simplefinAccount: feed.name,
      accountName: account.name,
      fetched: feed.transactions.length,
      alreadyLinked: linked.size,
      matched: 0,
      created: 0,
      zeroAmount: 0,
      lookup: { exact: 0, merchant: 0 },
      needsCategory: 0,
      unrecognized: [],
    };
    const rows: Array<ParsedStatementRow & { simplefinId: string }> = [];
    const ordered = [...feed.transactions].sort((a, b) => a.posted - b.posted);
    for (const t of ordered) {
      if (linked.has(t.id)) continue;
      const raw = Number(t.amount);
      const name = cleanName(t.description.replace(CARD_SUFFIX_PATTERN, "")) || cleanName(t.payee ?? "");
      const date = feedDate(t, rule.date);
      if (raw === 0) {
        stats.zeroAmount += 1;
        continue;
      }
      const resolved = Number.isFinite(raw) && name !== "" && isIsoDate(date)
        ? feedKindAndAmount(raw, name, t.description, account, rule)
        : null;
      if (!resolved) {
        stats.unrecognized.push(`${date} ${JSON.stringify(t.description)} ${t.amount}`);
        continue;
      }
      rows.push({
        simplefinId: t.id,
        date,
        name,
        amount: resolved.amount,
        kind: resolved.kind,
        needsReview: false,
        isDuplicate: false,
        originalLine: t.description,
      });
    }

    const matches = matchExistingRows(account.id, rows, "unlinked");
    const links: FeedLink[] = [];
    const fresh: typeof rows = [];
    rows.forEach((row, i) => {
      const transactionId = matches[i];
      if (transactionId == null) fresh.push(row);
      else links.push({ simplefinId: row.simplefinId, simplefinAccountId: feed.id, transactionId, link: "matched" });
    });
    const built = buildTransactionPayloads(fresh, account.id);
    if (built.payloads.length !== fresh.length) throw new Error(`[${account.name}] payload count mismatch`);
    stats.matched = links.length;
    stats.created = built.payloads.length;
    stats.lookup = built.lookup;
    stats.needsCategory = built.payloads.filter(
      (p) => p.subcategory_id == null && (p.kind === "income" || p.kind === "expense"),
    ).length;

    if (!dryRun) {
      getDb().transaction(() => {
        built.payloads.forEach((payload, i) => {
          const row = fresh[i] as (typeof fresh)[number];
          links.push({
            simplefinId: row.simplefinId,
            simplefinAccountId: feed.id,
            transactionId: createTransaction(payload).id,
            link: "created",
          });
        });
        insertFeedLinks(links);
      })();
    }
    results.push(stats);
  }
  return { accounts: results, unmapped };
}

export function formatFeedStats(stats: FeedAccountStats, dryRun: boolean): string {
  const created = dryRun ? `would create ${stats.created}` : `created ${stats.created}`;
  return (
    `[${stats.accountName}] ${created} (lookup: ${stats.lookup.exact} exact, ${stats.lookup.merchant} merchant; ` +
    `${stats.needsCategory} need category), matched existing ${stats.matched}, ` +
    `already imported ${stats.alreadyLinked}, $0 rows ${stats.zeroAmount}` +
    (stats.unrecognized.length > 0 ? `, unrecognized ${stats.unrecognized.length}` : "")
  );
}

function statePath(): string {
  return path.join(path.dirname(resolveDatabasePath()), "simplefin-state.json");
}

/** Start of the next pull: last successful pull minus LOOKBACK_DAYS, else the mapped accounts' oldest latest row. */
export function defaultSince(rules: FeedRule[]): number {
  const file = statePath();
  if (existsSync(file)) {
    const state = z.object({ syncedUntil: z.number() }).parse(JSON.parse(readFileSync(file, "utf8")));
    return state.syncedUntil - LOOKBACK_DAYS * DAY_SECONDS;
  }
  const accounts = getAccounts();
  const latest = rules.map((r) => {
    const account = resolveAccountName(r.account, accounts);
    const row = getDb()
      .prepare("SELECT MAX(date) AS d FROM transactions WHERE account_id = ? AND deleted_at IS NULL")
      .get(account.id) as { d: string | null };
    return row.d;
  });
  const dates = latest.filter((d): d is string => d != null).sort();
  const oldest = dates[0];
  const now = Math.floor(Date.now() / 1000);
  return oldest ? Date.parse(`${oldest}T00:00:00Z`) / 1000 - LOOKBACK_DAYS * DAY_SECONDS : now - 30 * DAY_SECONDS;
}

export function ingestSimplefinUsage(): string {
  return "Usage: ingest:simplefin [--since YYYY-MM-DD] [--dry-run] (rules: scripts/simplefin-accounts.json; SIMPLEFIN_ACCESS_URL in .env)";
}

export function parseIngestSimplefinArgs(argv: string[]): { since: string | null; dryRun: boolean } | null {
  let since: string | null = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--since") {
      const value = argv[i + 1];
      if (since != null || value == null || !isIsoDate(value)) return null;
      since = value;
      i += 1;
    } else if (arg === "--dry-run" && !dryRun) {
      dryRun = true;
    } else {
      return null;
    }
  }
  return { since, dryRun };
}

async function main(): Promise<void> {
  const parsed = parseIngestSimplefinArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(ingestSimplefinUsage());
    process.exitCode = 2;
    return;
  }
  try {
    if (existsSync(".env")) process.loadEnvFile(".env");
    const accessUrl = process.env.SIMPLEFIN_ACCESS_URL?.trim();
    if (!accessUrl) throw new Error("SIMPLEFIN_ACCESS_URL is not set in .env.");
    const rules = loadFeedRules();
    const since = parsed.since ? Date.parse(`${parsed.since}T00:00:00Z`) / 1000 : defaultSince(rules);
    const until = Math.floor(Date.now() / 1000);
    console.log(`SimpleFIN: fetching ${utcIsoDate(since)} to ${utcIsoDate(until)}${parsed.dryRun ? " (dry run)" : ""}`);
    const response = await fetchFeed(accessUrl, since, until);
    // gen.* entries are advisories; anything else (connection, account, auth)
    // means data may be missing, so the run fails and the sync point stays put.
    const failures = response.errlist.filter((e) => !e.code.startsWith("gen."));
    for (const e of response.errlist) console.error(`SimpleFIN [${e.code}] ${e.msg}`);

    const result = syncFeed(response, rules, parsed.dryRun);
    for (const name of result.unmapped) console.log(`Skipped SimpleFIN account (no rule): ${name}`);
    for (const stats of result.accounts) {
      console.log(formatFeedStats(stats, parsed.dryRun));
      for (const line of stats.unrecognized) console.log(`  unrecognized: ${line}`);
    }
    const created = result.accounts.reduce((sum, s) => sum + s.created, 0);
    const needsCategory = result.accounts.reduce((sum, s) => sum + s.needsCategory, 0);
    console.log(`Total: ${parsed.dryRun ? "would create" : "created"} ${created}, ${needsCategory} need category.`);
    if (parsed.dryRun) return;

    const now = new Date();
    mkdirSync(JSONL_DIR, { recursive: true });
    appendFileSync(
      path.join(JSONL_DIR, `simplefin-${localIsoDate(now)}.jsonl`),
      `${JSON.stringify({
        timestamp: now.toISOString(),
        operation: "simplefin.ingest",
        since: utcIsoDate(since),
        until: utcIsoDate(until),
        errors: response.errlist,
        unmapped: result.unmapped,
        accounts: result.accounts,
      })}\n`,
      "utf8",
    );
    if (failures.length > 0) {
      process.exitCode = 1;
      return;
    }
    writeFileSync(statePath(), `${JSON.stringify({ syncedUntil: until })}\n`, "utf8");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  void main();
}
