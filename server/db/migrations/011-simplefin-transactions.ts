import type Database from "better-sqlite3";

// One row per SimpleFIN transaction id already accounted for: either the
// transaction the feed created, or an existing (statement CSV) row it matched.
export const SIMPLEFIN_TRANSACTIONS_DDL = `
  CREATE TABLE simplefin_transactions (
    simplefin_id TEXT PRIMARY KEY,
    simplefin_account_id TEXT NOT NULL,
    transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
    link TEXT NOT NULL CHECK(link IN ('created', 'matched')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

export function up(database: Database.Database): void {
  database.exec(SIMPLEFIN_TRANSACTIONS_DDL);
}
