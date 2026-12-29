import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Read-only report for one day (India time, midnight to midnight):
 *   - snack orders dispensed        (Firestore `orders`, status "completed", by completedAt)
 *   - wallet top-ups credited       (Firestore `payments`, by timeStamp)
 *   - payments confirmed by YouPI-PG (its SQLite file, when found on this machine),
 *     with the customer's name and phone, flagging any that never reached a wallet
 *
 * The output contains customers' personal details: do not post it publicly.
 *
 *   node firebase/daily-report.js               today
 *   node firebase/daily-report.js 2026-12-29    a specific day
 *
 * YouPI-PG database: ../youpi-pg/data/youpi_pg.sqlite, or set YOUPI_DB_PATH.
 */
const TZ = "Asia/Kolkata";
const PAID = ["SUCCESS", "OBSERVED_SUCCESS", "RECONCILED"];

export function dayRange(day) {
  const start = new Date(`${day}T00:00:00+05:30`);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    !Number.isNaN(start.getTime()) &&
    start.toLocaleDateString("en-CA", { timeZone: TZ }) === day;
  if (!valid) throw new Error(`Invalid date '${day}'. Use YYYY-MM-DD.`);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

/** Payments the gateway confirmed in the range. `dbPath` is opened read-only. */
export async function gatewayPayments(dbPath, { start, end }) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT s.order_id AS orderId, s.amount_paise AS paise, s.status, s.completed_at AS at,
                c.name AS name, c.mobile_number AS phone
           FROM payment_sessions s LEFT JOIN customers c ON c.id = s.customer_id
          WHERE s.status IN (${PAID.map(() => "?").join(",")}) AND s.completed_at >= ? AND s.completed_at < ?
          ORDER BY s.completed_at`,
      )
      .all(...PAID, start.toISOString(), end.toISOString());
  } finally {
    db.close();
  }
}

export async function report(firestore, day, dbPath, print = console.log) {
  const range = dayRange(day);
  const between = (name, field) =>
    firestore
      .collection(name)
      .where(field, ">=", range.start)
      .where(field, "<", range.end)
      .orderBy(field)
      .get();
  const time = (d) => d.toLocaleTimeString("en-GB", { timeZone: TZ });
  const sum = (rows, amount) => rows.reduce((total, r) => total + amount(r), 0).toFixed(2);

  const [orderSnap, paymentSnap] = await Promise.all([
    between("orders", "completedAt"),
    between("payments", "timeStamp"),
  ]);

  const orders = orderSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((o) => o.status === "completed");
  const topups = paymentSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  // Snacker account names. Firestore holds no phone numbers; those come from YouPI-PG below.
  const userIds = [...new Set([...orders, ...topups].map((r) => r.userId).filter(Boolean))];
  const users = userIds.length
    ? await firestore.getAll(...userIds.map((id) => firestore.collection("users").doc(id)))
    : [];
  const names = new Map(users.filter((d) => d.exists).map((d) => [d.id, d.data().name]));
  const nameOf = (r) => names.get(r.userId) || "(no name)";

  print(`\n== Snack orders completed on ${day}: ${orders.length}, ${sum(orders, (o) => Number(o.amount) || 0)} points`);
  for (const o of orders) {
    const items = (o.products || []).map((p) => `${p.count ?? 1}x ${p.name}`).join(", ");
    print(`  ${time(o.completedAt.toDate())}  ${o.id}  ${o.amount}  ${nameOf(o)}  ${items}`);
  }

  print(`\n== Wallet top-ups credited: ${topups.length}, Rs ${sum(topups, (p) => Number(p.amount) || 0)}`);
  for (const p of topups) print(`  ${time(p.timeStamp.toDate())}  ${p.id}  ${p.amount}  ${nameOf(p)}  UTR ${p.utr || "-"}`);

  if (!fs.existsSync(dbPath)) {
    print(`\n== YouPI-PG: skipped, no database at ${dbPath}`);
    return;
  }
  const paid = await gatewayPayments(dbPath, range);
  // Look credits up by order ID, not date: a payment just before midnight is credited just after it.
  const refs = [...new Set(paid.map((p) => p.orderId))].map((id) => firestore.collection("payments").doc(id));
  const credited = new Set((refs.length ? await firestore.getAll(...refs) : []).filter((d) => d.exists).map((d) => d.id));
  print(`\n== YouPI-PG payments confirmed: ${paid.length}, Rs ${sum(paid, (p) => p.paise / 100)}`);
  for (const p of paid) {
    const flag = credited.has(p.orderId) ? "" : "  <-- NOT CREDITED to a wallet";
    print(`  ${time(new Date(p.at))}  ${p.orderId}  ${(p.paise / 100).toFixed(2)}  ${p.name || "(no name)"}  ${p.phone || "(no phone)"}  ${p.status}${flag}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const day = process.argv[2] || new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    dayRange(day); // reject a bad date before connecting
    const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const dbPath = process.env.YOUPI_DB_PATH || path.join(repo, "..", "youpi-pg", "data", "youpi_pg.sqlite");
    const { adminDb } = await import("./admin.js");
    await report(adminDb, day, dbPath);
    process.exit(0);
  } catch (e) {
    console.error("Report failed:", e.message);
    process.exit(1);
  }
}
