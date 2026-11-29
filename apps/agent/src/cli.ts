import { runDecisionPipeline, getDatabase } from "./pipeline.ts";
import { redactUrls } from "./config.ts";

function parseArgs(args: string[]): {
  command: string;
  subcommand?: string;
  block?: bigint;
  head?: bigint;
  policy?: string;
  db?: string;
  from?: bigint;
  to?: bigint;
  chunkSize?: bigint;
  csv?: string;
  blocks?: bigint[];
  out?: string;
  limit?: number;
} {
  const command = args[0] || "help";
  let subcommand: string | undefined;
  let block: bigint | undefined;
  let head: bigint | undefined;
  let policy: string | undefined;
  let db: string | undefined;
  let from: bigint | undefined;
  let to: bigint | undefined;
  let chunkSize: bigint | undefined;
  let csv: string | undefined;
  let blocks: bigint[] | undefined;
  let out: string | undefined;
  let limit: number | undefined;

  let startIdx = 1;
  if ((command === "dataset" || command === "zk" || command === "backtest" || command === "report") && args.length > 1) {
    subcommand = args[1];
    startIdx = 2;
  }

  for (let i = startIdx; i < args.length; i++) {
    if (args[i] === "--block" && i + 1 < args.length) {
      block = BigInt(args[++i]);
    } else if (args[i] === "--head" && i + 1 < args.length) {
      head = BigInt(args[++i]);
    } else if (args[i] === "--policy" && i + 1 < args.length) {
      policy = args[++i];
    } else if (args[i] === "--db" && i + 1 < args.length) {
      db = args[++i];
    } else if (args[i] === "--from" && i + 1 < args.length) {
      from = BigInt(args[++i]);
    } else if (args[i] === "--to" && i + 1 < args.length) {
      to = BigInt(args[++i]);
    } else if (args[i] === "--chunk-size" && i + 1 < args.length) {
      chunkSize = BigInt(args[++i]);
    } else if (args[i] === "--csv" && i + 1 < args.length) {
      csv = args[++i];
    } else if (args[i] === "--blocks" && i + 1 < args.length) {
      const raw = args[++i];
      blocks = raw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .map((s) => BigInt(s));
    } else if (args[i] === "--out" && i + 1 < args.length) {
      out = args[++i];
    } else if (args[i] === "--limit" && i + 1 < args.length) {
      limit = parseInt(args[++i], 10);
    }
  }

  return { command, subcommand, block, head, policy, db, from, to, chunkSize, csv, blocks, out, limit };
}

async function main() {
  const { command, subcommand, block, head, policy, db, from, to, chunkSize, csv, blocks, out, limit } = parseArgs(process.argv.slice(2));

  if (command === "decide") {
    if (block === undefined) {
      console.error("Error: --block <block_number> is required for decide");
      process.exit(1);
    }

    const decision = await runDecisionPipeline({
      blockNumber: block,
      headBlockNumber: head,
      policyPath: policy,
      dbPath: db
    });

    console.log("=== Decision Summary ===");
    console.log("Verdict:", decision.verdict);
    if (decision.reason) {
      console.log("Reason:", decision.reason);
    }
    console.log("Opportunity ID:", decision.opportunity_id);
    console.log("Block Number:", decision.block_number);
    console.log("Direction:", `Buy ${decision.pool_buy} -> Sell ${decision.pool_sell}`);
    console.log("Gap (bps):", decision.gap_bps);
    console.log("Trade Size (raw):", decision.size_raw);
    console.log("Sim Profit (raw):", decision.sim_profit_raw);
    console.log("L2 Gas:", decision.l2_gas, "| L1 Gas:", decision.l1_gas);
    console.log("Gas Cost Wei:", decision.gas_cost_wei, "| Gas Cost USDC (raw):", decision.gas_cost_usdc_raw);
    console.log("Intent Hash:", decision.intent_hash);
    console.log("Policy Hash:", decision.policy_hash);
  } else if (command === "show") {
    const database = getDatabase(db);
    let rows: any[];
    if (block !== undefined) {
      rows = database.prepare("SELECT * FROM decisions WHERE block_number = ? ORDER BY created_at DESC").all(block.toString());
    } else {
      rows = database.prepare("SELECT * FROM decisions ORDER BY created_at DESC").all();
    }

    console.log(`=== Recorded Decisions (${rows.length}) ===`);
    for (const r of rows) {
      console.log(`[${r.created_at}] Block: ${r.block_number} | Verdict: ${r.verdict}${r.reason ? ` (${r.reason})` : ""} | Size: ${r.size_raw} | Profit: ${r.sim_profit_raw} | Intent: ${r.intent_hash.slice(0, 10)}...`);
    }
  } else if (command === "dataset") {
    const { buildDataset, crosscheckDataset } = await import("./dataset.ts");
    if (subcommand === "build") {
      const res = await buildDataset({
        fromBlock: from,
        toBlock: to,
        chunkSize: chunkSize,
        outCsv: csv
      });
      console.log("=== Dataset Build Complete ===");
      console.log(`Total Chunks: ${res.totalChunks}`);
      console.log(`Total Logs: ${res.totalLogs}`);
      console.log(`Total Candidates: ${res.totalCandidates}`);
      console.log(`Sampled Candidates: ${res.sampledCandidates} (Rate: ${res.samplingRate})`);
      console.log(`Positives: ${res.positives}`);
      console.log(`CSV: ${res.csvPath}`);
    } else if (subcommand === "crosscheck") {
      const results = await crosscheckDataset(csv);
      console.log("=== Crosscheck Results ===");
      for (const r of results) {
        console.log(
          `Block ${r.blockNumber} (${r.pair}): Dataset size ${r.datasetSize}, profit ${r.datasetProfit} (y=${r.datasetY}) vs Pipeline size ${r.pipelineSize}, profit ${r.pipelineProfit} (${r.pipelineVerdict}) -> Size Match: ${r.sizeMatch}, Profit Match: ${r.profitMatch}, Verdict Match: ${r.verdictMatch}`
        );
      }
      const allMatched = results.every((r) => r.profitMatch && r.verdictMatch && r.sizeMatch);
      if (!allMatched) {
        console.error("Crosscheck failed: mismatch between dataset and pipeline");
        process.exit(1);
      }
      console.log("All crosschecks passed successfully.");
    } else {
      console.error("Unknown dataset subcommand. Usage: dataset <build|crosscheck>");
      process.exit(1);
    }
  } else if (command === "zk") {
    const { exportBatch } = await import("./dataset.ts");
    if (subcommand === "export-batch") {
      const res = await exportBatch({
        blocks,
        dbPath: db,
        outPath: out
      });
      console.log("=== ZK Batch Export Complete ===");
      console.log(`Total Records: ${res.totalRecords}`);
      console.log(`ELIGIBLE: ${res.eligibleCount} | REJECTED: ${res.rejectedCount}`);
      console.log(`Output: ${res.outPath}`);
    } else {
      console.error("Unknown zk subcommand. Usage: zk export-batch [--blocks <list>]");
      process.exit(1);
    }
  } else if (command === "backtest") {
    const { runBacktest, checkDeterminism } = await import("./backtest.ts");
    if (subcommand === "run") {
      const summary = await runBacktest({
        csvPath: csv,
        dbPath: db,
        limit
      });
      console.log("=== Backtest Run Summary ===");
      console.log(`Total Blocks: ${summary.totalBlocks}`);
      console.log(`Processed Now: ${summary.processedNow} | Skipped Existing: ${summary.skippedExisting}`);
      console.log(`Remaining Blocks: ${summary.remainingBlocks} | Stopped by TimeBox: ${summary.stoppedByTimeBox}`);
      console.log(`RPC Errors Retried: ${summary.rpcErrorsRetried} | Remaining RPC Errors: ${summary.rpcErrorsRemaining.length}`);
      console.log(`Total Wall Time: ${summary.totalWallMs} ms`);
      console.log(`DB: ${summary.dbPath}`);
    } else if (subcommand === "check") {
      const res = await checkDeterminism({ dbPath: db, blocks });
      console.log("=== Backtest Determinism Check ===");
      console.log(`Checked: ${res.checked} | Matched: ${res.matched} | Mismatches: ${res.mismatches.length}`);
      for (const m of res.mismatches) {
        console.error(`MISMATCH block=${m.block_number} field=${m.field} expected=${m.expected} actual=${m.actual}`);
      }
      if (res.mismatches.length > 0) {
        process.exit(1);
      }
    } else {
      console.error("Unknown backtest subcommand. Usage: backtest <run|check>");
      process.exit(1);
    }
  } else if (command === "report") {
    const { buildReport } = await import("./report.ts");
    if (subcommand === "build") {
      const res = buildReport({
        dbPath: db,
        csvPath: csv,
        outDir: out
      });
      console.log("=== Report Build Complete ===");
      console.log(`Blocks: ${res.report.block_count} / ${res.report.candidate_count}`);
      console.log(`ELIGIBLE: ${res.report.verdict_counts.ELIGIBLE} | REJECTED: ${res.report.verdict_counts.REJECTED}`);
      console.log(`Total Net Raw: ${res.report.net_raw_stats.total}`);
      console.log(`JSON: ${res.jsonPath}`);
      console.log(`HTML: ${res.htmlPath}`);
    } else {
      console.error("Unknown report subcommand. Usage: report build [--db <path>] [--out <dir>]");
      process.exit(1);
    }
  } else {
    console.log("Usage: node src/cli.ts <decide|show|dataset build|dataset crosscheck|zk export-batch|backtest run|backtest check|report build>");
  }
  process.exit(0);
}

main().catch((err) => {
  const safeMessage = redactUrls(err?.message || String(err));
  console.error("Fatal:", safeMessage);
  process.exit(1);
});
