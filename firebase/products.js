import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * View and delete snacks/drinks in the Firestore `products` collection.
 *
 *   node firebase/products.js                        list everything, marking same-named products
 *   node firebase/products.js delete "Lays"          every product with this name, slot or ID
 *   node firebase/products.js delete A1 coca-cola    several at once
 *   node firebase/products.js dedupe                 same name AND same slot: keep one of each
 *   node firebase/products.js dedupe --any-slot      same name in any slot: keep one of each
 *
 * delete and dedupe only preview until you add --apply. Deleted products are first saved to
 * firebase/deleted-products-<time>.json. dedupe keeps the copy with the most stock.
 * To empty shelves without deleting, use clear-stock.js.
 */
const norm = (v) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const line = (p) => `[${p.position ?? "?"}] ${p.name ?? "(no name)"}  Rs ${p.price ?? "?"}  stock ${p.stock ?? "?"}  ${p.category ?? "-"}  id=${p.id}`;

/** Products matching any term by exact name, slot or ID (case-insensitive), plus terms that matched nothing. */
export function select(products, terms) {
  const hit = (p, t) => [p.name, p.position, p.id].some((v) => norm(v) === norm(t));
  return {
    chosen: products.filter((p) => terms.some((t) => hit(p, t))),
    missing: terms.filter((t) => !products.some((p) => hit(p, t))),
  };
}

/** Groups of 2+ products with the same name (and slot, unless anySlot). First in each group is kept. */
export function duplicateGroups(products, anySlot) {
  const groups = new Map();
  for (const p of products) {
    if (!norm(p.name)) continue;
    const key = JSON.stringify([norm(p.name), anySlot ? "" : norm(p.position)]);
    groups.set(key, [...(groups.get(key) || []), p]);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => g.sort((a, b) => (Number(b.stock) || 0) - (Number(a.stock) || 0) || a.id.localeCompare(b.id)));
}

export async function run(firestore, argv, backupDir, print = console.log) {
  const flags = argv.filter((a) => a.startsWith("--"));
  const [command = "list", ...terms] = argv.filter((a) => !a.startsWith("--"));
  const allowed = { list: [], delete: ["--apply"], dedupe: ["--apply", "--any-slot"] }[command];
  if (!allowed) throw new Error(`Unknown command '${command}'. Use list, delete or dedupe.`);
  const badFlag = flags.find((f) => !allowed.includes(f));
  if (badFlag) throw new Error(`Unknown option '${badFlag}' for ${command}.`);
  if (command === "delete" ? !terms.length || terms.some((t) => !norm(t)) : terms.length) {
    throw new Error(command === "delete" ? "Say what to delete: a name, slot or ID." : `${command} takes no names.`);
  }

  const snapshot = await firestore.collection("products").get();
  const products = snapshot.docs
    .map((d) => ({ ...d.data(), id: d.id }))
    .sort((a, b) => norm(a.position).localeCompare(norm(b.position)) || norm(a.name).localeCompare(norm(b.name)));

  if (command === "list") {
    const repeated = new Set(duplicateGroups(products, true).flat().map((p) => p.id));
    for (const p of products) print(`  ${line(p)}${repeated.has(p.id) ? "  <-- same name as another" : ""}`);
    print(`\n${products.length} product(s), ${repeated.size} sharing a name.`);
    return;
  }

  let doomed;
  if (command === "delete") {
    const { chosen, missing } = select(products, terms);
    if (missing.length) throw new Error(`No product matches: ${missing.join(", ")}. Nothing deleted.`);
    doomed = chosen;
  } else {
    const groups = duplicateGroups(products, flags.includes("--any-slot"));
    for (const [keep] of groups) print(`  KEEP    ${line(keep)}`);
    doomed = groups.flatMap((g) => g.slice(1));
    if (!flags.includes("--any-slot")) {
      const left = products.filter((p) => !doomed.includes(p));
      for (const g of duplicateGroups(left, true)) {
        print(`  SKIP    ${g[0].name}: also in slots ${g.map((p) => p.position ?? "?").join(", ")} (--any-slot to include)`);
      }
    }
  }
  for (const p of doomed) print(`  DELETE  ${line(p)}`);
  if (!doomed.length) return print("\nNothing to delete.");

  // Paid, uncollected orders still vend (they carry their own slot), but a jam could not restock.
  const ids = new Set(doomed.map((p) => p.id));
  const pending = await firestore.collection("orders").where("status", "==", "pending").get();
  const waiting = pending.docs.filter((d) => (d.data().products || []).some((i) => ids.has(i.productId))).length;
  if (waiting) print(`\nWarning: ${waiting} paid order(s) not collected yet include these. Keep those snacks in the machine.`);

  if (!flags.includes("--apply")) {
    return print(`\nPreview only: ${doomed.length} product(s) would be deleted. Add --apply to delete.`);
  }

  const backup = path.join(backupDir, `deleted-products-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(backup, JSON.stringify(doomed, null, 2), { flag: "wx" });
  for (let i = 0; i < doomed.length; i += 400) {
    const batch = firestore.batch(); // at most 500 writes each
    for (const p of doomed.slice(i, i + 400)) batch.delete(firestore.collection("products").doc(p.id));
    await batch.commit();
  }
  print(`\nDeleted ${doomed.length} product(s). Copy saved to ${backup}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { adminDb } = await import("./admin.js");
    await run(adminDb, process.argv.slice(2), path.dirname(fileURLToPath(import.meta.url)));
    process.exit(0);
  } catch (e) {
    console.error("Failed:", e.message);
    process.exit(1);
  }
}
