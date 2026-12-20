// Marks the Bitcoin asset account to market: BTC held (data/bitcoin-holdings.json,
// next to the database) × Coinbase's public BTC-USD spot price. The difference
// from the current balance is recorded as one dated adjustment, so purchases
// stay transfers and price moves stay out of income and expense.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { resolveDatabasePath } from "../server/db/index.js";
import { getAccountsWithBalances, reconcileAccount } from "../server/services/accounts.js";
import { localIsoDate } from "../server/services/dates.js";
import { roundCurrencyAmount } from "../shared/finance/transactionAmounts.js";
import { resolveAccountName } from "./ingest-statement-csv.js";

const SPOT_URL = "https://api.coinbase.com/v2/prices/BTC-USD/spot";
const JSONL_DIR = path.resolve("logs", "jsonl");

const holdingsSchema = z.object({ account: z.string().min(1), btc: z.number().nonnegative() }).strict();
const spotSchema = z.object({ data: z.object({ amount: z.string(), currency: z.literal("USD") }) });

async function fetchSpotPrice(): Promise<number> {
  const response = await fetch(SPOT_URL, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Coinbase spot price: HTTP ${response.status}`);
  const price = Number(spotSchema.parse(await response.json()).data.amount);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Coinbase spot price: invalid amount ${price}`);
  return price;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--dry-run")) {
    console.error("Usage: bitcoin:value [--dry-run] (holdings: data/bitcoin-holdings.json {account, btc})");
    process.exitCode = 2;
    return;
  }
  const dryRun = argv.length === 1;
  try {
    const holdingsFile = path.join(path.dirname(resolveDatabasePath()), "bitcoin-holdings.json");
    const holdings = holdingsSchema.parse(JSON.parse(readFileSync(holdingsFile, "utf8")));
    const accounts = getAccountsWithBalances();
    const account = resolveAccountName(holdings.account, accounts);
    const previous = accounts.find((a) => a.id === account.id)?.current_balance ?? 0;
    const price = await fetchSpotPrice();
    const target = roundCurrencyAmount(holdings.btc * price);
    const priceText = price.toLocaleString("en-US", { style: "currency", currency: "USD" });
    const date = localIsoDate(new Date());
    console.log(
      `${account.name}: ${holdings.btc} BTC @ ${priceText} = ${target.toFixed(2)} (balance ${previous.toFixed(2)}, change ${(target - previous).toFixed(2)})${dryRun ? " (dry run)" : ""}`,
    );
    if (dryRun) return;

    const result = reconcileAccount(account.id, {
      date,
      target_balance: target,
      name: `Bitcoin value: ${holdings.btc} BTC @ ${priceText}`,
    });
    mkdirSync(JSONL_DIR, { recursive: true });
    appendFileSync(
      path.join(JSONL_DIR, `bitcoin-${date}.jsonl`),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        operation: "bitcoin.value",
        account: account.name,
        btc: holdings.btc,
        price,
        previous_balance: result.previous_balance,
        target_balance: result.target_balance,
        transaction_id: result.transaction?.id ?? null,
      })}\n`,
      "utf8",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  void main();
}
