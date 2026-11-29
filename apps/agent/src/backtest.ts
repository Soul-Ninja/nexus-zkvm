import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDatabase, runDecisionPipeline, type DecisionRecord, type PipelineOptions } from "./pipeline.ts";

export interface CsvCandidateRow {
  block_number: string;
  pool_buy: string;
  pool_sell: string;
  y: number;
  best_size: string;
  profit_raw: string;
  gas_usdc_raw: string;
  net_raw: string;
}

export interface TimingRow {
  block_number: string;
  ms: number;
  started_at: string;
}

export interface EligibleNetRow {
  block_number: string;
  size_raw: string;
  sim_profit_raw: string;
  gas_cost_usdc_raw: string;
  net_raw: string;
}

export interface LatencyStats {
  count: number;
  median_ms: number;
  p95_ms: number;
}

export interface CoverageStats {
  in_coverage_count: number;
  out_of_coverage_count: number;
  pair_counts: Record<string, number>;
  out_of_coverage_positives: Array<{ block_number: string; pair: string; net_raw: string }>;
}

export interface BacktestMetrics {
  unit: string;
  block_range: { min: string; max: string } | null;
  block_count: number;
  candidate_count: number;
  coverage: CoverageStats;
  verdict_counts: { ELIGIBLE: number; REJECTED: number };
  reason_counts: Record<string, number>;
  eligible_rows: EligibleNetRow[];
  net_raw_stats: {
    total: string;
    mean: string;
    mean_note: string;
    min: string;
    max: string;
  };
  positives_vs_eligible_2x2: {
    dataset_pos_pipeline_eligible: number;
    dataset_pos_pipeline_rejected: number;
    dataset_neg_pipeline_eligible: number;
    dataset_neg_pipeline_rejected: number;
  };
  latency: {
    overall: LatencyStats;
    anvil_used: LatencyStats;
    prefilter_only: LatencyStats;
  };
}

export const CHECK_BLOCKS: bigint[] = [
  // 6 Phase 6 ELIGIBLE blocks
  515985410n,
  519466648n,
  519532860n,
  521208669n,
  521208671n,
  521510252n,
  // First 4 NO_GAP blocks of the Phase 6 batch
  515946220n,
  515963894n,
  515984213n,
  516139397n
];

const PREFILTER_ONLY_REASONS = new Set([
  "KILL_SWITCH",
  "POLICY_INVALID",
  "RPC_ERROR",
  "CHAIN_MISMATCH",
  "NOT_FINALIZED",
  "STALE_STATE",
  "NO_GAP",
  "NOT_ALLOWED",
  "DUPLICATE",
  "SIM_ERROR"
]);

/**
 * Formats a raw 6-decimal USDC integer into a decimal string using BigInt/string arithmetic only.
 */
export function formatUsdcRaw(raw: bigint | string): string {
  const val = typeof raw === "bigint" ? raw : BigInt(raw);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

/**
 * Parses candidate rows from dataset CSV content.
 */
export function parseCandidateCsv(csvText: string): CsvCandidateRow[] {
  const lines = csvText.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return [];
  }
  const headers = lines[0].split(",");
  const idx = {
    block_number: headers.indexOf("block_number"),
    pool_buy: headers.indexOf("pool_buy"),
    pool_sell: headers.indexOf("pool_sell"),
    y: headers.indexOf("y"),
    best_size: headers.indexOf("best_size"),
    profit_raw: headers.indexOf("profit_raw"),
    gas_usdc_raw: headers.indexOf("gas_usdc_raw"),
    net_raw: headers.indexOf("net_raw")
  };

  const rows: CsvCandidateRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",");
    rows.push({
      block_number: cols[idx.block_number],
      pool_buy: cols[idx.pool_buy],
      pool_sell: cols[idx.pool_sell],
      y: parseInt(cols[idx.y], 10),
      best_size: cols[idx.best_size],
      profit_raw: cols[idx.profit_raw],
      gas_usdc_raw: cols[idx.gas_usdc_raw],
      net_raw: cols[idx.net_raw]
    });
  }
  return rows;
}

/**
 * Returns deduplicated block numbers sorted ascending.
 */
export function extractUniqueSortedBlocks(rows: CsvCandidateRow[]): bigint[] {
  const set = new Set<string>();
  for (const r of rows) {
    set.add(r.block_number.trim());
  }
  return Array.from(set)
    .map((s) => BigInt(s))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function isPipelinePair(poolBuy: string, poolSell: string): boolean {
  return (
    (poolBuy === "uni_500" && poolSell === "sushi_500") ||
    (poolBuy === "sushi_500" && poolSell === "uni_500")
  );
}

/**
 * Computes coverage split and per-pair counts from CSV rows.
 */
export function computeCoverageSplit(rows: CsvCandidateRow[]): CoverageStats {
  const pair_counts: Record<string, number> = {};
  let in_coverage_count = 0;
  let out_of_coverage_count = 0;
  const out_of_coverage_positives: Array<{ block_number: string; pair: string; net_raw: string }> = [];

  for (const r of rows) {
    const pair = `${r.pool_buy}->${r.pool_sell}`;
    pair_counts[pair] = (pair_counts[pair] || 0) + 1;
    if (isPipelinePair(r.pool_buy, r.pool_sell)) {
      in_coverage_count++;
    } else {
      out_of_coverage_count++;
      if (r.y === 1) {
        out_of_coverage_positives.push({
          block_number: r.block_number,
          pair,
          net_raw: r.net_raw
        });
      }
    }
  }

  return {
    in_coverage_count,
    out_of_coverage_count,
    pair_counts,
    out_of_coverage_positives
  };
}

export function computeLatencyStats(values: number[]): LatencyStats {
  if (values.length === 0) {
    return { count: 0, median_ms: 0, p95_ms: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median_ms =
    sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  const p95Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return {
    count: sorted.length,
    median_ms,
    p95_ms: sorted[p95Idx]
  };
}

/**
 * Pure metrics aggregation from decision rows, timing rows, and CSV candidate rows.
 */
export function computeBacktestMetrics(
  decisions: DecisionRecord[],
  timings: TimingRow[],
  csvRows: CsvCandidateRow[]
): BacktestMetrics {
  const coverage = computeCoverageSplit(csvRows);

  const sortedDecisions = [...decisions].sort((a, b) => {
    const ba = BigInt(a.block_number);
    const bb = BigInt(b.block_number);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  });

  const block_range =
    sortedDecisions.length > 0
      ? {
          min: sortedDecisions[0].block_number,
          max: sortedDecisions[sortedDecisions.length - 1].block_number
        }
      : null;

  let eligibleCount = 0;
  let rejectedCount = 0;
  const reason_counts: Record<string, number> = {};
  const eligible_rows: EligibleNetRow[] = [];

  const decisionByBlock = new Map<string, DecisionRecord>();
  for (const d of sortedDecisions) {
    decisionByBlock.set(d.block_number, d);
    if (d.verdict === "ELIGIBLE") {
      eligibleCount++;
      const net = BigInt(d.sim_profit_raw) - BigInt(d.gas_cost_usdc_raw);
      eligible_rows.push({
        block_number: d.block_number,
        size_raw: d.size_raw,
        sim_profit_raw: d.sim_profit_raw,
        gas_cost_usdc_raw: d.gas_cost_usdc_raw,
        net_raw: net.toString()
      });
    } else {
      rejectedCount++;
      const key = d.reason ?? "UNKNOWN";
      reason_counts[key] = (reason_counts[key] || 0) + 1;
    }
  }

  let totalNet = 0n;
  let minNet = 0n;
  let maxNet = 0n;
  for (let i = 0; i < eligible_rows.length; i++) {
    const net = BigInt(eligible_rows[i].net_raw);
    totalNet += net;
    if (i === 0 || net < minNet) minNet = net;
    if (i === 0 || net > maxNet) maxNet = net;
  }
  const meanNet = eligible_rows.length > 0 ? totalNet / BigInt(eligible_rows.length) : 0n;

  // 2x2 table: dataset y=1/0 vs pipeline ELIGIBLE/REJECTED
  let dataset_pos_pipeline_eligible = 0;
  let dataset_pos_pipeline_rejected = 0;
  let dataset_neg_pipeline_eligible = 0;
  let dataset_neg_pipeline_rejected = 0;

  for (const r of csvRows) {
    const d = decisionByBlock.get(r.block_number);
    if (!d) continue;
    if (r.y === 1) {
      if (d.verdict === "ELIGIBLE") dataset_pos_pipeline_eligible++;
      else dataset_pos_pipeline_rejected++;
    } else {
      if (d.verdict === "ELIGIBLE") dataset_neg_pipeline_eligible++;
      else dataset_neg_pipeline_rejected++;
    }
  }

  // Latency stats
  const allMs: number[] = [];
  const anvilMs: number[] = [];
  const prefilterMs: number[] = [];

  for (const t of timings) {
    allMs.push(t.ms);
    const d = decisionByBlock.get(t.block_number);
    if (d) {
      if (d.verdict === "ELIGIBLE" || (d.reason !== null && !PREFILTER_ONLY_REASONS.has(d.reason))) {
        anvilMs.push(t.ms);
      } else {
        prefilterMs.push(t.ms);
      }
    }
  }

  return {
    unit: "USDC_RAW_6_DECIMALS",
    block_range,
    block_count: sortedDecisions.length,
    candidate_count: csvRows.length,
    coverage,
    verdict_counts: {
      ELIGIBLE: eligibleCount,
      REJECTED: rejectedCount
    },
    reason_counts,
    eligible_rows,
    net_raw_stats: {
      total: totalNet.toString(),
      mean: meanNet.toString(),
      mean_note: "integer division (total / eligible_count)",
      min: minNet.toString(),
      max: maxNet.toString()
    },
    positives_vs_eligible_2x2: {
      dataset_pos_pipeline_eligible,
      dataset_pos_pipeline_rejected,
      dataset_neg_pipeline_eligible,
      dataset_neg_pipeline_rejected
    },
    latency: {
      overall: computeLatencyStats(allMs),
      anvil_used: computeLatencyStats(anvilMs),
      prefilter_only: computeLatencyStats(prefilterMs)
    }
  };
}

export function ensureTimingTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS backtest_timing (
      block_number TEXT PRIMARY KEY,
      ms INTEGER NOT NULL,
      started_at TEXT NOT NULL
    );
  `);
}

export interface BacktestRunOptions {
  csvPath?: string;
  dbPath?: string;
  limit?: number;
  timeBoxMs?: number;
  decideFn?: (opts: PipelineOptions) => Promise<DecisionRecord>;
}

export interface BacktestRunSummary {
  totalBlocks: number;
  processedNow: number;
  skippedExisting: number;
  remainingBlocks: number;
  stoppedByTimeBox: boolean;
  rpcErrorsRetried: number;
  rpcErrorsRemaining: string[];
  totalWallMs: number;
  dbPath: string;
}

/**
 * Replays candidate blocks from dataset.csv through the unchanged Phase 4 pipeline.
 */
export async function runBacktest(opts: BacktestRunOptions = {}): Promise<BacktestRunSummary> {
  const csvPath =
    opts.csvPath ?? path.resolve(import.meta.dirname, "../../../ml/data/dataset.csv");
  const dbPath =
    opts.dbPath ?? path.resolve(import.meta.dirname, "../data/backtest.sqlite");
  const timeBoxMs = opts.timeBoxMs ?? 6 * 60 * 60 * 1000;
  const decideFn = opts.decideFn ?? runDecisionPipeline;

  const csvText = fs.readFileSync(csvPath, "utf8");
  const rows = parseCandidateCsv(csvText);
  let blocks = extractUniqueSortedBlocks(rows);
  if (opts.limit !== undefined && opts.limit >= 0) {
    blocks = blocks.slice(0, opts.limit);
  }

  const db = getDatabase(dbPath);
  ensureTimingTable(db);

  const runStart = Date.now();
  let processedNow = 0;
  let skippedExisting = 0;
  let stoppedByTimeBox = false;
  const rpcErrorBlocks: bigint[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const existing = db
      .prepare("SELECT verdict, reason FROM decisions WHERE block_number = ? LIMIT 1")
      .get(block.toString()) as { verdict: string; reason: string | null } | undefined;

    if (existing) {
      skippedExisting++;
      continue;
    }

    if (Date.now() - runStart >= timeBoxMs) {
      stoppedByTimeBox = true;
      const remaining = blocks.length - i;
      console.log(`Time box reached. Remaining blocks: ${remaining}`);
      break;
    }

    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const dec = await decideFn({ blockNumber: block, dbPath });
    const ms = Math.round(performance.now() - t0);

    db.prepare(
      "INSERT OR REPLACE INTO backtest_timing (block_number, ms, started_at) VALUES (?, ?, ?)"
    ).run(block.toString(), ms, startedAt);

    processedNow++;
    console.log(`${block.toString()} ${dec.verdict} ${dec.reason ?? "-"} ${ms}ms`);

    if (dec.verdict === "REJECTED" && dec.reason === "RPC_ERROR") {
      rpcErrorBlocks.push(block);
    }
  }

  // Retry RPC_ERROR blocks once at the end per §11
  let rpcErrorsRetried = 0;
  const rpcErrorsRemaining: string[] = [];
  for (const block of rpcErrorBlocks) {
    if (Date.now() - runStart >= timeBoxMs) {
      rpcErrorsRemaining.push(block.toString());
      continue;
    }
    rpcErrorsRetried++;
    db.prepare("DELETE FROM decisions WHERE block_number = ? AND reason = 'RPC_ERROR'").run(
      block.toString()
    );
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const dec = await decideFn({ blockNumber: block, dbPath });
    const ms = Math.round(performance.now() - t0);
    db.prepare(
      "INSERT OR REPLACE INTO backtest_timing (block_number, ms, started_at) VALUES (?, ?, ?)"
    ).run(block.toString(), ms, startedAt);
    console.log(`RETRY ${block.toString()} ${dec.verdict} ${dec.reason ?? "-"} ${ms}ms`);
    if (dec.verdict === "REJECTED" && dec.reason === "RPC_ERROR") {
      rpcErrorsRemaining.push(block.toString());
    }
  }

  const totalDone = (
    db.prepare("SELECT COUNT(DISTINCT block_number) as cnt FROM decisions").get() as { cnt: number }
  ).cnt;
  const remainingBlocks = Math.max(0, blocks.length - (processedNow + skippedExisting));

  return {
    totalBlocks: blocks.length,
    processedNow,
    skippedExisting,
    remainingBlocks: stoppedByTimeBox ? remainingBlocks : Math.max(0, blocks.length - totalDone),
    stoppedByTimeBox,
    rpcErrorsRetried,
    rpcErrorsRemaining,
    totalWallMs: Date.now() - runStart,
    dbPath
  };
}

export interface DeterminismMismatch {
  block_number: string;
  field: string;
  expected: string | null;
  actual: string | null;
}

export interface DeterminismCheckResult {
  checked: number;
  matched: number;
  mismatches: DeterminismMismatch[];
}

/**
 * Re-runs 10 fixed blocks into a fresh temporary DB and compares key fields against backtest.sqlite (§6.2).
 */
export async function checkDeterminism(opts: {
  dbPath?: string;
  blocks?: bigint[];
  decideFn?: (opts: PipelineOptions) => Promise<DecisionRecord>;
} = {}): Promise<DeterminismCheckResult> {
  const dbPath =
    opts.dbPath ?? path.resolve(import.meta.dirname, "../data/backtest.sqlite");
  const blocks = opts.blocks ?? CHECK_BLOCKS;
  const decideFn = opts.decideFn ?? runDecisionPipeline;

  const backtestDb = getDatabase(dbPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p7-check-"));
  const freshDbPath = path.join(tmpDir, "check.sqlite");

  const mismatches: DeterminismMismatch[] = [];
  let matched = 0;

  try {
    for (const block of blocks) {
      const orig = backtestDb
        .prepare("SELECT * FROM decisions WHERE block_number = ? ORDER BY created_at DESC LIMIT 1")
        .get(block.toString()) as DecisionRecord | undefined;

      if (!orig) {
        mismatches.push({
          block_number: block.toString(),
          field: "missing_in_backtest_db",
          expected: "present",
          actual: "missing"
        });
        continue;
      }

      const fresh = await decideFn({ blockNumber: block, dbPath: freshDbPath });
      const fields: Array<keyof DecisionRecord> = [
        "verdict",
        "reason",
        "size_raw",
        "sim_profit_raw",
        "gas_cost_usdc_raw",
        "block_hash"
      ];

      let blockOk = true;
      for (const f of fields) {
        const expVal = orig[f] ?? null;
        const actVal = fresh[f] ?? null;
        if (expVal !== actVal) {
          blockOk = false;
          mismatches.push({
            block_number: block.toString(),
            field: f,
            expected: expVal as string | null,
            actual: actVal as string | null
          });
        }
      }
      if (blockOk) {
        matched++;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    checked: blocks.length,
    matched,
    mismatches
  };
}
