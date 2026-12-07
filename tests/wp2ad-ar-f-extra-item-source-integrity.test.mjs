// tests/wp2ad-ar-f-extra-item-source-integrity.test.mjs — WP-2AD-AR-F ExtraItem Source Integrity Tests (DB-free)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import mongoose from "mongoose";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const { updateInventoryItem } = await import("../lib/inventoryItemWriteService.js");
const {
  evaluateInventoryStockGroupChange,
  STOCK_GROUP_IN_USE_CODE,
  UNIT_IN_USE_CODE,
} = await import("../lib/inventoryValidation.js");
const {
  assertExtraItemSourceEligible,
  resolveExtraComponents,
  ExtraItemError,
} = await import("../lib/extraItemService.js");
const { prepareInventoryDeduction } = await import("../lib/inventoryDeductionService.js");
const { InventoryItemWriteError } = await import("../lib/recipeUnitCoordination.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

const INV_ID = new mongoose.Types.ObjectId();
const EXTRA_ID = new mongoose.Types.ObjectId();
const MENU_ID = new mongoose.Types.ObjectId();
const STAFF_ID = new mongoose.Types.ObjectId();

function chain(doc) {
  const q = {
    session() { return q; },
    select() { return q; },
    lean: async () => doc,
    then(resolve, reject) {
      return Promise.resolve(doc).then(resolve, reject);
    },
  };
  return q;
}

function makeItemConn({
  beforeDoc = {
    _id: INV_ID,
    name: "Milk",
    category: "Barista Stock",
    stockGroup: "BARISTA",
    unit: "ml",
    currentStock: 1000,
    reservedStock: 0,
    minimumStock: 100,
    cost: 0.05,
    status: "In Stock",
    supplier: null,
  },
  extraExists = false,
  recipeList = [],
} = {}) {
  const updates = [];
  const audits = [];
  const session = {
    startTransaction() {},
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  };

  const conn = {
    models: {
      InventoryItem: {
        findById: () => chain(beforeDoc),
        findOneAndUpdate: (filter, update) => {
          updates.push({ filter, update });
          return chain({ ...beforeDoc, ...(update.$set || {}) });
        },
      },
      ExtraItem: {
        exists: (query) => {
          // Simulate query `{ inventoryItemId, isAvailable: { $ne: false } }` vs `{ inventoryItemId }`
          const result = extraExists ? { _id: EXTRA_ID } : null;
          return chain(result);
        },
      },
      Recipe: {
        exists: () => chain(recipeList.length > 0 ? { _id: recipeList[0]._id } : null),
        find: () => chain(recipeList),
      },
      MenuItem: {
        find: () => chain([]),
      },
      InventoryReservation: {
        find: () => chain([]),
      },
      InventoryAudit: {
        create: async (docs) => {
          audits.push(...docs);
          return docs;
        },
      },
    },
    async startSession() {
      return session;
    },
  };

  return { conn, updates, audits };
}

test("WP-2AD-AR-F 1-2: Active ExtraItem blocks stockGroup changes to EXTRA, null, and across stations (BARISTA -> KITCHEN / JEBENA)", async () => {
  for (const nextGroup of ["EXTRA", null, "KITCHEN", "JEBENA"]) {
    const { conn, updates, audits } = makeItemConn({ extraExists: true });
    await assert.rejects(
      () =>
        updateInventoryItem(conn, {
          itemId: String(INV_ID),
          data: { stockGroup: nextGroup },
          actor: { staffId: String(STAFF_ID), role: "MANAGER" },
        }),
      (err) =>
        err instanceof InventoryItemWriteError &&
        err.status === 409 &&
        err.code === STOCK_GROUP_IN_USE_CODE
    );
    assert.equal(updates.length, 0);
    assert.equal(audits.length, 0);
  }
});

test("WP-2AD-AR-F 3-4: Unrelated or inactive/deleted ExtraItem does not block stockGroup reclassification; PATCH revalidates on reactivation", async () => {
  const { conn, updates, audits } = makeItemConn({ extraExists: false });
  const updated = await updateInventoryItem(conn, {
    itemId: String(INV_ID),
    data: { stockGroup: "KITCHEN" },
    actor: { staffId: String(STAFF_ID), role: "MANAGER" },
  });
  assert.equal(updated.stockGroup, "KITCHEN");
  assert.equal(updates.length, 1);
  assert.equal(audits.length, 1);

  // Confirm ExtraItem.exists query excludes inactive (isAvailable: false) items
  const writeSvcSrc = read("lib/inventoryItemWriteService.js");
  assert.match(writeSvcSrc, /ExtraItem\.exists\(\{\s*inventoryItemId:\s*itemId,\s*isAvailable:\s*\{\s*\$ne:\s*false\s*\}/);

  // Confirm PATCH /api/extra-items/[id] revalidates source eligibility when reactivating isAvailable: true
  const patchRouteSrc = read("app/api/extra-items/[id]/route.js");
  assert.match(patchRouteSrc, /validated\.data\.isAvailable === true/);
  assert.match(patchRouteSrc, /assertExtraItemSourceEligible\(inventoryItem\)/);
});

test("WP-2AD-AR-F 5: KITCHEN, BARISTA, and JEBENA source eligibility is preserved", () => {
  assert.equal(
    assertExtraItemSourceEligible({ _id: INV_ID, unit: "g", stockGroup: "KITCHEN" }),
    "KITCHEN"
  );
  assert.equal(
    assertExtraItemSourceEligible({ _id: INV_ID, unit: "ml", stockGroup: "BARISTA" }),
    "BARISTA"
  );
  assert.equal(
    assertExtraItemSourceEligible({ _id: INV_ID, unit: "g", stockGroup: "JEBENA" }),
    "HOT_DRINK"
  );
});

test("WP-2AD-AR-F 6: Invalid/stale ExtraItem source state is rejected during new order component resolution", async () => {
  for (const badInv of [
    { _id: INV_ID, name: "Milk", unit: "ml", stockGroup: "BARISTA", isDeleted: true },
    { _id: INV_ID, name: "Milk", unit: "ml", stockGroup: "BARISTA", isActive: false },
    { _id: INV_ID, name: "Milk", unit: "ml", stockGroup: null },
  ]) {
    const conn = {
      models: {
        ExtraItem: {
          find: () =>
            chain([
              {
                _id: EXTRA_ID,
                name: "Extra Milk",
                sellingPrice: 30,
                inventoryItemId: INV_ID,
                stockQuantity: 150,
                menuItemIds: [MENU_ID],
                isAvailable: true,
              },
            ]),
        },
        InventoryItem: {
          find: () => chain([badInv]),
        },
      },
    };
    await assert.rejects(
      () =>
        resolveExtraComponents(
          conn,
          [{ kind: "PRICED_COMPONENT", extraItemId: String(EXTRA_ID), quantity: 1 }],
          { parentMenuItemId: String(MENU_ID) }
        ),
      (err) => err instanceof ExtraItemError && err.status === 409
    );
  }
});

test("WP-2AD-AR-F 7-8: Existing unit-change/Recipe guards and historical order snapshots remain intact", async () => {
  // Unit-change guard still blocks when ExtraItem references InventoryItem
  const { conn: unitConn } = makeItemConn({ extraExists: true });
  await assert.rejects(
    () =>
      updateInventoryItem(unitConn, {
        itemId: String(INV_ID),
        data: { unit: "L" },
        actor: { staffId: String(STAFF_ID), role: "MANAGER" },
      }),
    (err) => err instanceof InventoryItemWriteError && err.code === UNIT_IN_USE_CODE
  );

  // Recipe stockGroup guard still blocks activeRecipe mismatches
  const recipeDecision = evaluateInventoryStockGroupChange({
    currentStockGroup: "BARISTA",
    nextStockGroup: "EXTRA",
    activeRecipes: [{ menuItemId: MENU_ID, menuItem: { _id: MENU_ID, station: "BARISTA" } }],
    activeExtraItemLinked: false,
  });
  assert.equal(recipeDecision.blocked, true);
  assert.equal(recipeDecision.code, STOCK_GROUP_IN_USE_CODE);

  // Historical order snapshot with frozen consumingStation & stockQuantity continues to deduct unchanged
  const plan = await prepareInventoryDeduction(
    {
      _id: new mongoose.Types.ObjectId(),
      items: [
        {
          itemId: MENU_ID,
          quantity: 2,
          station: "KITCHEN",
          inventoryPolicySnapshot: "UNTRACKED",
          components: [
            {
              kind: "PRICED_COMPONENT",
              extraItemId: EXTRA_ID,
              inventoryItemId: INV_ID,
              quantity: 2,
              stockQuantity: 150,
              stockUnit: "ml",
              consumingStation: "BARISTA",
            },
          ],
        },
      ],
    },
    { connection: { models: {} } }
  );
  assert.equal(plan.unresolved.length, 0);
  assert.equal(plan.ingredients[0].quantity, 300);
});
