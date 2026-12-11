#!/usr/bin/env node
// pq-20261211-001-004 跨馆同标场景的操作员演示生成器。
//
// 在 /workspace/pq-scenario/ 下准备两份“袋子”原始帧档案与全部 JSON 输入，
// 然后通过正式 CLI 依次执行 issue / verify / issue-unloading /
// verify-unloading / trace，产出一次性报告与审计文件。
//
// 用法：先 `npm run build`，再 `node scripts/pq-scenario.mjs`
// （或 `npm run pq-demo`）。脚本只使用已构建的 dist 模块编码帧，
// 所有正式输出都经工具自身的 writeOnce 拒绝覆盖；重跑前请清空 out/。

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFrame, hash } from "../dist/src/wire/frame.js";
import { contents } from "../dist/src/wire/book.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const base = join(repo, "pq-scenario");
const inputDir = join(base, "inputs");
const outDir = join(base, "out");
const cli = join(repo, "dist/src/cli.js");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(inputDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

const writeJson = (name, data) =>
  writeFileSync(join(inputDir, name), JSON.stringify(data, null, 2) + "\n");

const piece = (object, seal, number, mass) => ({
  type: "piece", number, object, crate: "CRATE-07", seal, mass,
  condition: "clear", note: "跨馆同标场景记录 " + object,
});

function sealedBook(book, lender, received, entries) {
  const proof = contents(entries.map(entry => hash(JSON.stringify(entry))));
  return {
    proof,
    file: Buffer.concat([
      encodeFrame({ type: "open", book, lender, received }),
      ...entries.map(encodeFrame),
      encodeFrame({ type: "close", count: entries.length, contents: proof }),
    ]),
  };
}

const north = sealedBook("BookNorth", "NorthHall", 16, [
  piece("OBJ-2041", "SEAL-N7", 1, 500),
  piece("OBJ-2044", "SEAL-N7", 2, 500),
]);
const south = sealedBook("BookSouth", "SouthHall", 23, [
  piece("OBJ-2042", "SEAL-S7", 1, 480),
]);

// 袋一（未收完整）：北馆完整册 + 南馆关闭摘要错误的残册。
const brokenSouth = Buffer.concat([
  encodeFrame({ type: "open", book: "BookSouth", lender: "SouthHall", received: 18 }),
  encodeFrame(piece("OBJ-2042", "SEAL-S7", 1, 480)),
  encodeFrame({ type: "close", count: 1, contents: "a".repeat(64) }),
]);
writeFileSync(join(inputDir, "bag-one.bin"), Buffer.concat([north.file, brokenSouth]));
// 袋二（带着独立回执的那一袋的记录部分）：南馆完整册。
writeFileSync(join(inputDir, "bag-two.bin"), south.file);

writeJson("inventory.json", { streams: [
  { source: "BagOne", file: "bag-one.bin" },
  { source: "BagTwo", file: "bag-two.bin" },
] });

writeJson("catalog.json", {
  version: 1,
  edition: "PQ-20261211-001-004",
  loans: [
    { book: "BookNorth", lender: "NorthHall", receiver: "Atrium", from: 5, to: 120, deposit: 10,
      pieces: [
        { object: "OBJ-2041", crate: "CRATE-07", mass: 500, tolerance: 25, display: "CeladonPlate" },
        { object: "OBJ-2044", crate: "CRATE-07", mass: 500, tolerance: 25, display: "CeladonBowl" },
      ] },
    { book: "BookSouth", lender: "SouthHall", receiver: "Atrium", from: 6, to: 120, deposit: 12,
      pieces: [
        { object: "OBJ-2042", crate: "CRATE-07", mass: 480, tolerance: 20, display: "BronzeVessel" },
      ] },
  ],
  crates: [
    { crate: "CRATE-07", seal: "SEAL-N7", owner: "NorthHall", capacity: 1200 },
    { crate: "CRATE-07", seal: "SEAL-S7", owner: "SouthHall", capacity: 900 },
  ],
  facilities: [
    { owner: "Atrium", bay: "BayNorth", maximumMass: 2000, windows: [{ from: 40, to: 130 }] },
    { owner: "Atrium", bay: "BaySouth", maximumMass: 700, windows: [{ from: 40, to: 130 }] },
  ],
});

// 唯一有效独立回执只属于北馆的确切封册；第二条是借用南馆同号标签的冒认回执。
writeJson("receipts.json", { receipts: [
  { receipt: "RcpNorthValid", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
    seal: "SEAL-N7", proof: north.proof, minute: 30, state: "confirmed" },
  { receipt: "RcpBorrowedSouthNumber", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
    seal: "SEAL-S7", proof: south.proof, minute: 31, state: "confirmed" },
] });

writeJson("plan.json", { requests: [
  { id: "ReqNorth", book: "BookNorth", handling: "reserved", options: [
    { bay: "BayNorth", from: 50, to: 62 } ] },
  { id: "ReqSouth", book: "BookSouth", handling: "ordinary", options: [
    { bay: "BaySouth", from: 58, to: 70 } ] },
], unavailable: [] });

const common = [
  "--catalog", join(inputDir, "catalog.json"),
  "--receipts", join(inputDir, "receipts.json"),
  "--inventory", join(inputDir, "inventory.json"),
  "--plan", join(inputDir, "plan.json"),
];

function run(label, args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(`[${label}] failed\n${result.stderr}\n${result.stdout}\n`);
    process.exit(1);
  }
  return result.stdout.trim();
}

// 1) 签发接收核验报告（用 1 字节块读取，证明任意块宽可复算）。
const handoffPath = join(outDir, "handoff.json");
const issueOut = JSON.parse(run("issue", [
  "issue", ...common, "--at", "40", "--width", "1", "--report", handoffPath,
]));
const handoffChecksum = issueOut.checksum;
writeFileSync(join(outDir, "issue.stdout.json"), JSON.stringify(issueOut, null, 2) + "\n");

// 2) 用不同块宽重算验证。
const verifyOut = run("verify", [
  "verify", ...common, "--width", "8192", "--report", handoffPath,
]);
writeFileSync(join(outDir, "verify.stdout.json"), verifyOut + "\n");

// 3) 卸货扫描集合：一次北馆确切箱体的合法扫描 + 三类被拒扫描。
writeJson("unloading.json", { format: "loan-unloading/1", handoff: handoffChecksum, receipts: [
  { receipt: "ScanNorthOk", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
    proof: north.proof, minute: 55, mass: 1000, result: "unloaded" },
  { receipt: "ScanBorrowedSameNumber", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
    proof: south.proof, minute: 56, mass: 480, result: "unloaded" },
  { receipt: "ScanWrongMass", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
    proof: north.proof, minute: 57, mass: 480, result: "unloaded" },
  { receipt: "ScanSouthPending", book: "BookSouth", crate: "CRATE-07", bay: "BaySouth", receiver: "Atrium",
    proof: south.proof, minute: 59, mass: 480, result: "unloaded" },
] });

const unloadingAuditPath = join(outDir, "unloading-audit.json");
const unloadingOut = JSON.parse(run("issue-unloading", [
  "issue-unloading", "--report", handoffPath,
  "--receipts", join(inputDir, "unloading.json"), "--at", "80", "--out", unloadingAuditPath,
]));
writeFileSync(join(outDir, "unloading-audit.stdout.json"), JSON.stringify(unloadingOut, null, 2) + "\n");

const unloadingVerify = run("verify-unloading", [
  "verify-unloading", "--report", handoffPath,
  "--receipts", join(inputDir, "unloading.json"), "--out", unloadingAuditPath,
]);
writeFileSync(join(outDir, "verify-unloading.stdout.json"), unloadingVerify + "\n");

// 4) 取回两馆物件在原始袋档案中的确切字节区间与 Base64。
for (const [book, object, file] of [
  ["BookNorth", "OBJ-2041", "trace-north.json"],
  ["BookSouth", "OBJ-2042", "trace-south.json"],
]) {
  const traced = run("trace", [
    "trace", "--report", handoffPath, "--inventory", join(inputDir, "inventory.json"),
    "--book", book, "--object", object,
  ]);
  writeFileSync(join(outDir, file), traced + "\n");
}

const report = issueOut.report;
const summary = {
  scenario: "pq-20261211-001-004",
  handoffChecksum,
  verify: JSON.parse(verifyOut),
  dispositions: report.checked.map(row => ({
    book: row.book, lender: row.lender, state: row.state,
    items: row.items.map(i => [i.object, i.state]),
    crates: row.crates.map(c => ({ label: c.crate, total: c.total, inspection: c.inspection })),
  })),
  faults: report.faults,
  schedule: report.schedule.map(s => ({ book: s.book, state: s.state, chosen: s.chosen ?? null })),
  unloading: unloadingOut.audit.confirmed.map(c => ({ ...c })),
  ignored: unloadingOut.audit.ignored,
  unloadingVerify: JSON.parse(unloadingVerify),
};
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
