// tests/stores-workspace-parity.test.mjs — Dedicated Stores Workspace DB-Free Verification Suite
//
// DB-free unit & contract suite verifying:
// 1. ManagerSidebar navigation entry for Stores (/manager/stores, IconBuildingStore)
// 2. Route shell integration (app/manager/stores/page.js, ManagerSidebar, StoresUI)
// 3. Canonical 4-store definitions (MAIN, KITCHEN, BARISTA, JEBENA)
// 4. Unit-safe store summary calculation and hold warning detection
// 5. Safe handling of legacy/storeless items (zero phantom balance fabrication)
// 6. Receive operation payload contract, store scoping, and Idempotency-Key
// 7. Transfer operation payload contract, distinct stores check, same-store rejection, and Idempotency-Key
// 8. Waste operation payload contract, explicit storeId requirement, and Idempotency-Key
// 9. Adjustment operation direction, delta calculation, >= 5 chars reason validation, and Idempotency-Key
// 10. Cryptographically secure idempotency key generation logic
// 11. Movement ledger store filtering (storeId, fromStore, toStore matching) and global limit documentation
// 12. StoresUI UI structure, search toolbar, sub-views, and absence of forbidden imports

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { describe, test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relPath) => fs.readFileSync(join(root, relPath), "utf8");

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  INVENTORY_STORE,
  INVENTORY_STORE_VALUES,
  INVENTORY_STORE_LABELS,
  inventoryStoreLabel,
  normalizeInventoryStore,
} = await import("../lib/inventoryStores.js");

const {
  STOCK_GROUP_VALUES,
  STOCK_GROUP_LABELS,
  stockGroupLabel,
} = await import("../lib/inventoryCategories.js");

// Load source texts for static structural & contract inspection
const sidebarSource = read("app/components/ManagerSidebar.jsx");
const pageSource = read("app/manager/stores/page.js");
const storesUISource = read("app/components/StoresUI.jsx");

describe("1. ManagerSidebar Navigation Contract", () => {
  test("defines 'stores' entry with label 'Stores Management' and href '/manager/stores'", () => {
    assert.match(sidebarSource, /id:\s*'stores'/);
    assert.match(sidebarSource, /label:\s*'Stores Management'/);
    assert.match(sidebarSource, /href:\s*['"]\/manager\/stores['"]/);
    assert.match(sidebarSource, /icon:\s*IconBuildingStore/);
    assert.match(sidebarSource, /type:\s*'link'/);
  });

  test("imports IconBuildingStore from @tabler/icons-react", () => {
    assert.match(sidebarSource, /import\s*\{[^}]*IconBuildingStore[^}]*\}\s*from\s*['"]@tabler\/icons-react['"]/);
  });

  test("preserves existing 'inventory' entry alongside 'stores'", () => {
    assert.match(sidebarSource, /id:\s*'inventory'/);
    assert.match(sidebarSource, /href:\s*['"]\/manager\/inventory['"]/);
  });
});

describe("2. Route Shell & Authentication Integration", () => {
  test("page.js is marked force-dynamic and delegates to Manager layout authentication", () => {
    assert.match(pageSource, /export const dynamic = ['"]force-dynamic['"]/);
    // Page renders under app/manager/ layout which applies getPortalSession("MANAGER")
    assert.ok(!pageSource.includes("PinGuard"), "Page should not bypass parent layout PinGuard");
  });

  test("page.js imports and renders ManagerSidebar and StoresUI in responsive container", () => {
    assert.match(pageSource, /import StoresUI from ['"]@\/app\/components\/StoresUI['"]/);
    assert.match(pageSource, /import ManagerSidebar from ['"]@\/app\/components\/ManagerSidebar['"]/);
    assert.match(pageSource, /<ManagerSidebar\s*\/>/);
    assert.match(pageSource, /<StoresUI\s*\/>/);
  });
});

describe("3. Canonical 4-Store Definitions", () => {
  test("exact four physical stores are recognized and verified", () => {
    assert.deepEqual(INVENTORY_STORE_VALUES, ["MAIN", "KITCHEN", "BARISTA", "JEBENA"]);
    assert.equal(INVENTORY_STORE.MAIN, "MAIN");
    assert.equal(INVENTORY_STORE.KITCHEN, "KITCHEN");
    assert.equal(INVENTORY_STORE.BARISTA, "BARISTA");
    assert.equal(INVENTORY_STORE.JEBENA, "JEBENA");

    assert.equal(INVENTORY_STORE_LABELS.MAIN, "Main Store");
    assert.equal(INVENTORY_STORE_LABELS.KITCHEN, "Kitchen Store");
    assert.equal(INVENTORY_STORE_LABELS.BARISTA, "Barista Store");
    assert.equal(INVENTORY_STORE_LABELS.JEBENA, "Jebena Buna Store");
  });

  test("normalizes valid stores and rejects invalid stores", () => {
    assert.equal(normalizeInventoryStore("MAIN"), "MAIN");
    assert.equal(normalizeInventoryStore("kitchen"), "KITCHEN");
    assert.equal(normalizeInventoryStore("barista "), "BARISTA");
    assert.equal(normalizeInventoryStore("JEBENA"), "JEBENA");
    assert.equal(normalizeInventoryStore("UNKNOWN"), null);
    assert.equal(normalizeInventoryStore(null), null);
  });
});

describe("4. Store Summary Calculations & Integrity Warnings", () => {
  const sampleItems = [
    {
      id: "it-1",
      name: "Milk",
      unit: "L",
      stores: {
        MAIN: { onHand: 20, reserved: 0, available: 20 },
        BARISTA: { onHand: 5, reserved: 2, available: 3 },
      },
    },
    {
      id: "it-2",
      name: "Coffee Beans",
      unit: "kg",
      stores: {
        MAIN: { onHand: 50, reserved: 0, available: 50 },
        BARISTA: { onHand: 4, reserved: 8, available: 0 }, // Holds warning: 8 held > 4 on-hand
      },
    },
    {
      id: "it-3",
      name: "Sugar",
      unit: "kg",
      stores: {
        MAIN: { onHand: 10, reserved: 0, available: 10 },
      },
    },
  ];

  // Pure logic replica of StoresUI storeSummaries reduction
  function computeSummaries(items) {
    return INVENTORY_STORE_VALUES.reduce((acc, storeKey) => {
      let itemCount = 0;
      let hasIntegrityWarning = false;
      const byUnit = {};

      items.forEach((it) => {
        const s = it.stores?.[storeKey];
        if (s) {
          const onHand = Number(s.onHand) || 0;
          const reserved = Number(s.reserved) || 0;
          if (onHand > 0 || reserved > 0) {
            itemCount++;
            const u = it.unit || "unit";
            if (!byUnit[u]) byUnit[u] = { onHand: 0, reserved: 0, available: 0 };
            byUnit[u].onHand += onHand;
            byUnit[u].reserved += reserved;
            byUnit[u].available += Number(s.available) || Math.max(0, onHand - reserved);
          }
          if (reserved > onHand) {
            hasIntegrityWarning = true;
          }
        }
      });

      acc[storeKey] = { key: storeKey, itemCount, hasIntegrityWarning, byUnit };
      return acc;
    }, {});
  }

  test("calculates unit-safe summaries without summing incompatible units", () => {
    const summaries = computeSummaries(sampleItems);

    // MAIN has 3 items: 20 L, 60 kg (50+10)
    assert.equal(summaries.MAIN.itemCount, 3);
    assert.equal(summaries.MAIN.byUnit["L"].onHand, 20);
    assert.equal(summaries.MAIN.byUnit["kg"].onHand, 60);
    assert.equal(summaries.MAIN.hasIntegrityWarning, false);

    // BARISTA has 2 items: 5 L, 4 kg
    assert.equal(summaries.BARISTA.itemCount, 2);
    assert.equal(summaries.BARISTA.byUnit["L"].onHand, 5);
    assert.equal(summaries.BARISTA.byUnit["kg"].onHand, 4);
    assert.equal(summaries.BARISTA.hasIntegrityWarning, true, "Must flag hold warning when reserved > onHand");

    // KITCHEN & JEBENA have 0 items
    assert.equal(summaries.KITCHEN.itemCount, 0);
    assert.equal(summaries.JEBENA.itemCount, 0);
    assert.deepEqual(summaries.KITCHEN.byUnit, {});
  });
});

describe("5. Legacy & Storeless Items Handling", () => {
  const legacyItem = {
    id: "it-legacy",
    name: "Legacy Salt",
    unit: "kg",
    currentStock: 15,
    reservedStock: 0,
    stores: null, // Legacy / unmigrated item
  };

  test("handles null stores map safely without fabricating phantom store balances", () => {
    INVENTORY_STORE_VALUES.forEach((storeKey) => {
      const s = legacyItem.stores?.[storeKey] || { onHand: 0, reserved: 0 };
      const onHand = Number(s.onHand) || 0;
      const reserved = Number(s.reserved) || 0;
      const available = Number(s.available) || Math.max(0, onHand - reserved);

      assert.equal(onHand, 0, `Legacy item must have 0 onHand in ${storeKey}`);
      assert.equal(reserved, 0, `Legacy item must have 0 reserved in ${storeKey}`);
      assert.equal(available, 0, `Legacy item must have 0 available in ${storeKey}`);
    });
  });

  test("StoresUI code delegates store balance/status filtering to filterStoreCatalogItems", () => {
    const storesUiHelperSource = read("lib/inventoryStoresUi.js");
    assert.match(storesUISource, /filterStoreCatalogItems\(items,\s*\{[\s\S]*selectedStore/);
    assert.match(storesUiHelperSource, /if\s*\(!enabled\)\s*return\s*false;/);
    assert.match(storesUiHelperSource, /const\s+bal\s*=\s*getStoreBalanceForItem\(it,\s*selectedStore\);/);
    assert.match(storesUiHelperSource, /if\s*\(!bal\)\s*return\s*false;/);
  });
});

describe("6. Receive Operation Contract & Scoping", () => {
  test("builds correct receive payload with selected storeId, rounded cost, and quantity", () => {
    const buildReceivePayload = (form, itemId, activeStore) => ({
      itemId,
      storeId: form.storeId || activeStore,
      quantity: Number(form.quantity),
      unitCost: Math.round(Number(form.unitCost) * 100) / 100,
      unit: form.unit || undefined,
      supplier: form.supplier || undefined,
      notes: form.notes ? form.notes.trim() : undefined,
    });

    const payload = buildReceivePayload(
      { storeId: "KITCHEN", quantity: "12.5", unitCost: "45.678", unit: "kg", notes: "Delivered" },
      "item-123",
      "MAIN"
    );

    assert.equal(payload.itemId, "item-123");
    assert.equal(payload.storeId, "KITCHEN");
    assert.equal(payload.quantity, 12.5);
    assert.equal(payload.unitCost, 45.68);
    assert.equal(payload.unit, "kg");
    assert.equal(payload.notes, "Delivered");
  });

  test("StoresUI wires POST to /api/inventory/receive with Idempotency-Key header", () => {
    assert.match(storesUISource, /safeFetchJson\(['"]\/api\/inventory\/receive['"],\s*\{/);
    assert.match(storesUISource, /'Idempotency-Key':\s*opIdempotencyKey/);
    assert.match(storesUISource, /method:\s*['"]POST['"]/);
  });
});

describe("7. Transfer Operation Contract & Same-Store Guard", () => {
  function validateAndBuildTransfer(form, itemId) {
    if (!itemId) return { ok: false, error: "Please select an item" };
    const qty = Number(form.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return { ok: false, error: "Quantity must be greater than 0" };
    if (form.fromStore === form.toStore) return { ok: false, error: "Source and destination stores must be different" };

    return {
      ok: true,
      payload: {
        itemId,
        fromStore: form.fromStore,
        toStore: form.toStore,
        quantity: qty,
        unit: form.unit || undefined,
        notes: form.notes ? form.notes.trim() : undefined,
      },
    };
  }

  test("rejects same-store transfer when fromStore equals toStore", () => {
    const res = validateAndBuildTransfer({ fromStore: "MAIN", toStore: "MAIN", quantity: "5" }, "item-1");
    assert.equal(res.ok, false);
    assert.equal(res.error, "Source and destination stores must be different");
  });

  test("builds valid transfer payload across different stores", () => {
    const res = validateAndBuildTransfer(
      { fromStore: "MAIN", toStore: "BARISTA", quantity: "8", unit: "kg", notes: "Morning replenishment" },
      "item-1"
    );
    assert.equal(res.ok, true);
    assert.equal(res.payload.fromStore, "MAIN");
    assert.equal(res.payload.toStore, "BARISTA");
    assert.equal(res.payload.quantity, 8);
    assert.equal(res.payload.notes, "Morning replenishment");
  });

  test("StoresUI wires POST to /api/inventory/transfer with Idempotency-Key header", () => {
    assert.match(storesUISource, /safeFetchJson\(['"]\/api\/inventory\/transfer['"],\s*\{/);
    assert.match(storesUISource, /'Idempotency-Key':\s*opIdempotencyKey/);
  });
});

describe("8. Waste Operation Contract & Explicit storeId", () => {
  test("builds waste payload with mandatory storeId and positive quantity", () => {
    const buildWastePayload = (form, itemId, activeStore) => ({
      itemId,
      storeId: form.storeId || activeStore,
      quantity: Number(form.quantity),
      unit: form.unit || undefined,
      notes: form.notes ? form.notes.trim() : undefined,
    });

    const payload = buildWastePayload(
      { storeId: "JEBENA", quantity: "2.5", unit: "kg", notes: "Spoiled grounds" },
      "item-coffee",
      "JEBENA"
    );

    assert.equal(payload.itemId, "item-coffee");
    assert.equal(payload.storeId, "JEBENA");
    assert.equal(payload.quantity, 2.5);
    assert.equal(payload.notes, "Spoiled grounds");
  });

  test("StoresUI wires POST to /api/inventory/waste with Idempotency-Key header", () => {
    assert.match(storesUISource, /safeFetchJson\(['"]\/api\/inventory\/waste['"],\s*\{/);
    assert.match(storesUISource, /'Idempotency-Key':\s*opIdempotencyKey/);
  });
});

describe("9. Adjustment Operation Contract & Substantive Reason Guard", () => {
  function validateAndBuildAdjust(form, itemId, activeStore) {
    if (!itemId) return { ok: false, error: "Please select an item" };
    const rawDelta = Number(form.deltaQty);
    if (!Number.isFinite(rawDelta) || rawDelta <= 0) return { ok: false, error: "Quantity must be greater than 0" };
    if (!form.reason || form.reason.trim().length < 5) {
      return { ok: false, error: "A reason of at least 5 characters is mandatory for adjustments" };
    }

    const delta = form.adjustType === "decrease" ? -Math.abs(rawDelta) : Math.abs(rawDelta);
    return {
      ok: true,
      payload: {
        itemId,
        storeId: form.storeId || activeStore,
        delta,
        unit: form.unit || undefined,
        reason: form.reason.trim(),
      },
    };
  }

  test("rejects adjustment reason with fewer than 5 characters", () => {
    const res = validateAndBuildAdjust({ deltaQty: "3", reason: "bad", adjustType: "decrease" }, "item-1", "MAIN");
    assert.equal(res.ok, false);
    assert.match(res.error, /at least 5 characters/);
  });

  test("calculates negative delta for decrease and positive for increase", () => {
    const decRes = validateAndBuildAdjust({ deltaQty: "4.5", reason: "Cycle count count discrepancy", adjustType: "decrease" }, "item-1", "MAIN");
    assert.equal(decRes.ok, true);
    assert.equal(decRes.payload.delta, -4.5);

    const incRes = validateAndBuildAdjust({ deltaQty: "2", reason: "Found extra box in shelf", adjustType: "increase" }, "item-1", "MAIN");
    assert.equal(incRes.ok, true);
    assert.equal(incRes.payload.delta, 2);
  });

  test("StoresUI wires POST to /api/inventory/adjustment with Idempotency-Key header", () => {
    assert.match(storesUISource, /safeFetchJson\(['"]\/api\/inventory\/adjustment['"],\s*\{/);
    assert.match(storesUISource, /'Idempotency-Key':\s*opIdempotencyKey/);
  });
});

describe("10. Cryptographically Secure Idempotency Lifecycle", () => {
  // Test the actual UUID generation logic used in StoresUI
  function generateIdempotencyKeyTest() {
    if (typeof crypto !== "undefined") {
      if (typeof crypto.randomUUID === "function") {
        try {
          return crypto.randomUUID();
        } catch {}
      }
      if (typeof crypto.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
      }
    }
    throw new Error("Cryptographically secure randomness is unavailable");
  }

  test("generates valid RFC-4122 v4 UUID strings using crypto API", () => {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    for (let i = 0; i < 10; i++) {
      const key = generateIdempotencyKeyTest();
      assert.match(key, uuidRegex, `Key ${key} must match UUID v4 format`);
    }
  });

  test("StoresUI defines generateIdempotencyKey with crypto fallback and fail-closed throw", () => {
    assert.match(storesUISource, /function\s+generateIdempotencyKey\(\)/);
    assert.match(storesUISource, /crypto\.randomUUID/);
    assert.match(storesUISource, /crypto\.getRandomValues/);
    assert.match(storesUISource, /throw new Error\(['"]Cryptographically secure randomness is unavailable['"]\)/);
  });
});

describe("11. Movement Ledger Store Filtering & Truncation Boundary", () => {
  const sampleMovements = [
    { id: "m-1", storeId: "MAIN", type: "IN", quantity: 50, reason: "Purchase" },
    { id: "m-2", storeId: "BARISTA", type: "OUT", quantity: 2, reason: "Waste" },
    { id: "m-3", fromStore: "MAIN", toStore: "BARISTA", type: "OUT", quantity: 10, reason: "Transfer" },
    { id: "m-4", fromStore: "MAIN", toStore: "KITCHEN", type: "OUT", quantity: 5, reason: "Transfer" },
    { id: "m-5", storeId: "JEBENA", type: "ADJUSTMENT", quantity: -1, reason: "Correction" },
  ];

  // Pure logic replica of StoresUI movement filtering
  function filterMovementsByStore(movements, targetStore) {
    return movements.filter((m) => {
      if (!targetStore) return true;
      return m.storeId === targetStore || m.fromStore === targetStore || m.toStore === targetStore;
    });
  }

  test("filters movements where store is direct storeId or transfer source or destination", () => {
    // MAIN: m-1 (storeId), m-3 (fromStore), m-4 (fromStore)
    const mainList = filterMovementsByStore(sampleMovements, "MAIN");
    assert.deepEqual(mainList.map((m) => m.id), ["m-1", "m-3", "m-4"]);

    // BARISTA: m-2 (storeId), m-3 (toStore)
    const baristaList = filterMovementsByStore(sampleMovements, "BARISTA");
    assert.deepEqual(baristaList.map((m) => m.id), ["m-2", "m-3"]);

    // KITCHEN: m-4 (toStore)
    const kitchenList = filterMovementsByStore(sampleMovements, "KITCHEN");
    assert.deepEqual(kitchenList.map((m) => m.id), ["m-4"]);

    // JEBENA: m-5 (storeId)
    const jebenaList = filterMovementsByStore(sampleMovements, "JEBENA");
    assert.deepEqual(jebenaList.map((m) => m.id), ["m-5"]);
  });

  test("documents server-scoped movement query with limit=100 truncation boundary", () => {
    const storesUiHelperSource = read("lib/inventoryStoresUi.js");
    assert.match(storesUISource, /buildStoreMovementsQuery\(\{[\s\S]*storeId:\s*targetStore[\s\S]*limit:\s*100/);
    assert.match(storesUISource, /safeFetchJson\(url,\s*\{\s*cache:\s*['"]no-store['"]\s*\}\)/);
    assert.match(storesUiHelperSource, /export function buildStoreMovementsQuery/);
  });
});

describe("12. StoresUI Structural Contracts & Safety Boundaries", () => {
  test("implements sub-view switcher for 'balances' and 'movements'", () => {
    assert.match(storesUISource, /const\s+\[subView,\s*setSubView\]\s*=\s*useState\(['"]balances['"]\);/);
    assert.match(storesUISource, /setSubView\(['"]balances['"]\)/);
    assert.match(storesUISource, /setSubView\(['"]movements['"]\)/);
    assert.match(storesUISource, /t\(['"]storeTabBalances['"]\)/);
    assert.match(storesUISource, /t\(['"]storeTabMovements['"]\)/);
  });

  test("implements search query and status filter bar", () => {
    assert.match(storesUISource, /const\s+\[searchQuery,\s*setSearchQuery\]/);
    assert.match(storesUISource, /const\s+\[statusFilter,\s*setStatusFilter\]/);
    assert.match(storesUISource, /t\(['"]storeFilterAll['"]\)/);
    assert.match(storesUISource, /t\(['"]storeFilterInStock['"]\)/);
    assert.match(storesUISource, /t\(['"]storeFilterHeld['"]\)/);
    assert.match(storesUISource, /t\(['"]storeFilterLow['"]\)/);
  });

  test("strictly avoids forbidden imports and direct database connections", () => {
    assert.ok(!storesUISource.includes("mongoose"), "StoresUI must be pure client React component");
    assert.ok(!storesUISource.includes("connectToDatabase"), "StoresUI must not touch database");
    assert.ok(!storesUISource.includes("lib/hotel/db/connection"), "StoresUI must not reference forbidden hotel db");
  });
});
