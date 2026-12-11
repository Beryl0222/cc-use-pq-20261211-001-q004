import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { issue, preview, trace, verify, type Inputs } from "../src/dispatch/archive.js";
import { issueUnloading, unloading, verifyUnloading } from "../src/custody/unloading.js";
import { contents } from "../src/wire/book.js";
import { encodeFrame, hash } from "../src/wire/frame.js";

// pq-20261211-001-004: two lending museums whose label printers emit the same
// box label (CRATE-07), with near-identical object numbers (OBJ-2041/OBJ-2042).
// Two mixed record bags arrive; one bag is incomplete; the other paperwork carries
// one independent receipt valid for only one museum.

interface PieceRow {
  type: "piece";
  number: number;
  object: string;
  crate: string;
  seal: string;
  mass: number;
  condition: "clear" | "review";
  note: string;
}

function piece(object: string, seal: string, number: number, mass: number): PieceRow {
  return { type: "piece", number, object, crate: "CRATE-07", seal, mass,
    condition: "clear", note: "跨馆同标场景记录 " + object };
}

function sealedBook(book: string, lender: string, received: number, entries: PieceRow[]) {
  const proof = contents(entries.map(entry => hash(JSON.stringify(entry))));
  const file = Buffer.concat([
    encodeFrame({ type: "open", book, lender, received }),
    ...entries.map(encodeFrame),
    encodeFrame({ type: "close", count: entries.length, contents: proof }),
  ]);
  return { proof, file };
}

interface World {
  root: string;
  path: (name: string) => string;
  json: (name: string, data: unknown) => Promise<void>;
  inputs: Inputs;
  north: ReturnType<typeof sealedBook>;
  south: ReturnType<typeof sealedBook>;
  bagOne: Buffer;
  bagTwo: Buffer;
}

async function makeWorld(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "pq-scenario-"));
  const path = (name: string) => join(root, name);
  const json = async (name: string, data: unknown) =>
    writeFile(path(name), JSON.stringify(data, null, 2) + "\n");

  const north = sealedBook("BookNorth", "NorthHall", 16, [
    piece("OBJ-2041", "SEAL-N7", 1, 500),
    piece("OBJ-2044", "SEAL-N7", 2, 500),
  ]);
  const south = sealedBook("BookSouth", "SouthHall", 23, [
    piece("OBJ-2042", "SEAL-S7", 1, 480),
  ]);

  // Bag one is the incomplete bag: a complete North book mixed with a South book
  // whose closure digest is wrong, so the South records can never close.
  const brokenSouthFrames = Buffer.concat([
    encodeFrame({ type: "open", book: "BookSouth", lender: "SouthHall", received: 18 }),
    encodeFrame(piece("OBJ-2042", "SEAL-S7", 1, 480)),
    encodeFrame({ type: "close", count: 1, contents: "a".repeat(64) }),
  ]);
  const bagOne = Buffer.concat([north.file, brokenSouthFrames]);
  // Bag two is the other bag: the properly closed South book arrives there.
  const bagTwo = south.file;

  await writeFile(path("bag-one.bin"), bagOne);
  await writeFile(path("bag-two.bin"), bagTwo);
  await json("inventory.json", { streams: [
    { source: "BagOne", file: "bag-one.bin" },
    { source: "BagTwo", file: "bag-two.bin" },
  ] });
  await json("catalog.json", {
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
    // The two tools print the identical label CRATE-07; owner-scoped identity
    // keeps the two physical crates, seals and capacities apart.
    crates: [
      { crate: "CRATE-07", seal: "SEAL-N7", owner: "NorthHall", capacity: 1200 },
      { crate: "CRATE-07", seal: "SEAL-S7", owner: "SouthHall", capacity: 900 },
    ],
    facilities: [
      { owner: "Atrium", bay: "BayNorth", maximumMass: 2000, windows: [{ from: 40, to: 130 }] },
      { owner: "Atrium", bay: "BaySouth", maximumMass: 700, windows: [{ from: 40, to: 130 }] },
    ],
  });
  await json("plan.json", { requests: [
    { id: "ReqNorth", book: "BookNorth", handling: "reserved", options: [
      { bay: "BayNorth", from: 50, to: 62 } ] },
    { id: "ReqSouth", book: "BookSouth", handling: "ordinary", options: [
      { bay: "BaySouth", from: 58, to: 70 } ] },
  ], unavailable: [] });

  const inputs: Inputs = { catalog: path("catalog.json"), receipts: path("receipts.json"),
    inventory: path("inventory.json"), plan: path("plan.json"), width: 128 };
  return { root, path, json, inputs, north, south, bagOne, bagTwo };
}

test("two same printed labels stay owned by their museums and the incomplete bag stays pending", async t => {
  const w = await makeWorld();
  t.after(() => rm(w.root, { recursive: true, force: true }));

  // The only valid independent receipt applies to North's exact sealed book.
  // The second row is the borrowed same-number receipt from South's label world:
  // it names North's book/label but carries South's seal and contents proof.
  await w.json("receipts.json", { receipts: [
    { receipt: "RcpNorthValid", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-N7", proof: w.north.proof, minute: 30, state: "confirmed" },
    { receipt: "RcpBorrowedSouthNumber", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-S7", proof: w.south.proof, minute: 31, state: "confirmed" },
  ] });

  const view = await preview(w.inputs, 40);
  const north = view.checked.find(row => row.book === "BookNorth")!;
  const south = view.checked.find(row => row.book === "BookSouth")!;

  // Identical label accepted because crate identity is (lender, label).
  assert.equal(north.state, "ready");
  assert.deepEqual(north.items.map(row => [row.object, row.state]), [
    ["OBJ-2041", "accepted"], ["OBJ-2044", "accepted"],
  ]);
  assert.deepEqual(north.crates, [{ crate: "CRATE-07", total: 1000,
    inspection: { state: "confirmed", witness: ["RcpNorthValid"] } }]);

  // South's complete book in bag two is checked against SOUTH's seal/capacity,
  // never North's same-label crate; without its own receipt it stays held.
  assert.equal(south.state, "receipts_held");
  assert.deepEqual(south.items.map(row => [row.object, row.state]), [["OBJ-2042", "accepted"]]);
  assert.deepEqual(south.crates, [{ crate: "CRATE-07", total: 480,
    inspection: { state: "missing", witness: [] } }]);

  // The incomplete bag's failed closure is preserved as an exact-range fault.
  assert.equal(view.faults.length, 1);
  assert.equal(view.faults[0].reason, "book count or digest not verified");
  assert.equal(view.faults[0].span.source, "BagOne");
  assert.deepEqual(view.other, []);

  // Only the identifiable North delivery reaches a bay; South stays 待核.
  const northPlan = view.schedule.find(row => row.book === "BookNorth")!;
  const southPlan = view.schedule.find(row => row.book === "BookSouth")!;
  assert.equal(northPlan.state, "scheduled");
  assert.deepEqual(northPlan.chosen, { bay: "BayNorth", from: 50, to: 62 });
  assert.equal(southPlan.state, "not_ready");
  assert.equal(southPlan.chosen, undefined);

  // Signed report is reproducible with a different block size and refuses overwrite.
  const report = w.path("handoff.json");
  const issued = await issue({ ...w.inputs, width: 1 }, 40, report);
  assert.equal((await verify({ ...w.inputs, width: 65_536 }, report)).checksum, issued.checksum);
  await assert.rejects(() => issue(w.inputs, 40, report), /EEXIST/);

  // Dock scan: one scan of North's exact box binds proof and measured mass.
  // The borrowed other-museum same-number receipt and wrong-mass/south scans fail.
  await w.json("unloading.json", { format: "loan-unloading/1", handoff: issued.checksum, receipts: [
    { receipt: "ScanNorthOk", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
      proof: w.north.proof, minute: 55, mass: 1000, result: "unloaded" },
    { receipt: "ScanBorrowedSameNumber", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
      proof: w.south.proof, minute: 56, mass: 480, result: "unloaded" },
    { receipt: "ScanWrongMass", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
      proof: w.north.proof, minute: 57, mass: 480, result: "unloaded" },
    { receipt: "ScanSouthPending", book: "BookSouth", crate: "CRATE-07", bay: "BaySouth", receiver: "Atrium",
      proof: w.south.proof, minute: 59, mass: 480, result: "unloaded" },
  ] });
  const audit = w.path("unloading-audit.json");
  const done = await issueUnloading(report, w.path("unloading.json"), 80, audit);
  assert.deepEqual(done.audit.confirmed, [{
    book: "BookNorth", crate: "CRATE-07", receivingBay: "BayNorth",
    state: "unloaded", receipt: "ScanNorthOk", reportedMass: 1000,
  }]);
  assert.deepEqual(done.audit.ignored.map(row => [row.receipt, row.reason]), [
    ["ScanBorrowedSameNumber", "wrong_book_proof"],
    ["ScanSouthPending", "no_scheduled_handoff"],
    ["ScanWrongMass", "mass_mismatch"],
  ]);
  assert.equal((await verifyUnloading(report, w.path("unloading.json"), audit)).verified, true);

  // trace returns the exact original frame bytes of each museum's object,
  // from the exact bag/source and byte interval recorded in the report.
  const northEvidence = await trace(report, w.inputs.inventory, "BookNorth", "OBJ-2041");
  assert.equal(northEvidence.span.source, "BagOne");
  assert.ok(Buffer.from(northEvidence.originalBase64, "base64")
    .equals(w.bagOne.subarray(northEvidence.span.start, northEvidence.span.end)));
  const southEvidence = await trace(report, w.inputs.inventory, "BookSouth", "OBJ-2042");
  assert.equal(southEvidence.span.source, "BagTwo");
  assert.ok(Buffer.from(southEvidence.originalBase64, "base64")
    .equals(w.bagTwo.subarray(southEvidence.span.start, southEvidence.span.end)));
});

test("both museums released: the shared label confirms each exact box independently", async t => {
  const w = await makeWorld();
  t.after(() => rm(w.root, { recursive: true, force: true }));

  await w.json("receipts.json", { receipts: [
    { receipt: "RcpNorthValid", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-N7", proof: w.north.proof, minute: 30, state: "confirmed" },
    { receipt: "RcpSouthValid", book: "BookSouth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-S7", proof: w.south.proof, minute: 30, state: "confirmed" },
    // A receipt borrowed across the shared label still cannot confirm North.
    { receipt: "RcpCrossLabel", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-S7", proof: w.south.proof, minute: 32, state: "confirmed" },
  ] });

  const view = await preview(w.inputs, 40);
  const north = view.checked.find(row => row.book === "BookNorth")!;
  const south = view.checked.find(row => row.book === "BookSouth")!;
  assert.equal(north.state, "ready");
  assert.equal(south.state, "ready");
  assert.deepEqual(north.crates[0].inspection, { state: "confirmed", witness: ["RcpNorthValid"] });
  assert.deepEqual(south.crates[0].inspection, { state: "confirmed", witness: ["RcpSouthValid"] });
  assert.deepEqual(view.schedule.map(row => [row.book, row.state, row.chosen?.bay]), [
    ["BookNorth", "scheduled", "BayNorth"],
    ["BookSouth", "scheduled", "BaySouth"],
  ]);

  const report = w.path("handoff.json");
  const issued = await issue(w.inputs, 40, report);
  await w.json("unloading.json", { format: "loan-unloading/1", handoff: issued.checksum, receipts: [
    { receipt: "ScanNorthOk", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
      proof: w.north.proof, minute: 55, mass: 1000, result: "unloaded" },
    { receipt: "ScanSouthOk", book: "BookSouth", crate: "CRATE-07", bay: "BaySouth", receiver: "Atrium",
      proof: w.south.proof, minute: 60, mass: 480, result: "unloaded" },
    { receipt: "ScanCrossProof", book: "BookSouth", crate: "CRATE-07", bay: "BaySouth", receiver: "Atrium",
      proof: w.north.proof, minute: 61, mass: 1000, result: "unloaded" },
  ] });
  const audit = w.path("unloading-audit.json");
  const done = await issueUnloading(report, w.path("unloading.json"), 80, audit);
  // Same label, two books: both exact boxes unload under their own keys.
  assert.deepEqual(done.audit.confirmed.map(row => [row.book, row.crate, row.state, row.receipt]), [
    ["BookNorth", "CRATE-07", "unloaded", "ScanNorthOk"],
    ["BookSouth", "CRATE-07", "unloaded", "ScanSouthOk"],
  ]);
  assert.deepEqual(done.audit.ignored.map(row => [row.receipt, row.reason]), [
    ["ScanCrossProof", "wrong_book_proof"],
  ]);
  assert.equal((await verifyUnloading(report, w.path("unloading.json"), audit)).verified, true);
});

test("the only copy of a same-label museum sits in the incomplete bag and stays unreceived", async t => {
  const w = await makeWorld();
  t.after(() => rm(w.root, { recursive: true, force: true }));

  // Drop bag two's South book: the damaged South fragment in BagOne is the only
  // South evidence, and it never closes. Bag two becomes an empty channel file.
  await writeFile(w.path("bag-two.bin"), Buffer.alloc(0));
  await w.json("inventory.json", { streams: [
    { source: "BagOne", file: "bag-one.bin" },
    { source: "BagTwo", file: "bag-two.bin" },
  ] });
  await w.json("receipts.json", { receipts: [
    { receipt: "RcpNorthValid", book: "BookNorth", crate: "CRATE-07", museum: "Atrium",
      seal: "SEAL-N7", proof: w.north.proof, minute: 30, state: "confirmed" },
  ] });

  const view = await preview(w.inputs, 40);
  const north = view.checked.find(row => row.book === "BookNorth")!;
  const south = view.checked.find(row => row.book === "BookSouth")!;
  assert.equal(north.state, "ready");
  assert.equal(north.crates[0].inspection.state, "confirmed");
  // No verifiable South book means the shared label cannot be attributed: the
  // South delivery stays 待核 with no items, crates or bay.
  assert.equal(south.state, "not_received");
  assert.deepEqual(south.items, []);
  assert.deepEqual(south.crates, []);
  assert.equal(view.faults.length, 1);
  const southPlan = view.schedule.find(row => row.book === "BookSouth")!;
  assert.equal(southPlan.state, "not_ready");
  assert.equal(southPlan.chosen, undefined);

  const report = w.path("handoff.json");
  const issued = await issue(w.inputs, 40, report);
  await w.json("unloading.json", { format: "loan-unloading/1", handoff: issued.checksum, receipts: [
    { receipt: "ScanNorthOk", book: "BookNorth", crate: "CRATE-07", bay: "BayNorth", receiver: "Atrium",
      proof: w.north.proof, minute: 55, mass: 1000, result: "unloaded" },
    // A same-number CRATE-07 scan for the unattributed South museum has no
    // scheduled handoff and therefore cannot pass at the dock.
    { receipt: "ScanSouthSameLabel", book: "BookSouth", crate: "CRATE-07", bay: "BaySouth", receiver: "Atrium",
      proof: w.south.proof, minute: 59, mass: 480, result: "unloaded" },
  ] });
  const audit = await unloading(report, w.path("unloading.json"), 80);
  assert.deepEqual(audit.confirmed.map(row => [row.book, row.state]), [["BookNorth", "unloaded"]]);
  assert.deepEqual(audit.ignored.map(row => [row.receipt, row.reason]), [
    ["ScanSouthSameLabel", "no_scheduled_handoff"],
  ]);
});
