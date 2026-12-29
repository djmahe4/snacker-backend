// node tests/test_products.js   (no network, no Firebase credentials needed)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../firebase/products.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "products-"));
async function go(...argv) {
  await new Promise((r) => setTimeout(r, 5)); // backup names are per millisecond and never overwritten
  const products = {
    a: { name: "Lays", position: "A1", price: 10, stock: 2 },
    b: { name: " lays ", position: "a1", price: 10, stock: 5 },
    c: { name: "Lays", position: "B2", price: 10, stock: 1 },
    d: { name: "Coke", position: "B3", price: 40, stock: 3 },
    e: { position: "C1" },
    f: { position: "C1" },
  };
  const docs = (o) => ({ docs: Object.entries(o).map(([id, v]) => ({ id, data: () => v })) });
  const orders = { o1: { products: [{ productId: "a" }] } };
  const firestore = {
    collection: (n) => ({
      get: async () => docs(products),
      doc: (id) => id,
      where: () => ({ get: async () => docs(n === "orders" ? orders : {}) }),
    }),
    batch: () => {
      const ids = [];
      return { delete: (id) => ids.push(id), commit: async () => ids.forEach((id) => delete products[id]) };
    },
  };
  const out = [];
  let error = "";
  try { await run(firestore, argv, dir, (l) => out.push(l)); } catch (e) { error = e.message; }
  return { left: Object.keys(products).join(""), out: out.join("\n"), error };
}
try {
  let r = await go();
  assert.match(r.out, /6 product\(s\), 3 sharing a name/);
  r = await go("delete", "LAYS");
  assert.equal(r.left, "abcdef", "preview must not delete");
  assert.match(r.out, /1 paid order/);
  assert.match(r.out, /3 product\(s\) would be deleted/);
  assert.equal(fs.readdirSync(dir).length, 0);
  assert.equal((await go("delete", "LAYS", "--apply")).left, "def");
  const saved = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8"));
  assert.deepEqual(saved.map((p) => p.id).sort(), ["a", "b", "c"]);
  assert.equal((await go("delete", "b3", "a", "--apply")).left, "bcef");
  r = await go("dedupe", "--apply");
  assert.equal(r.left, "bcdef", "keeps most stock; other slots and unnamed products untouched");
  assert.match(r.out, /SKIP/);
  assert.equal((await go("dedupe", "--any-slot", "--apply")).left, "bdef");
  for (const bad of [["delete", "--apply"], ["delete", "", "--apply"], ["delete", "Lays", "Pepsi", "--apply"], ["delete", "Lays", "--aply"], ["wipe", "--apply"], ["dedupe", "Lays", "--apply"]]) {
    r = await go(...bad);
    assert.ok(r.error, bad.join(" "));
    assert.equal(r.left, "abcdef", bad.join(" "));
  }
  console.log("products: all checks passed");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
