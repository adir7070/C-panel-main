/**
 * cpanel-products.service — the price list everything in the panel is sold
 * from.
 *
 * Collection: cpanel_products
 *
 * Since 2026-11-22 the catalog is the 64 services of the Dashen sales kit
 * (kind "service", seeded from service-catalog.data.js); since 2026-12-02 it
 * also holds the 2 monthly packages (kind "service", category "packages",
 * isPackage). The old Iconiq-era kinds (item / prebuilt / social / coins)
 * were deleted at the user's request and are no longer seeded; listAll()
 * still returns their (now empty) groups so old readers keep working.
 *
 * Service document:
 *   { _id, key, kind: "service", active, sortOrder, createdAt, updatedAt,
 *     name, description, category, categoryName, categoryOrder,
 *     role: "core"|"addon", billing: "setup"|"monthly", onDemand, price,
 *     keywords }
 * A package adds { isPackage: true, includes: [{ key, qty }],
 *   features: [{ name, detail }] }; listAll() adds its separateValue.
 */
const { getDB } = require("../config/db");

const COL = "cpanel_products";
const col = () => getDB().collection(COL);

/* ── Defaults — the sales-kit services, inserted when missing ───────── */

const { CATEGORIES, SERVICES, PACKAGES, PACKAGE_MIN_MARKUP, CATALOG_UPDATES } = require("./service-catalog.data");
const CATEGORY_BY_KEY = Object.fromEntries(CATEGORIES.map(c => [c.key, c]));

const DEFAULT_SERVICES = [...PACKAGES, ...SERVICES].map((svc, i) => ({
  ...svc,
  kind: "service",
  categoryName: CATEGORY_BY_KEY[svc.category]?.name || "",
  categoryOrder: CATEGORY_BY_KEY[svc.category]?.order ?? 99,
  onDemand: !!svc.onDemand,
  sortOrder: i + 1,
}));
const DEFAULT_BY_KEY = new Map(DEFAULT_SERVICES.map(s => [s.key, s]));

/* What a package's services cost bought one by one, per month: its
   MONTHLY included services × qty at today's catalog prices (byKey: key →
   service doc). One-time and per-order services are included in the
   package but not counted (user rule, 2026-12-02). */
function packageValue(pkg, byKey) {
  return (pkg?.includes || []).reduce((sum, inc) => {
    const s = byKey.get(inc.key);
    if (!s || s.active === false || s.billing !== "monthly" || s.onDemand) return sum;
    return sum + (Number(s.price) || 0) * (Number(inc.qty) || 1);
  }, 0);
}

const ALL_DEFAULTS = DEFAULT_SERVICES;

/* ── public API ────────────────────────────────────────────────────── */

async function ensureIndexes() {
  try {
    await col().createIndex({ key: 1 }, { unique: true });
    await col().createIndex({ kind: 1, sortOrder: 1 });
  } catch (err) {
    console.warn("[cpanel-products] index ensure failed:", err.message);
  }
}

/**
 * Insert every sales-kit service whose key is missing (idempotent — safe to
 * run on every boot). Existing documents are never touched, so a price or a
 * deactivation made in the DB survives restarts.
 */
async function seedDefaults() {
  await ensureIndexes();
  const existing = await col().find({}, { projection: { key: 1 } }).toArray();
  const existingKeys = new Set(existing.map(d => d.key));
  const toInsert = ALL_DEFAULTS
    .filter(d => !existingKeys.has(d.key))
    .map(d => ({
      ...d,
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
  if (toInsert.length) {
    /* unordered: a key some other document already holds (unique index)
       must not stop the rest of the services from being inserted */
    try {
      await col().insertMany(toInsert, { ordered: false });
    } catch (err) {
      if (err?.code !== 11000 && !err?.writeErrors) throw err;
      console.warn("[cpanel-products] some services were not seeded:", err.message);
    }
    console.log(`[cpanel-products] seeded ${toInsert.length} default products`);
  }
  await applyCatalogUpdates();
  await checkPackageMarkup();
}

/* CATALOG_UPDATES (service-catalog.data.js): each one runs once per
   database. Every step is idempotent ($max only ever raises, so a price
   already higher in the DB is kept), so re-running after a crash half-way
   is harmless; the marker is written last. */
async function applyCatalogUpdates() {
  const migrations = getDB().collection("migrations");
  for (const upd of CATALOG_UPDATES) {
    if (await migrations.findOne({ _id: upd.id })) continue;
    const changes = [];
    for (const key of upd.raise || []) {
      const target = DEFAULT_BY_KEY.get(key)?.price;
      if (!Number.isFinite(target)) continue;
      const doc = await col().findOne({ key, kind: "service" }, { projection: { price: 1 } });
      if (!doc) continue;
      if (!(Number(doc.price) >= target)) {
        await col().updateOne({ _id: doc._id }, { $max: { price: target }, $set: { updatedAt: new Date() } });
      }
      changes.push({ key, before: doc.price, after: Math.max(Number(doc.price) || 0, target) });
    }
    for (const key of upd.refresh || []) {
      const def = DEFAULT_BY_KEY.get(key);
      if (!def) continue;
      const r = await col().updateOne(
        { key, kind: "service" },
        { $set: { name: def.name, description: def.description, keywords: def.keywords, updatedAt: new Date() } },
      );
      if (r.matchedCount) changes.push({ key, refreshed: true });
    }
    if (upd.reorder) {
      await col().bulkWrite(DEFAULT_SERVICES.map(d => ({
        updateOne: { filter: { key: d.key, kind: "service" }, update: { $set: { sortOrder: d.sortOrder } } },
      })), { ordered: false });
      changes.push({ reordered: DEFAULT_SERVICES.length });
    }
    await migrations.updateOne(
      { _id: upd.id },
      { $setOnInsert: { appliedAt: new Date(), changes } },
      { upsert: true },
    );
    console.log(`[cpanel-products] ${upd.id}: ${changes.map(c => (c.reordered ? `reordered ${c.reordered}` : c.refreshed ? `${c.key} text` : `${c.key} ${c.before}→${c.after}`)).join(", ")}`);
  }
}

/* The packages' rule: bought separately, their services cost at least
   PACKAGE_MIN_MARKUP × the package. Nothing enforces it when a price is
   edited in the DB, so every boot says so in the log. */
async function checkPackageMarkup() {
  const docs = await col().find({ kind: "service", active: { $ne: false } }).toArray();
  const byKey = new Map(docs.map(d => [d.key, d]));
  for (const pkg of docs.filter(d => d.isPackage)) {
    const value = packageValue(pkg, byKey);
    const min = Math.ceil(pkg.price * PACKAGE_MIN_MARKUP);
    if (value < min) {
      console.warn(`[cpanel-products] package ${pkg.key}: services bought separately cost ${value}/month, below ${min} (${Math.round((PACKAGE_MIN_MARKUP - 1) * 100)}% over ${pkg.price}) — raise their prices`);
    }
  }
}

/** Return the catalog grouped by kind. */
async function listAll() {
  const docs = await col().find({ active: { $ne: false } }).sort({ kind: 1, sortOrder: 1 }).toArray();
  const items    = docs.filter(d => d.kind === "item");
  const prebuilt = docs.filter(d => d.kind === "prebuilt");
  const social   = docs.filter(d => d.kind === "social");
  const coins    = docs.filter(d => d.kind === "coins");
  const byKey = new Map(docs.filter(d => d.kind === "service").map(d => [d.key, d]));
  const services = docs
    .filter(d => d.kind === "service")
    .map(d => (d.isPackage ? { ...d, separateValue: packageValue(d, byKey) } : d))
    .sort((x, y) => (x.categoryOrder - y.categoryOrder) || (x.sortOrder - y.sortOrder));
  return { items, prebuilt, social, coins, services, categories: CATEGORIES };
}

/** Upsert a single product (admin operation). */
async function upsertProduct(input) {
  if (!input?.key)  throw new Error("key required");
  if (!input?.kind) throw new Error("kind required");
  if (!["item", "prebuilt", "social", "coins", "service"].includes(input.kind)) {
    throw new Error("kind must be one of item|prebuilt|social|coins|service");
  }
  const $set = {
    ...input,
    active: input.active !== false,
    updatedAt: new Date(),
  };
  /* Strip server-managed fields that may have been echoed back from a
     loaded document. createdAt collides with $setOnInsert below; _id
     can't be changed; __v is a Mongoose artifact we don't want. */
  delete $set._id;
  delete $set.createdAt;
  delete $set.__v;
  await col().updateOne(
    { key: input.key },
    { $set, $setOnInsert: { createdAt: new Date() } },
    { upsert: true }
  );
  return col().findOne({ key: input.key });
}

async function deleteProduct(key) {
  if (!key) throw new Error("key required");
  /* Soft-delete to keep historical pending purchases intact. */
  await col().updateOne({ key }, { $set: { active: false, updatedAt: new Date() } });
  return { success: true };
}

/**
 * Look up the canonical price + coins for a prebuilt or coins package.
 * Returns null if the package is unknown — callers fall back to the
 * frontend-supplied overrides.
 */
async function getPackageByKey(key) {
  if (!key) return null;
  return col().findOne({ key, active: { $ne: false } });
}

/**
 * Compute the canonical total for a "custom builder" cart from the DB.
 * Items not found in the DB are silently priced at 0.
 */
async function computeCustomBuilderTotal(itemCounts) {
  if (!itemCounts || typeof itemCounts !== "object") return { total: 0, lines: [] };
  const keys = Object.keys(itemCounts).filter(k => Number(itemCounts[k]) > 0);
  if (!keys.length) return { total: 0, lines: [] };
  const docs = await col().find({ kind: "item", key: { $in: keys } }).toArray();
  let total = 0;
  const lines = [];
  for (const d of docs) {
    const count = Number(itemCounts[d.key]) || 0;
    if (!count) continue;
    const sub = count * (d.unitPrice || 0);
    total += sub;
    lines.push({ key: d.key, label: d.label, count, unitPrice: d.unitPrice, subtotal: sub });
  }
  return { total, lines };
}

module.exports = {
  ensureIndexes,
  seedDefaults,
  listAll,
  upsertProduct,
  deleteProduct,
  getPackageByKey,
  computeCustomBuilderTotal,
  packageValue,
  DEFAULT_SERVICES,
};
