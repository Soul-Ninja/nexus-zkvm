import fs from "node:fs";
import path from "node:path";
import {
  computeBacktestMetrics,
  ensureTimingTable,
  formatUsdcRaw,
  parseCandidateCsv,
  type BacktestMetrics,
  type TimingRow
} from "./backtest.ts";
import { getDatabase, type DecisionRecord } from "./pipeline.ts";

export interface Phase6JournalFile {
  image_id: string;
  policy_commitment: string;
  batch_root: string;
  total_records: number;
  eligible_count: number;
  rejected_counts: Array<[string, number]>;
  gate_version: string;
  policy_version: string;
}

export interface BacktestReportJson extends BacktestMetrics {
  generated_at: string;
  phase5_result: string;
  phase6_proof: {
    image_id: string;
    policy_commitment: string;
    batch_root: string;
    total_records: number;
    eligible_count: number;
    gate_version: string;
    policy_version: string;
    verified: boolean;
    verified_note: string;
  };
}

export const D050_IMAGE_ID = "df5601e68f3eafd1cc4df892b822c260e455f98cb4bb8ad7ad56f508602de93a";
export const D050_POLICY_COMMITMENT = "0x7cefdb64ced76e1a5258af7bcaa0884a1c66b05a44e0a34180260e4572f818f1";
export const D050_BATCH_ROOT = "0xbf9d2c0e363de39c2878202305d94a10937da3b1ca79f999965daa5495707c17";

export const PHASE5_RESULT_TEXT =
  "D-044: Phase 5 found 9 positive labels across 278 candidates (below 100-positive threshold); rule baseline retained, no ML model deployed.";

export const WILL_AND_WILL_NOT_MEAN_ITEMS: Array<{ title: string; body: string }> = [
  {
    title: "Simulated only.",
    body: "Every profit figure is a local-fork simulation at historical state. No trade was sent, and real execution would face competition, latency and ordering the replay does not model (D-037)."
  },
  {
    title: "One pool pair.",
    body: "The Phase 4 pipeline evaluates a single fixed Uniswap/SushiSwap WETH/USDC pair. For a Phase 5 candidate on another pair, the pipeline still evaluates only its own pair at that block, so the recorded verdict says nothing about the candidate's pair. The report counts these blocks as out of coverage, not as misses."
  },
  {
    title: "Arbitrage only.",
    body: "The liquidation path (Phase 2) is fork-tested but is not part of the pipeline, so it is not in the backtest."
  },
  {
    title: "Latency is simulation latency.",
    body: 'Time from "decide" start to recorded verdict on this PC, including Anvil startup. It is not block-arrival-to-decision latency on a live node.'
  },
  {
    title: "ML.",
    body: "Phase 5 found too few positives to train a model (D-044). The report restates that result; no new ML work."
  },
  {
    title: "Proof scope.",
    body: "The Phase 6 limitations (phase-6.md §1, items 1–6) apply, including the public p4-sim-1 policy."
  }
];

/**
 * Escapes HTML special characters for safe rendering of DB/CSV text.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCumulativeNetSvg(report: BacktestReportJson): string {
  const width = 760;
  const height = 220;
  const padL = 70;
  const padR = 20;
  const padT = 20;
  const padB = 36;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (report.eligible_rows.length === 0) {
    return `<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="Cumulative simulated net USDC"><rect x="0" y="0" width="${width}" height="${height}" fill="#fafafa" stroke="#e2e8f0"/><text x="${width / 2}" y="${height / 2}" text-anchor="middle" fill="#64748b" font-size="13">No ELIGIBLE rows recorded</text></svg>`;
  }

  let running = 0n;
  const points: Array<{ block: string; cum: bigint }> = [];
  for (const r of report.eligible_rows) {
    running += BigInt(r.net_raw);
    points.push({ block: r.block_number, cum: running });
  }

  const maxCum = points[points.length - 1].cum > 0n ? points[points.length - 1].cum : 1n;
  const minBlock = BigInt(points[0].block);
  const maxBlock = BigInt(points[points.length - 1].block);
  const blockSpan = maxBlock > minBlock ? maxBlock - minBlock : 1n;

  const coords = points.map((p, idx) => {
    const xRatio =
      points.length === 1
        ? 0.5
        : Number(((BigInt(p.block) - minBlock) * 10000n) / blockSpan) / 10000;
    const yRatio = Number((p.cum * 10000n) / maxCum) / 10000;
    const x = Math.round(padL + xRatio * plotW);
    const y = Math.round(padT + plotH - yRatio * plotH);
    return { x, y, block: p.block, cum: p.cum, idx };
  });

  const polyPoints = coords.map((c) => `${c.x},${c.y}`).join(" ");
  const circles = coords
    .map(
      (c) =>
        `<circle cx="${c.x}" cy="${c.y}" r="4" fill="#0f766e"><title>Block ${escapeHtml(c.block)}: ${escapeHtml(formatUsdcRaw(c.cum))} USDC</title></circle>`
    )
    .join("");

  return `<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="Cumulative simulated net USDC">
  <rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff" stroke="#e2e8f0" rx="6"/>
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#cbd5e1"/>
  <text x="${padL - 8}" y="${padT + 10}" text-anchor="end" fill="#475569" font-size="11">${escapeHtml(formatUsdcRaw(maxCum))}</text>
  <text x="${padL - 8}" y="${padT + plotH}" text-anchor="end" fill="#475569" font-size="11">0.000000</text>
  <text x="${padL}" y="${height - 10}" text-anchor="start" fill="#475569" font-size="11">${escapeHtml(points[0].block)}</text>
  <text x="${padL + plotW}" y="${height - 10}" text-anchor="end" fill="#475569" font-size="11">${escapeHtml(points[points.length - 1].block)}</text>
  <polyline fill="none" stroke="#0f766e" stroke-width="2.5" points="${polyPoints}"/>
  ${circles}
</svg>`;
}

function renderReasonBarsSvg(report: BacktestReportJson): string {
  const entries: Array<[string, number]> = [
    ["ELIGIBLE", report.verdict_counts.ELIGIBLE],
    ...Object.entries(report.reason_counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  ];

  const rowH = 30;
  const padT = 14;
  const padB = 14;
  const padL = 170;
  const padR = 60;
  const width = 760;
  const height = Math.max(80, padT + padB + entries.length * rowH);
  const maxBarW = width - padL - padR;
  const maxCount = Math.max(1, ...entries.map((e) => e[1]));

  const bars = entries
    .map(([label, count], idx) => {
      const y = padT + idx * rowH;
      const barW = Math.max(2, Math.round((count / maxCount) * maxBarW));
      const fill = label === "ELIGIBLE" ? "#0f766e" : "#475569";
      return `<text x="${padL - 10}" y="${y + 16}" text-anchor="end" fill="#1e293b" font-size="12">${escapeHtml(label)}</text>
  <rect x="${padL}" y="${y + 4}" width="${barW}" height="18" fill="${fill}" rx="3"/>
  <text x="${padL + barW + 8}" y="${y + 17}" text-anchor="start" fill="#334155" font-size="12">${count}</text>`;
    })
    .join("\n  ");

  return `<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="Decisions by reason">
  <rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff" stroke="#e2e8f0" rx="6"/>
  ${bars}
</svg>`;
}

/**
 * Pure HTML renderer for the self-contained offline Phase 7 report.
 */
export function renderReportHtml(report: BacktestReportJson): string {
  const totalNetUsdc = formatUsdcRaw(report.net_raw_stats.total);
  const meanNetUsdc = formatUsdcRaw(report.net_raw_stats.mean);
  const minNetUsdc = formatUsdcRaw(report.net_raw_stats.min);
  const maxNetUsdc = formatUsdcRaw(report.net_raw_stats.max);

  const pairRows = Object.entries(report.coverage.pair_counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(
      ([pair, cnt]) =>
        `<tr><td>${escapeHtml(pair)}</td><td class="num">${cnt}</td></tr>`
    )
    .join("");

  const outOfCovPosRows =
    report.coverage.out_of_coverage_positives.length === 0
      ? `<tr><td colspan="3">None</td></tr>`
      : report.coverage.out_of_coverage_positives
          .map(
            (p) =>
              `<tr><td>${escapeHtml(p.block_number)}</td><td>${escapeHtml(p.pair)}</td><td class="num">${escapeHtml(formatUsdcRaw(p.net_raw))} USDC</td></tr>`
          )
          .join("");

  const willListHtml = WILL_AND_WILL_NOT_MEAN_ITEMS.map(
    (item) =>
      `<li><strong>${escapeHtml(item.title)}</strong> ${escapeHtml(item.body)}</li>`
  ).join("\n      ");

  const blockRangeText = report.block_range
    ? `${escapeHtml(report.block_range.min)} – ${escapeHtml(report.block_range.max)}`
    : "N/A";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Nexus-ZKVM — Phase 7 Simulate-Only Backtest Report</title>
  <style>
    :root { --bg: #f8fafc; --card: #ffffff; --ink: #0f172a; --muted: #475569; --border: #e2e8f0; --accent: #0f766e; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    main { max-width: 920px; margin: 0 auto; padding: 28px 20px 48px; }
    h1 { font-size: 1.65rem; margin: 0 0 6px; }
    h2 { font-size: 1.15rem; margin: 28px 0 10px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
    .sub { color: var(--muted); font-size: 0.92rem; margin-bottom: 22px; }
    .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
    .tile { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; }
    .tile .label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .tile .val { font-size: 1.35rem; font-weight: 700; margin-top: 4px; color: var(--ink); }
    .tile .note { font-size: 0.8rem; color: var(--muted); margin-top: 2px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-top: 10px; }
    .chart { width: 100%; height: auto; display: block; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { font-weight: 600; color: var(--muted); background: #f1f5f9; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.84rem; word-break: break-all; }
    ol.limits { padding-left: 20px; margin: 8px 0 0; }
    ol.limits li { margin-bottom: 8px; }
  </style>
</head>
<body>
  <main>
    <h1>Nexus-ZKVM — Phase 7 Simulate-Only Backtest Report</h1>
    <div class="sub">Blocks ${blockRangeText} | Generated ${escapeHtml(report.generated_at)} | Arbitrum One local-fork simulation only</div>

    <h2>1. Summary</h2>
    <div class="tiles">
      <div class="tile">
        <div class="label">Candidates Replayed</div>
        <div class="val">${report.block_count} / ${report.candidate_count}</div>
        <div class="note">Unique candidate blocks</div>
      </div>
      <div class="tile">
        <div class="label">Pipeline Coverage</div>
        <div class="val">${report.coverage.in_coverage_count} / ${report.candidate_count}</div>
        <div class="note">${report.coverage.out_of_coverage_count} on other pool pairs</div>
      </div>
      <div class="tile">
        <div class="label">ELIGIBLE Decisions</div>
        <div class="val">${report.verdict_counts.ELIGIBLE}</div>
        <div class="note">${report.verdict_counts.REJECTED} REJECTED</div>
      </div>
      <div class="tile">
        <div class="label">Total Simulated Net USDC</div>
        <div class="val">${escapeHtml(totalNetUsdc)}</div>
        <div class="note">Mean ${escapeHtml(meanNetUsdc)} | Min ${escapeHtml(minNetUsdc)} | Max ${escapeHtml(maxNetUsdc)}</div>
      </div>
    </div>

    <h2>2. Cumulative Simulated Net USDC Over Block Number</h2>
    <div class="card">
      ${renderCumulativeNetSvg(report)}
    </div>

    <h2>3. Decisions by Reason</h2>
    <div class="card">
      ${renderReasonBarsSvg(report)}
    </div>

    <h2>4. Positives vs ELIGIBLE &amp; Coverage</h2>
    <div class="card">
      <table>
        <thead>
          <tr><th>Dataset Label \\ Pipeline Verdict</th><th class="num">ELIGIBLE</th><th class="num">REJECTED</th></tr>
        </thead>
        <tbody>
          <tr><td>Dataset Positive (y = 1)</td><td class="num">${report.positives_vs_eligible_2x2.dataset_pos_pipeline_eligible}</td><td class="num">${report.positives_vs_eligible_2x2.dataset_pos_pipeline_rejected}</td></tr>
          <tr><td>Dataset Negative (y = 0)</td><td class="num">${report.positives_vs_eligible_2x2.dataset_neg_pipeline_eligible}</td><td class="num">${report.positives_vs_eligible_2x2.dataset_neg_pipeline_rejected}</td></tr>
        </tbody>
      </table>
      <p class="sub" style="margin:12px 0 6px;">Out-of-coverage dataset positives (pool pairs not evaluated by Phase 4 pipeline):</p>
      <table>
        <thead><tr><th>Block</th><th>Pool Pair</th><th class="num">Dataset Net</th></tr></thead>
        <tbody>${outOfCovPosRows}</tbody>
      </table>
      <p class="sub" style="margin:12px 0 6px;">Candidate counts by pool pair:</p>
      <table>
        <thead><tr><th>Pool Pair</th><th class="num">Candidates</th></tr></thead>
        <tbody>${pairRows}</tbody>
      </table>
    </div>

    <h2>5. Simulation Latency &amp; Phase 5 Result</h2>
    <div class="card">
      <table>
        <thead><tr><th>Slice</th><th class="num">Blocks</th><th class="num">Median (ms)</th><th class="num">p95 (ms)</th></tr></thead>
        <tbody>
          <tr><td>Overall</td><td class="num">${report.latency.overall.count}</td><td class="num">${report.latency.overall.median_ms}</td><td class="num">${report.latency.overall.p95_ms}</td></tr>
          <tr><td>Anvil used (step 6+)</td><td class="num">${report.latency.anvil_used.count}</td><td class="num">${report.latency.anvil_used.median_ms}</td><td class="num">${report.latency.anvil_used.p95_ms}</td></tr>
          <tr><td>Pre-filter only</td><td class="num">${report.latency.prefilter_only.count}</td><td class="num">${report.latency.prefilter_only.median_ms}</td><td class="num">${report.latency.prefilter_only.p95_ms}</td></tr>
        </tbody>
      </table>
      <p style="margin:12px 0 0;"><strong>Phase 5 ML:</strong> ${escapeHtml(report.phase5_result)}</p>
    </div>

    <h2>6. Phase 6 ZK Proof Status</h2>
    <div class="card">
      <table>
        <tbody>
          <tr><th>Image ID</th><td><code>${escapeHtml(report.phase6_proof.image_id)}</code></td></tr>
          <tr><th>Policy Commitment (C)</th><td><code>${escapeHtml(report.phase6_proof.policy_commitment)}</code></td></tr>
          <tr><th>Batch Merkle Root (R)</th><td><code>${escapeHtml(report.phase6_proof.batch_root)}</code></td></tr>
          <tr><th>Records / ELIGIBLE</th><td>${report.phase6_proof.total_records} / ${report.phase6_proof.eligible_count} (Gate ${escapeHtml(report.phase6_proof.gate_version)}, Policy ${escapeHtml(report.phase6_proof.policy_version)})</td></tr>
          <tr><th>Verified</th><td>${report.phase6_proof.verified ? "true" : "false"} — ${escapeHtml(report.phase6_proof.verified_note)}</td></tr>
        </tbody>
      </table>
    </div>

    <h2>7. What These Results Will and Will Not Mean</h2>
    <div class="card">
      <ol class="limits">
      ${willListHtml}
      </ol>
    </div>
  </main>
</body>
</html>
`;
}

export interface BuildReportOptions {
  dbPath?: string;
  csvPath?: string;
  journalPath?: string;
  outDir?: string;
}

/**
 * Builds backtest.json and index.html from local files only (no RPC).
 */
export function buildReport(opts: BuildReportOptions = {}): {
  jsonPath: string;
  htmlPath: string;
  report: BacktestReportJson;
} {
  const dbPath =
    opts.dbPath ?? path.resolve(import.meta.dirname, "../data/backtest.sqlite");
  const csvPath =
    opts.csvPath ?? path.resolve(import.meta.dirname, "../../../ml/data/dataset.csv");
  const journalPath =
    opts.journalPath ?? path.resolve(import.meta.dirname, "../../../zk/data/journal.json");
  const outDir =
    opts.outDir ?? path.resolve(import.meta.dirname, "../../../reports/generated/p7");

  const db = getDatabase(dbPath);
  ensureTimingTable(db);

  const decisions = db
    .prepare("SELECT * FROM decisions ORDER BY CAST(block_number AS INTEGER) ASC")
    .all() as unknown as DecisionRecord[];
  const timings = db
    .prepare("SELECT block_number, ms, started_at FROM backtest_timing")
    .all() as unknown as TimingRow[];

  const csvRows = parseCandidateCsv(fs.readFileSync(csvPath, "utf8"));
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as Phase6JournalFile;

  const metrics = computeBacktestMetrics(decisions, timings, csvRows);

  const verified =
    journal.image_id.toLowerCase() === D050_IMAGE_ID.toLowerCase() &&
    journal.policy_commitment.toLowerCase() === D050_POLICY_COMMITMENT.toLowerCase() &&
    journal.batch_root.toLowerCase() === D050_BATCH_ROOT.toLowerCase();

  const report: BacktestReportJson = {
    ...metrics,
    generated_at: new Date().toISOString(),
    phase5_result: PHASE5_RESULT_TEXT,
    phase6_proof: {
      image_id: journal.image_id,
      policy_commitment: journal.policy_commitment,
      batch_root: journal.batch_root,
      total_records: journal.total_records,
      eligible_count: journal.eligible_count,
      gate_version: journal.gate_version,
      policy_version: journal.policy_version,
      verified,
      verified_note: verified
        ? "Recorded in docs/reports/phase-6-implementation.md (host verify exit 0)"
        : "journal does not match the accepted Phase 6 proof (D-050)"
    }
  };

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "backtest.json");
  const htmlPath = path.join(outDir, "index.html");

  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(htmlPath, renderReportHtml(report), "utf8");

  return { jsonPath, htmlPath, report };
}
