import type { TransactionKind } from "../../../shared/contracts/index.js";
import { merchantKey, merchantKeysMatch } from "../../../shared/finance/merchantNames.js";
import { getDb } from "../../db/index.js";
import { getSubcategories } from "../categories.js";
import { getRecentTransactionByNameAndAccount } from "./read.js";

export interface CategoryLookupHit {
  subcategoryId: string;
  source: "exact" | "merchant";
}

export type CategoryLookup = (
  name: string,
  accountId: string,
  kind: TransactionKind,
) => CategoryLookupHit | null;

const MERCHANT_WINDOW = 20;
const MERCHANT_MIN_SAMPLES = 3;
// Stricter than the exact-name tier (0.6): the key match is fuzzy.
const MERCHANT_CONFIDENCE = 0.8;

type HistoryRow = {
  account_id: string;
  name: string;
  kind: TransactionKind;
  subcategory_id: string | null;
  key: string;
};

/** Majority `(kind, subcategory)` of the 20 most recent rows, or null below 80%. */
function majorityRow(rows: HistoryRow[]): HistoryRow | null {
  const window = rows.slice(0, MERCHANT_WINDOW);
  const counts = new Map<string, { count: number; row: HistoryRow }>();
  for (const row of window) {
    const groupKey = `${row.kind}::${row.subcategory_id ?? ""}`;
    const entry = counts.get(groupKey);
    if (entry) entry.count += 1;
    else counts.set(groupKey, { count: 1, row });
  }
  // Insertion order is recency order, so ties keep the most recent group.
  let winner: { count: number; row: HistoryRow } | null = null;
  for (const entry of counts.values()) {
    if (winner === null || entry.count > winner.count) winner = entry;
  }
  return winner !== null && winner.count / window.length >= MERCHANT_CONFIDENCE ? winner.row : null;
}

/**
 * Deterministic subcategory reuse for new income/expense rows, in two tiers:
 * 1. exact name on the same account (`getRecentTransactionByNameAndAccount`);
 * 2. merchant key (`merchantKey`): the 20 most recent matching
 *    categorized/transfer rows on the same account when it has at least 3
 *    (so one merchant can map per account, e.g. dividends in a brokerage vs.
 *    a Roth IRA), otherwise across every account, again at least 3; the
 *    majority `(kind, subcategory)` must hold >= 80%.
 * A hit must have the row's kind and a live subcategory. History is
 * snapshotted when the lookup is created.
 */
export function createCategoryLookup(): CategoryLookup {
  const activeSubcategoryIds = new Set(getSubcategories().map((s) => s.id));
  const history = (
    getDb()
      .prepare(
        `
      SELECT account_id, name, kind, subcategory_id FROM transactions
      WHERE deleted_at IS NULL AND (kind = 'transfer' OR subcategory_id IS NOT NULL)
      ORDER BY date DESC, created_at DESC
    `,
      )
      .all() as Array<Omit<HistoryRow, "key">>
  ).map((row): HistoryRow => ({ ...row, key: merchantKey(row.name) }));

  const usable = (
    kind: TransactionKind,
    candidate: { kind: TransactionKind; subcategory_id: string | null } | null,
  ): candidate is { kind: TransactionKind; subcategory_id: string } =>
    candidate != null &&
    candidate.kind === kind &&
    candidate.subcategory_id != null &&
    activeSubcategoryIds.has(candidate.subcategory_id);

  return (name, accountId, kind) => {
    if (kind !== "income" && kind !== "expense") return null;

    const exact = getRecentTransactionByNameAndAccount(name, accountId);
    if (usable(kind, exact)) return { subcategoryId: exact.subcategory_id, source: "exact" };

    const key = merchantKey(name);
    const matches = history.filter((row) => merchantKeysMatch(key, row.key));
    const sameAccount = matches.filter((row) => row.account_id === accountId);
    const pool = sameAccount.length >= MERCHANT_MIN_SAMPLES ? sameAccount : matches;
    if (pool.length < MERCHANT_MIN_SAMPLES) return null;

    const winner = majorityRow(pool);
    return usable(kind, winner) ? { subcategoryId: winner.subcategory_id, source: "merchant" } : null;
  };
}
