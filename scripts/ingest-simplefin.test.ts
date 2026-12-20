import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDb } from "../server/db/index.js";
import { createAccount } from "../server/services/accounts.js";
import { createTransaction } from "../server/services/transactions.js";
import { useTempDatabase } from "../server/tests/helpers.js";
import { type FeedResponse, type FeedRule, feedWindows, syncFeed } from "./ingest-simplefin.js";
import { ingestStatementCsv } from "./ingest-statement-csv.js";

const CARD_RULE: FeedRule = { mask: "4466", account: "Chase Sapphire Preferred", date: "posted" };
const noon = (date: string): number => Date.parse(`${date}T12:00:00Z`) / 1000;

function cardFeed(rows: Array<[id: string, date: string, amount: string, description: string]>): FeedResponse {
  return {
    errlist: [],
    accounts: [
      {
        id: "ACT-card",
        name: "CREDIT CARD (4466)",
        transactions: rows.map(([id, date, amount, description]) => ({ id, posted: noon(date), amount, description })),
      },
    ],
  };
}

function rows(accountId: string): Array<{ date: string; name: string; amount: number; kind: string }> {
  return getDb()
    .prepare("SELECT date, name, amount, kind FROM transactions WHERE account_id = ? ORDER BY date, name")
    .all(accountId) as Array<{ date: string; name: string; amount: number; kind: string }>;
}

void test("simplefin: card amounts flip to LocalFin liability signs and kinds", async (t) => {
  await useTempDatabase(t);
  const card = createAccount({ name: "Chase Sapphire Preferred", type: "liability" });
  const result = syncFeed(
    cardFeed([
      ["T1", "2026-11-02", "-38.59", "THAI CORNER FOOD EXPRESS"],
      ["T2", "2026-11-03", "642.07", "Payment Thank You-Mobile"],
      ["T3", "2026-11-04", "5.00", "FANGFRISCH RETURN"],
      ["T4", "2026-11-05", "0.00", "CARD VERIFICATION"],
    ]),
    [CARD_RULE],
    false,
  );
  assert.deepEqual(rows(card.id), [
    { date: "2026-11-02", name: "THAI CORNER FOOD EXPRESS", amount: 38.59, kind: "expense" },
    { date: "2026-11-03", name: "Payment Thank You-Mobile", amount: -642.07, kind: "transfer" },
    { date: "2026-11-04", name: "FANGFRISCH RETURN", amount: -5, kind: "income" },
  ]);
  assert.equal(result.accounts[0]?.zeroAmount, 1);
});

void test("simplefin: feed rows link to lagging statement rows one-to-one and re-runs create nothing", async (t) => {
  await useTempDatabase(t);
  const card = createAccount({ name: "Chase Sapphire Preferred", type: "liability" });
  createTransaction({ account_id: card.id, date: "2026-10-03", name: "TST* RED CHICKZ", amount: 10.51, kind: "expense" });
  const feed = cardFeed([
    ["T1", "2026-10-05", "-10.51", "Tst* Red Chickz"],
    ["T2", "2026-10-06", "-10.51", "Tst* Red Chickz"],
    ["T3", "2026-10-30", "-10.51", "Tst* Red Chickz"],
  ]);

  const first = syncFeed(feed, [CARD_RULE], false).accounts[0];
  assert.equal(first?.matched, 1);
  assert.equal(first?.created, 2);
  assert.deepEqual(
    rows(card.id).map((r) => r.date),
    ["2026-10-03", "2026-10-06", "2026-10-30"],
  );

  const second = syncFeed(feed, [CARD_RULE], false).accounts[0];
  assert.equal(second?.alreadyLinked, 3);
  assert.equal(second?.created, 0);
  assert.equal(rows(card.id).length, 3);
});

void test("simplefin: statement CSV rows already imported from the feed are skipped", async (t) => {
  await useTempDatabase(t);
  createAccount({ name: "Chase Sapphire Preferred", type: "liability" });
  syncFeed(cardFeed([["T1", "2026-10-05", "-47.00", "TOWER 12"]]), [CARD_RULE], false);

  const dir = await mkdtemp(path.join(os.tmpdir(), "localfin-feed-csv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "Chase4466_Activity.csv");
  await writeFile(
    file,
    [
      "Transaction Date,Post Date,Description,Category,Type,Amount,Memo",
      "10/03/2026,10/05/2026,TOWER 12,Food,Sale,-47.00,",
      "10/04/2026,10/05/2026,RALPHS #0759,Groceries,Sale,-25.51,",
    ].join("\n"),
  );
  const stats = await ingestStatementCsv(file, "Chase Sapphire Preferred", null, true);
  assert.equal(stats.feedCovered, 1);
  assert.equal(stats.created, 1);
});

void test("simplefin: unknown Fidelity actions are reported, not imported", async (t) => {
  await useTempDatabase(t);
  const brokerage = createAccount({ name: "Fidelity Brokerage", type: "asset" });
  const result = syncFeed(
    {
      errlist: [],
      accounts: [
        {
          id: "ACT-fid",
          name: "Individual - TOD (8630)",
          transactions: [
            { id: "F1", posted: noon("2026-11-30"), amount: "28.11", description: "DIVIDEND RECEIVED SPAXX (Cash)" },
            { id: "F2", posted: noon("2026-11-30"), amount: "-28.11", description: "REINVESTMENT SPAXX (Cash)" },
            { id: "F3", posted: noon("2026-11-30"), amount: "1.00", description: "SOMETHING NEW" },
          ],
        },
        { id: "ACT-401k", name: "MATTEL, INC. PERSONAL INVESTMENT PLAN (6438)", transactions: [] },
      ],
    },
    [{ mask: "8630", account: "Fidelity Brokerage", date: "posted", actions: "fidelity" }],
    false,
  );
  assert.deepEqual(
    rows(brokerage.id).map((r) => [r.kind, r.amount]),
    [
      ["income", 28.11],
      ["transfer", -28.11],
    ],
  );
  assert.equal(result.accounts[0]?.unrecognized.length, 1);
  assert.deepEqual(result.unmapped, ["MATTEL, INC. PERSONAL INVESTMENT PLAN (6438)"]);
});

void test("simplefin: request windows stay within the 45-day bridge limit and cover the range", () => {
  const day = 86_400;
  const windows = feedWindows(0, 100 * day);
  assert.deepEqual(windows, [
    [0, 45 * day],
    [45 * day, 90 * day],
    [90 * day, 100 * day],
  ]);
});
