# pq-20261211-001-004 跨馆同标交接场景

本目录是任务叙述的可复现实例，由 `scripts/pq-scenario.mjs` 生成并通过正式 CLI
走完全流程。体检回归在 `tests/pq-scenario.test.ts`（`npm test` 会一并运行）。

## 场景设定（均为虚构）

- 两个出借馆 `NorthHall`（北馆）与 `SouthHall`（南馆）都把运输箱标打印成
  `CRATE-07`；这是两枚不同的实物箱，封条分别为 `SEAL-N7`、`SEAL-S7`，
  容量分别为 1200 / 900。
- 目录中的物件编号近似：北馆册 `BookNorth` 含 `OBJ-2041`(500g)、`OBJ-2044`(500g)，
  南馆册 `BookSouth` 含 `OBJ-2042`(480g)；接收馆均为 `Atrium`。
- 两袋混放收件记录（`inputs/inventory.json` 登记为两个渠道流）：
  - `bag-one.bin`（袋一，未收完整）：北馆完整册 + 南馆 `close` 摘要错误的残册，
    读取后留下 `book count or digest not verified` 故障区间。
  - `bag-two.bin`（袋二）：南馆完整封册。
- `inputs/receipts.json` 中只有一条有效独立回执 `RcpNorthValid`，精确绑定北馆
  `BookNorth / CRATE-07 / SEAL-N7 / 北册摘要`；另含一条冒认的
  `RcpBorrowedSouthNumber`（同标签但封条与摘要属于南馆），不会命中。
- `inputs/plan.json`：北馆候选库位 `BayNorth [50,62)`，南馆 `BaySouth [58,70)`。

## 运行

```sh
npm run pq-demo        # 构建 + 重新生成 inputs/ 与 out/，并打印 out/summary.json
```

也可以手工逐条运行 CLI，参数与 `scripts/pq-scenario.mjs` 相同。正式报告由
`writeOnce` 一次性签出，重复签同名文件会得到 `EEXIST`。

## 核验结论（本次运行）

- `preview --at 40`：
  - `BookNorth / NorthHall` = `ready`，两件均 `accepted`，`CRATE-07` 合计 1000g，
    回执检查 `confirmed`，证人仅 `["RcpNorthValid"]`；排班 `scheduled` 到
    `BayNorth 50..62`。
  - `BookSouth / SouthHall` = `receipts_held`：`OBJ-2042` 按南馆自己的
    `SEAL-S7` 与容量核对通过（证明同标签未串馆），但没有适用于它的独立回执，
    箱检 `missing`；排班 `not_ready`，不占库位，继续待核。
  - `faults` 记录袋一南馆残册的精确字节区间
    `BagOne 741..850`（以实际生成字节为准）。
- `issue --width 1` 与 `verify --width 8192` 得到同一 checksum，证明允许任意块宽重放。
- 卸货（`--at 80`）：
  - `ScanNorthOk`（北馆确切摘要、1000g、槽内 55 分、BayNorth）→
    `BookNorth/CRATE-07 = unloaded`。
  - `ScanBorrowedSameNumber`（借用南馆摘要的同号扫描）→ 忽略 `wrong_book_proof`。
  - `ScanWrongMass`（摘要对但质量 480≠1000）→ 忽略 `mass_mismatch`。
  - `ScanSouthPending`（南馆尚未放行、无预约槽）→ 忽略 `no_scheduled_handoff`。
  - `issue-unloading` 签出 `out/unloading-audit.json`，`verify-unloading` 通过。
- `trace` 对 `BookNorth/OBJ-2041` 与 `BookSouth/OBJ-2042` 取回的 Base64 与
  各自袋文件中登记区间的原始帧字节逐字节相同（含长度头与末尾换行）。

## 目录

- `inputs/`：目录、回执、计划、渠道清单与两袋原始帧档案（脚本重新生成）。
- `out/handoff.json`：一次性接收核验报告信封（`{report, checksum}`）。
- `out/unloading-audit.json`：一次性卸货审计信封。
- `out/trace-north.json`、`out/trace-south.json`：原字节区间与 Base64 证据。
- `out/summary.json`：上述结论的汇总。
