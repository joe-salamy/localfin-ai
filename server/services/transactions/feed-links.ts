import { getDb } from "../../db/index.js";

/** Days a feed row's date may differ from the statement row for the same charge (posting lag). */
export const FEED_MATCH_DAYS = 4;

export interface FeedLink {
  simplefinId: string;
  simplefinAccountId: string;
  transactionId: string;
  link: "created" | "matched";
}

/**
 * Pairs each row with an existing transaction on the same account: same stored
 * amount, date within FEED_MATCH_DAYS, nearest date first, each transaction
 * claimed at most once. `scope` picks the other source: "unlinked" finds
 * statement/manual rows for feed rows, "simplefin" finds feed rows for statement
 * rows. Soft-deleted rows match too, so a row the user deleted stays deleted.
 */
export function matchExistingRows(
  accountId: string,
  rows: ReadonlyArray<{ date: string; amount: number }>,
  scope: "unlinked" | "simplefin",
): Array<string | null> {
  const stmt = getDb().prepare(`
    SELECT t.id FROM transactions t
    WHERE t.account_id = ?
      AND t.is_initial_balance = 0
      AND ABS(t.amount - ?) < 0.005
      AND t.date BETWEEN date(?, '-${FEED_MATCH_DAYS} days') AND date(?, '+${FEED_MATCH_DAYS} days')
      AND ${scope === "unlinked" ? "NOT " : ""}EXISTS (SELECT 1 FROM simplefin_transactions s WHERE s.transaction_id = t.id)
    ORDER BY t.deleted_at IS NOT NULL, ABS(julianday(t.date) - julianday(?)), t.created_at
  `);
  const claimed = new Set<string>();
  return rows.map((row) => {
    const candidates = stmt.all(accountId, row.amount, row.date, row.date, row.date) as Array<{ id: string }>;
    const hit = candidates.find((c) => !claimed.has(c.id));
    if (!hit) return null;
    claimed.add(hit.id);
    return hit.id;
  });
}

/** The subset of `simplefinIds` already linked to a transaction. */
export function linkedSimplefinIds(simplefinIds: readonly string[]): Set<string> {
  const stmt = getDb().prepare("SELECT 1 FROM simplefin_transactions WHERE simplefin_id = ?");
  return new Set(simplefinIds.filter((id) => stmt.get(id) !== undefined));
}

export function insertFeedLinks(links: readonly FeedLink[]): void {
  const stmt = getDb().prepare(
    "INSERT INTO simplefin_transactions (simplefin_id, simplefin_account_id, transaction_id, link) VALUES (?, ?, ?, ?)",
  );
  for (const l of links) stmt.run(l.simplefinId, l.simplefinAccountId, l.transactionId, l.link);
}
