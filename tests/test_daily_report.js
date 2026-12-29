// node tests/test_daily_report.js   (no network, no Firebase credentials needed)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dayRange, report } from "../firebase/daily-report.js";

const ts = (iso) => ({ toDate: () => new Date(iso) });
const data = {
  orders: {
    first: { userId: "u1", status: "completed", amount: 20, products: [{ name: "Chips", count: 2 }], completedAt: ts("2026-12-28T18:30:00Z") },
    last: { status: "completed", amount: 10, products: [{ name: "Bar", count: 1 }], completedAt: ts("2026-12-29T18:29:59Z") },
    dayBefore: { status: "completed", amount: 99, completedAt: ts("2026-12-28T18:29:59Z") },
    dayAfter: { status: "completed", amount: 99, completedAt: ts("2026-12-29T18:30:00Z") },
    pending: { status: "pending", amount: 99 },
  },
  users: { u1: { name: "Asha" } },
  payments: {
    "WAL-ok": { userId: "u1", amount: 20, utr: "1", timeStamp: ts("2026-12-29T06:15:33Z") },
    "WAL-midnight": { amount: 5, utr: "2", timeStamp: ts("2026-12-29T18:30:05Z") }, // credited after midnight
  },
};
const collection = (name) => {
  const query = (filters) => ({
    where: (f, op, v) => query([...filters, [f, op, v]]),
    orderBy: () => query(filters),
    doc: (id) => ({ id, exists: id in data[name], data: () => data[name][id] }),
    get: async () => ({
      docs: Object.entries(data[name])
        .filter(([, d]) => filters.every(([f, op, v]) => d[f] && (op === ">=" ? d[f].toDate() >= v : d[f].toDate() < v)))
        .map(([id, d]) => ({ id, data: () => d })),
    }),
  });
  return query([]);
};
const firestore = { collection, getAll: async (...refs) => refs };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daily-report-"));
try {
  const file = path.join(dir, "g.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE customers (id TEXT, name TEXT, mobile_number TEXT); INSERT INTO customers VALUES ('c1', 'Asha K', '9000000001'); CREATE TABLE payment_sessions (order_id TEXT, amount_paise INTEGER, status TEXT, completed_at TEXT, customer_id TEXT)");
  const add = db.prepare("INSERT INTO payment_sessions VALUES (?, ?, ?, ?, ?)");
  add.run("WAL-ok", 2000, "OBSERVED_SUCCESS", "2026-12-29T06:15:31.000Z", "c1");
  add.run("WAL-midnight", 500, "OBSERVED_SUCCESS", "2026-12-29T18:29:58.000Z", null);
  add.run("WAL-lost", 1000, "OBSERVED_SUCCESS", "2026-12-29T07:00:00.000Z", null);
  add.run("WAL-failed", 9900, "FAILED", "2026-12-29T07:00:00.000Z", null);
  db.close();

  const lines = [];
  await report(firestore, "2026-12-29", file, (l) => lines.push(l));
  const out = lines.join("\n");
  assert.match(out, /completed on 2026-12-29: 2, 30\.00 points/);
  assert.match(out, /00:00:00 {2}first {2}20 {2}Asha {2}2x Chips/);
  assert.match(out, /WAL-ok {2}20 {2}Asha {2}UTR 1/);
  assert.match(out, /WAL-ok {2}20\.00 {2}Asha K {2}9000000001 {2}OBSERVED_SUCCESS/);
  assert.match(out, /WAL-midnight {2}5\.00 {2}\(no name\) {2}\(no phone\)/);
  assert.match(out, /top-ups credited: 1, Rs 20\.00/);
  assert.match(out, /payments confirmed: 3, Rs 35\.00/);
  assert.match(out, /WAL-lost.*NOT CREDITED/);
  assert.equal(out.match(/NOT CREDITED/g).length, 1);
  assert.doesNotMatch(out, /WAL-failed|dayBefore|dayAfter/);

  const skipped = [];
  await report(firestore, "2026-12-29", path.join(dir, "none"), (l) => skipped.push(l));
  assert.match(skipped.join("\n"), /YouPI-PG: skipped/);
  for (const bad of ["29-12-2026", "2026-02-30", "junk"]) assert.throws(() => dayRange(bad), /Invalid date/);
  console.log("daily-report: all checks passed");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
