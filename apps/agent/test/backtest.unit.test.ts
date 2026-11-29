import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeBacktestMetrics,
  computeCoverageSplit,
  formatUsdcRaw,
  parseCandidateCsv,
  runBacktest,
  type TimingRow
} from "../src/backtest.ts";
import { getDatabase, saveDecision, type DecisionRecord } from "../src/pipeline.ts";

function makeDecision(overrides: Partial<DecisionRecord>): DecisionRecord {
  return {
    opportunity_id: "0x" + "11".repeat(32),
    block_number: "100",
    block_hash: "0x" + "22".repeat(32),
    head_block: "100",
    policy_version: "p4-sim-1",
    policy_hash: "0x" + "33".repeat(32),
    pool_buy: "0xf3eb87c1f6020982173c908e7eb31aa66c1f0296",
    pool_sell: "0xc6962004f452be9203591991d15f6b388e09e8d0",
    gap_bps: "30",
    size_raw: "2500000000",
    calldata_hash: "0x" + "44".repeat(32),
    intent_hash: "0x" + "55".repeat(32),
    sim_profit_raw: "0",
    l2_gas: "500000",
    l1_gas: "0",
    gas_cost_wei: "10000000000000",
    gas_cost_usdc_raw: "0",
    verdict: "ELIGIBLE",
    reason: null,
    created_at: "2026-11-29T00:00:00.000Z",
    ...overrides
  };
}

test("T1: Metrics on synthetic fixture (3 ELIGIBLE, 2 rejected) compute exact net_raw total, min, max, mean", () => {
  const csvPath = path.resolve(import.meta.dirname, "fixtures/p7/dataset.csv");
  const csvRows = parseCandidateCsv(fs.readFileSync(csvPath, "utf8"));

  const decisions: DecisionRecord[] = [
    makeDecision({ opportunity_id: "0x01", block_number: "100", sim_profit_raw: "5000000", gas_cost_usdc_raw: "50000", verdict: "ELIGIBLE" }), // net 4950000
    makeDecision({ opportunity_id: "0x02", block_number: "101", sim_profit_raw: "10000000", gas_cost_usdc_raw: "100000", verdict: "ELIGIBLE" }), // net 9900000
    makeDecision({ opportunity_id: "0x03", block_number: "102", sim_profit_raw: "20000001", gas_cost_usdc_raw: "100000", verdict: "ELIGIBLE" }), // net 19900001
    makeDecision({ opportunity_id: "0x04", block_number: "103", verdict: "REJECTED", reason: "NO_GAP" }),
    makeDecision({ opportunity_id: "0x05", block_number: "104", verdict: "REJECTED", reason: "NO_GAP" })
  ];

  const timings: TimingRow[] = [
    { block_number: "100", ms: 4000, started_at: "2026-11-29T00:00:00Z" },
    { block_number: "101", ms: 5000, started_at: "2026-11-29T00:00:05Z" },
    { block_number: "102", ms: 6000, started_at: "2026-11-29T00:00:11Z" },
    { block_number: "103", ms: 200, started_at: "2026-11-29T00:00:12Z" },
    { block_number: "104", ms: 300, started_at: "2026-11-29T00:00:13Z" }
  ];

  const metrics = computeBacktestMetrics(decisions, timings, csvRows);

  // 4950000 + 9900000 + 19900001 = 34750001; mean = 34750001 / 3 = 11583333
  assert.equal(metrics.verdict_counts.ELIGIBLE, 3);
  assert.equal(metrics.verdict_counts.REJECTED, 2);
  assert.equal(metrics.net_raw_stats.total, "34750001");
  assert.equal(metrics.net_raw_stats.min, "4950000");
  assert.equal(metrics.net_raw_stats.max, "19900001");
  assert.equal(metrics.net_raw_stats.mean, "11583333");
  assert.equal(metrics.latency.anvil_used.count, 3);
  assert.equal(metrics.latency.prefilter_only.count, 2);
});

test("T2: USDC formatting of raw integers without floating point", () => {
  assert.equal(formatUsdcRaw(0n), "0.000000");
  assert.equal(formatUsdcRaw(1n), "0.000001");
  assert.equal(formatUsdcRaw(999999n), "0.999999");
  assert.equal(formatUsdcRaw(1000000n), "1.000000");
  assert.equal(formatUsdcRaw("59503988"), "59.503988");
  assert.equal(formatUsdcRaw("-1234567"), "-1.234567");
  // 30-digit value
  assert.equal(
    formatUsdcRaw("123456789012345678901234567890"),
    "123456789012345678901234.567890"
  );
});

test("T3: Coverage split on fixture CSV with two pairs", () => {
  const csvPath = path.resolve(import.meta.dirname, "fixtures/p7/dataset.csv");
  const csvRows = parseCandidateCsv(fs.readFileSync(csvPath, "utf8"));
  const cov = computeCoverageSplit(csvRows);

  assert.equal(cov.in_coverage_count, 3);
  assert.equal(cov.out_of_coverage_count, 2);
  assert.equal(cov.pair_counts["sushi_500->uni_500"], 3);
  assert.equal(cov.pair_counts["uni_100->sushi_500"], 2);
  assert.equal(cov.out_of_coverage_positives.length, 1);
  assert.equal(cov.out_of_coverage_positives[0].block_number, "103");
});

test("T6: Resumability — running backtest run --limit 2 twice does not re-call pipeline stub", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p7-t6-"));
  try {
    const csvPath = path.resolve(import.meta.dirname, "fixtures/p7/dataset.csv");
    const dbPath = path.join(tmpDir, "backtest.sqlite");
    let calls = 0;

    const stubDecide = async ({ blockNumber, dbPath: targetDb }: { blockNumber: bigint; dbPath?: string }) => {
      calls++;
      const db = getDatabase(targetDb);
      const rec = makeDecision({
        opportunity_id: `0x${blockNumber.toString(16).padStart(64, "0")}`,
        block_number: blockNumber.toString(),
        head_block: blockNumber.toString(),
        verdict: "REJECTED",
        reason: "NO_GAP"
      });
      saveDecision(db, rec);
      return rec;
    };

    const first = await runBacktest({ csvPath, dbPath, limit: 2, decideFn: stubDecide });
    assert.equal(first.processedNow, 2);
    assert.equal(first.skippedExisting, 0);
    assert.equal(calls, 2);

    const second = await runBacktest({ csvPath, dbPath, limit: 2, decideFn: stubDecide });
    assert.equal(second.processedNow, 0);
    assert.equal(second.skippedExisting, 2);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
