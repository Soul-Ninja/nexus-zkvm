import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDatabase, saveDecision, type DecisionRecord } from "../src/pipeline.ts";
import { ensureTimingTable } from "../src/backtest.ts";
import { buildReport } from "../src/report.ts";

function makeDecision(overrides: Partial<DecisionRecord>): DecisionRecord {
  return {
    opportunity_id: "0x" + "aa".repeat(32),
    block_number: "100",
    block_hash: "0x" + "bb".repeat(32),
    head_block: "100",
    policy_version: "p4-sim-1",
    policy_hash: "0x" + "cc".repeat(32),
    pool_buy: "0xf3eb87c1f6020982173c908e7eb31aa66c1f0296",
    pool_sell: "0xc6962004f452be9203591991d15f6b388e09e8d0",
    gap_bps: "30",
    size_raw: "2500000000",
    calldata_hash: "0x" + "dd".repeat(32),
    intent_hash: "0x" + "ee".repeat(32),
    sim_profit_raw: "5000000",
    l2_gas: "500000",
    l1_gas: "0",
    gas_cost_wei: "10000000000000",
    gas_cost_usdc_raw: "50000",
    verdict: "ELIGIBLE",
    reason: null,
    created_at: "2026-11-29T00:00:00.000Z",
    ...overrides
  };
}

test("T4, T5, T7: HTML escaping, self-contained output, and running report build with ARBITRUM_RPC_URL unset", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p7-report-"));
  const prevRpc = process.env.ARBITRUM_RPC_URL;
  delete process.env.ARBITRUM_RPC_URL;

  try {
    const dbPath = path.join(tmpDir, "backtest.sqlite");
    const outDir = path.join(tmpDir, "out");
    const csvPath = path.resolve(import.meta.dirname, "fixtures/p7/dataset.csv");
    const journalPath = path.resolve(import.meta.dirname, "fixtures/p7/journal.json");

    const db = getDatabase(dbPath);
    ensureTimingTable(db);

    saveDecision(db, makeDecision({ opportunity_id: "0x01", block_number: "100", verdict: "ELIGIBLE" }));
    saveDecision(
      db,
      makeDecision({
        opportunity_id: "0x02",
        block_number: "101",
        verdict: "REJECTED",
        reason: "<script>alert('xss')</script>"
      })
    );
    db.prepare("INSERT INTO backtest_timing (block_number, ms, started_at) VALUES (?, ?, ?)").run(
      "100",
      1234,
      "2026-11-29T00:00:00.000Z"
    );
    db.prepare("INSERT INTO backtest_timing (block_number, ms, started_at) VALUES (?, ?, ?)").run(
      "101",
      12,
      "2026-11-29T00:00:01.000Z"
    );

    // T7: runs cleanly with ARBITRUM_RPC_URL unset
    const { jsonPath, htmlPath, report } = buildReport({ dbPath, csvPath, journalPath, outDir });
    assert.ok(fs.existsSync(jsonPath));
    assert.ok(fs.existsSync(htmlPath));
    // Fixture journal carries the D-050 values, so the proof must show as verified.
    assert.equal(report.phase6_proof.verified, true);

    const html = fs.readFileSync(htmlPath, "utf8");

    // T4: <script> in reason field must be HTML-escaped
    assert.ok(!html.includes("<script>alert('xss')</script>"), "Raw script tag must not appear in HTML");
    assert.ok(
      html.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"),
      "Escaped script tag must appear in HTML"
    );

    // T5: Self-contained HTML check
    assert.ok(!html.includes("http://"), "HTML must not contain http://");
    assert.ok(!html.includes("https://"), "HTML must not contain https://");
    assert.ok(!html.includes("<script src"), "HTML must not contain <script src");
    assert.ok(!html.includes("<link"), "HTML must not contain <link");
  } finally {
    if (prevRpc !== undefined) {
      process.env.ARBITRUM_RPC_URL = prevRpc;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T8: Journal with a different batch_root yields verified: false and mismatch note", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p7-t8-"));
  try {
    const dbPath = path.join(tmpDir, "backtest.sqlite");
    const outDir = path.join(tmpDir, "out");
    const csvPath = path.resolve(import.meta.dirname, "fixtures/p7/dataset.csv");
    const journalFixturePath = path.resolve(import.meta.dirname, "fixtures/p7/journal.json");
    const mismatchedJournalPath = path.join(tmpDir, "journal.json");

    const journalObj = JSON.parse(fs.readFileSync(journalFixturePath, "utf8"));
    journalObj.batch_root = "0x" + "00".repeat(32);
    fs.writeFileSync(mismatchedJournalPath, JSON.stringify(journalObj), "utf8");

    const db = getDatabase(dbPath);
    ensureTimingTable(db);
    saveDecision(db, makeDecision({ opportunity_id: "0x01", block_number: "100", verdict: "ELIGIBLE" }));

    const { report } = buildReport({
      dbPath,
      csvPath,
      journalPath: mismatchedJournalPath,
      outDir
    });

    assert.equal(report.phase6_proof.verified, false);
    assert.equal(
      report.phase6_proof.verified_note,
      "journal does not match the accepted Phase 6 proof (D-050)"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
