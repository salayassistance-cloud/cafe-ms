import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  isStoreEnabledItem,
  computeStoreSummaries,
  filterStoreCatalogItems,
  formatStoreOperationOptionLabel,
  validateTransferSelection,
  getDefaultReceiveStoreId,
  buildStoreItemsQuery,
  buildStoreMovementsQuery,
  isSharedAccessItem,
  unwrapApiEnvelope,
} from "../lib/inventoryStoresUi.js";
import { serializeMovement } from "../lib/inventoryService.js";
import { INVENTORY_STORE } from "../lib/inventoryStores.js";
import { translations } from "../lib/translations.js";

describe("WP-STORE-INVENTORY-INTEGRATION-2: Store Catalog, Enablement & Lifecycle Integration (DB-Free)", () => {
  const sampleItems = [
    {
      _id: "item-shared-zero",
      id: "item-shared-zero",
      name: "Shared Almond Milk",
      category: "Dairy",
      stockGroup: "KITCHEN",
      stockAccess: "SHARED",
      unit: "ml",
      minimumStock: 100,
      stores: {
        MAIN: { onHand: 0, reserved: 0, available: 0, generation: 1 },
        KITCHEN: { onHand: 0, reserved: 0, available: 0, generation: 0 },
        BARISTA: { onHand: 0, reserved: 0, available: 0, generation: 0 },
        JEBENA: { onHand: 0, reserved: 0, available: 0, generation: 0 },
      },
    },
    {
      _id: "item-legacy",
      id: "item-legacy",
      name: "Legacy Sugar",
      category: "Dry Goods",
      stockGroup: "BARISTA",
      stockAccess: "OWN_STATION",
      unit: "g",
      currentStock: 500,
      reservedStock: 0,
      stores: null,
    },
    {
      _id: "item-stocked",
      id: "item-stocked",
      name: "Coffee Beans",
      category: "Coffee",
      stockGroup: "JEBENA",
      stockAccess: "OWN_STATION",
      unit: "g",
      minimumStock: 200,
      stores: {
        MAIN: { onHand: 1000, reserved: 200, available: 800, generation: 3 },
        KITCHEN: { onHand: 0, reserved: 0, available: 0, generation: 0 },
        BARISTA: { onHand: 300, reserved: 50, available: 250, generation: 2 },
        JEBENA: { onHand: 0, reserved: 0, available: 0, generation: 0 },
      },
    },
  ];

  test("1-2, 9-11. stores:null & zero-balance items remain visible; viewing does not mutate; SHARED & stockGroup preserved without duplication", () => {
    const beforeSnapshot = JSON.stringify(sampleItems);

    const allInMain = filterStoreCatalogItems(sampleItems, {
      selectedStore: INVENTORY_STORE.MAIN,
      storeViewMode: "ALL",
      statusFilter: "ALL",
    });
    assert.equal(allInMain.length, 3);
    assert.ok(allInMain.some((it) => it._id === "item-legacy"));
    assert.ok(allInMain.some((it) => it._id === "item-shared-zero"));

    // Viewing does not mutate or enable stores:null items
    assert.equal(JSON.stringify(sampleItems), beforeSnapshot);
    assert.equal(isStoreEnabledItem(sampleItems[1]), false);

    // Zero-balance enabled item remains visible in ENABLED mode
    const enabledInMain = filterStoreCatalogItems(sampleItems, {
      selectedStore: INVENTORY_STORE.MAIN,
      storeViewMode: "ENABLED",
      statusFilter: "ALL",
    });
    assert.equal(enabledInMain.length, 2);
    assert.ok(enabledInMain.some((it) => it._id === "item-shared-zero"));

    // Never treat stores:null as zero-stock enabled in IN_STOCK / LOW
    const legacyInStock = filterStoreCatalogItems(sampleItems, {
      selectedStore: INVENTORY_STORE.MAIN,
      storeViewMode: "LEGACY",
      statusFilter: "IN_STOCK",
    });
    assert.equal(legacyInStock.length, 0);

    // Summary counts distinguish stockedCount vs catalogCount and track legacyCount
    const summaries = computeStoreSummaries(sampleItems);
    assert.equal(summaries.legacyCount, 1);
    assert.equal(summaries.byStore.MAIN.catalogCount, 2);
    assert.equal(summaries.byStore.MAIN.stockedCount, 1);

    // SHARED badge visible without duplicating item
    assert.equal(isSharedAccessItem(sampleItems[0]), true);
    assert.equal(isSharedAccessItem(sampleItems[2]), false);
    assert.equal(
      allInMain.filter((it) => it._id === "item-shared-zero").length,
      1
    );
  });

  test("3-6. Explicit Enable Stores workflow in StoresUI.jsx enforces Idempotency-Key, busy guard, refresh, and error preservation", () => {
    const src = fs.readFileSync("app/components/StoresUI.jsx", "utf8");
    assert.ok(src.includes("/api/inventory/items/${itemId}/enable-stores"));
    assert.ok(src.includes("'Idempotency-Key': generateIdempotencyKey()"));
    assert.ok(src.includes("if (!itemId || enablingItemId) return;"));
    assert.ok(src.includes("disabled={isEnabling || Boolean(enablingItemId)}"));
    assert.ok(src.includes("await fetchItems(page, searchQuery, storeViewMode);"));
    assert.ok(src.includes("setEnableError(err?.message || t('storeErrEnableStores'));"));
  });

  test("7-8. Pagination & server-side search query builders reach >200 items and items route supports totalCount/page/limit/q", () => {
    const q1 = buildStoreItemsQuery({ page: 1, limit: 100, searchQuery: "", storeMode: "ALL" });
    assert.equal(q1, "/api/inventory/items?page=1&limit=100");

    const q3 = buildStoreItemsQuery({ page: 3, limit: 100, searchQuery: "Milk", storeMode: "LEGACY" });
    assert.equal(q3, "/api/inventory/items?page=3&limit=100&q=Milk&storeMode=LEGACY");

    const itemsRouteSrc = fs.readFileSync("app/api/inventory/items/route.js", "utf8");
    assert.ok(itemsRouteSrc.includes("InventoryItem.countDocuments(query)"));
    assert.ok(itemsRouteSrc.includes(".sort({ createdAt: -1, _id: -1 })"));
    assert.ok(itemsRouteSrc.includes(".skip(skip)"));
    assert.ok(itemsRouteSrc.includes("totalCount"));
    assert.ok(itemsRouteSrc.includes("totalPages"));
    assert.ok(itemsRouteSrc.includes("hasMore"));
  });

  test("12-14. Operation selector context blocks stores:null transfer, shows Store availability, and defaults Receive to MAIN", () => {
    const legacyLabel = formatStoreOperationOptionLabel(sampleItems[1], INVENTORY_STORE.BARISTA);
    assert.ok(legacyLabel.includes("Legacy Sugar (g)"));
    assert.ok(legacyLabel.includes("Barista Stock"));
    assert.ok(legacyLabel.includes("Not Store-Enabled"));

    const enabledLabel = formatStoreOperationOptionLabel(sampleItems[2], INVENTORY_STORE.BARISTA);
    assert.ok(enabledLabel.includes("Coffee Beans (g)"));
    assert.ok(enabledLabel.includes("Jebena Buna Stock"));
    assert.ok(enabledLabel.includes("BARISTA Avail: 250"));

    const sharedLabel = formatStoreOperationOptionLabel(sampleItems[0], INVENTORY_STORE.MAIN);
    assert.ok(sharedLabel.includes("Kitchen Stock"));
    assert.ok(sharedLabel.includes("Shared"));

    // Transfer blocks stores:null without silently enabling
    const blockedTransfer = validateTransferSelection(sampleItems[1]);
    assert.equal(blockedTransfer.ok, false);
    assert.equal(blockedTransfer.code, "LEGACY_TRANSFER_NOT_SUPPORTED");

    const allowedTransfer = validateTransferSelection(sampleItems[2]);
    assert.equal(allowedTransfer.ok, true);

    // Receive defaults to MAIN regardless of selectedStore
    assert.equal(getDefaultReceiveStoreId(), INVENTORY_STORE.MAIN);
    const uiSrc = fs.readFileSync("app/components/StoresUI.jsx", "utf8");
    assert.ok(uiSrc.includes("storeId: getDefaultReceiveStoreId()"));
  });

  test("15-17. Movement requests include storeId/itemId, serializeMovement preserves consumingStation, and audits route allows Store actions", () => {
    const movUrl = buildStoreMovementsQuery({ storeId: INVENTORY_STORE.JEBENA, itemId: "item-1", limit: 50 });
    assert.equal(movUrl, "/api/inventory/movements?limit=50&storeId=JEBENA&itemId=item-1");

    const serialized = serializeMovement({
      _id: "mov1",
      item: "item-1",
      storeId: "MAIN",
      consumingStation: "HOT_DRINK",
      type: "OUT",
      quantity: 2,
      reason: "SaleDeduction",
    });
    assert.equal(serialized.consumingStation, "HOT_DRINK");
    assert.equal(serialized.storeId, "MAIN");

    const legacySerialized = serializeMovement({
      _id: "mov2",
      item: "item-1",
      type: "OUT",
      quantity: 1,
      reason: "SaleDeduction",
    });
    assert.equal(legacySerialized.consumingStation, null);

    const movementsRouteSrc = fs.readFileSync("app/api/inventory/movements/route.js", "utf8");
    assert.ok(movementsRouteSrc.includes("normalizeInventoryStore(rawStoreId)"));
    assert.ok(movementsRouteSrc.includes("{ storeId: normStore }"));
    assert.ok(movementsRouteSrc.includes("{ fromStore: normStore }"));
    assert.ok(movementsRouteSrc.includes("{ toStore: normStore }"));

    const auditsRouteSrc = fs.readFileSync("app/api/inventory/audits/route.js", "utf8");
    assert.ok(auditsRouteSrc.includes('"TRANSFER"'));
    assert.ok(auditsRouteSrc.includes('"STOCK_ADJUSTED"'));
    assert.ok(auditsRouteSrc.includes('"STORES_ENABLED"'));
  });

  test("18-33. unwrapApiEnvelope handles nested { success: true, data }, legacy shapes, failures, empty arrays, and StoresUI.jsx calls unwrapApiEnvelope", () => {
    // 1. Nested item catalog response unwraps correctly
    const itemsEnvelope = {
      success: true,
      data: {
        count: 3,
        totalCount: 3,
        page: 1,
        limit: 100,
        totalPages: 1,
        hasMore: false,
        items: sampleItems,
      },
      error: null,
    };
    const itemsSnapshot = JSON.stringify(itemsEnvelope);
    const unwrappedItems = unwrapApiEnvelope(itemsEnvelope);
    assert.equal(unwrappedItems.items.length, 3);
    assert.equal(unwrappedItems.totalCount, 3);
    assert.equal(unwrappedItems.page, 1);
    assert.equal(unwrappedItems.totalPages, 1);
    assert.equal(unwrappedItems.hasMore, false);
    assert.equal(JSON.stringify(itemsEnvelope), itemsSnapshot);

    // 2. Legacy unwrapped response remains compatible
    const legacyShape = { items: [sampleItems[0]], count: 1 };
    assert.deepEqual(unwrapApiEnvelope(legacyShape), legacyShape);

    // 3. Failed response is never converted into successful empty data
    assert.throws(
      () => unwrapApiEnvelope({ success: false, data: null, error: "Forbidden" }),
      /Forbidden/
    );
    assert.throws(() => unwrapApiEnvelope(null), /Invalid API response/);
    assert.throws(() => unwrapApiEnvelope(undefined), /Invalid API response/);

    // 4-5. Empty items: [] and totalCount: 0 are preserved
    const emptyEnvelope = {
      success: true,
      data: { count: 0, totalCount: 0, page: 1, limit: 100, totalPages: 1, hasMore: false, items: [] },
      error: null,
    };
    const emptyUnwrapped = unwrapApiEnvelope(emptyEnvelope);
    assert.deepEqual(emptyUnwrapped.items, []);
    assert.equal(emptyUnwrapped.totalCount, 0);

    // 6-9. Nested suppliers, movements, audits, and enable-stores unwrapping
    assert.equal(
      unwrapApiEnvelope({ success: true, data: { suppliers: [{ _id: "sup1", name: "Ethio" }] }, error: null }).suppliers.length,
      1
    );
    assert.equal(
      unwrapApiEnvelope({ success: true, data: { movements: [{ _id: "mov1" }] }, error: null }).movements.length,
      1
    );
    assert.equal(
      unwrapApiEnvelope({ success: true, data: { audits: [{ _id: "aud1", action: "TRANSFER" }] }, error: null }).audits.length,
      1
    );
    assert.equal(
      unwrapApiEnvelope({ success: true, data: { item: { _id: "item-1", stores: {} }, replayed: false }, error: null }).item._id,
      "item-1"
    );

    // 10. KITCHEN, BARISTA, and JEBENA items remain selectable in catalog & selector labels
    for (const group of ["KITCHEN", "BARISTA", "JEBENA"]) {
      const match = unwrappedItems.items.find((it) => it.stockGroup === group);
      assert.ok(match, `Expected item for stockGroup ${group}`);
      const label = formatStoreOperationOptionLabel(match, INVENTORY_STORE.MAIN);
      assert.ok(label.includes(match.name));
    }

    // 14. StoresUI.jsx uses unwrapApiEnvelope across all handlers and keeps error states distinct
    const uiSrc = fs.readFileSync("app/components/StoresUI.jsx", "utf8");
    const unwrapMatches = uiSrc.match(/unwrapApiEnvelope\(/g) || [];
    assert.ok(unwrapMatches.length >= 9, `Expected >= 9 unwrapApiEnvelope calls in StoresUI.jsx, got ${unwrapMatches.length}`);
    assert.ok(uiSrc.includes("setSuppliersError("));
  });

  test("WP-STORE-UI-SIMPLIFY-AM-1: Simplified header, no How Stores Work/subtitle/icon/jargon, complete EN & AM localization", () => {
    const uiSrc = fs.readFileSync("app/components/StoresUI.jsx", "utf8");

    // 1-4. Removed "How Stores Work", old subtitle, old header prefix icon; kept simple page title
    assert.ok(!uiSrc.includes("How Stores Work"), "How Stores Work button must be removed");
    assert.ok(!uiSrc.includes("showGuide"), "showGuide state/section must be removed");
    assert.ok(!uiSrc.includes("Store Operational Guide"), "Operational guide section must be removed");
    assert.ok(!uiSrc.includes("Physical Stock Custody & Store Operations"), "Old subtitle must be removed");
    assert.ok(!uiSrc.includes("IconBuildingStore"), "Decorative header prefix icon must be removed");
    assert.ok(uiSrc.includes("{t('storePageTitle')}"), "Simple translated page title must remain");

    // 5. No backend/API/database implementation jargon in user-visible UI (strip code comments)
    const visibleSrc = uiSrc.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!visibleSrc.includes("canonical catalog"), "Jargon 'canonical catalog' must not appear in UI");
    assert.ok(!visibleSrc.includes("canonical items"), "Jargon 'canonical items' must not appear in UI");
    assert.ok(!visibleSrc.includes("Not Store-Enabled (Legacy)"), "Jargon '(Legacy)' must not appear in UI");
    assert.ok(!visibleSrc.includes("Audit Trail"), "Jargon 'Audit Trail' must not appear in UI");

    // 6-9. Every store* key used in StoresUI.jsx exists in both EN and AM translations with non-empty values
    const usedStoreKeys = [...new Set((uiSrc.match(/t\(['"`](store[A-Za-z0-9_]+)['"`]\)/g) || []).map((m) => m.slice(3, -2)))];
    assert.ok(usedStoreKeys.length >= 50, `Expected >= 50 store* translation keys, found ${usedStoreKeys.length}`);
    for (const key of usedStoreKeys) {
      assert.equal(typeof translations.en[key], "string", `Missing EN translation for ${key}`);
      assert.ok(translations.en[key].trim().length > 0, `Empty EN translation for ${key}`);
      assert.equal(typeof translations.am[key], "string", `Missing AM translation for ${key}`);
      assert.ok(translations.am[key].trim().length > 0, `Empty AM translation for ${key}`);
    }

    // Verify required Amharic terminology
    assert.equal(translations.am.storePageTitle, "የመጋዘን አስተዳደር");
    assert.equal(translations.am.storeName_MAIN, "ዋና መጋዘን");
    assert.equal(translations.am.storeName_KITCHEN, "የማብሰያ መጋዘን");
    assert.equal(translations.am.storeName_BARISTA, "የቡና መጋዘን");
    assert.equal(translations.am.storeName_JEBENA, "የጀበና ቡና መጋዘን");
    assert.equal(translations.am.storeActionReceive, "እቃ መቀበል");
    assert.equal(translations.am.storeActionTransfer, "እቃ ማስተላለፍ");
    assert.equal(translations.am.storeActionAdjust, "ክምችት ማስተካከል");
    assert.equal(translations.am.storeActionWaste, "ብክነት መመዝገብ");
    assert.equal(translations.am.storeColOnHand, "በእጅ ያለ ክምችት");
    assert.equal(translations.am.storeColAvailable, "ሊጠቀሙበት የሚችሉት");
    assert.equal(translations.am.storeColReserved, "ለትዕዛዝ የተያዘ");
    assert.equal(translations.am.storeNoPhysicalStock, "በዚህ መጋዘን ውስጥ ክምችት የለም");
    assert.equal(translations.am.storeStockedCount, "ክምችት ያላቸው");
    assert.equal(translations.am.storeEnabledCatalogCount, "በመጋዘን የተመዘገቡ");
  });

  test("WP-STORE-HEADER-SHAPE-1: Store Management header background shape matches Manager Reports", () => {
    const reportsSrc = fs.readFileSync("app/manager/reports/page.js", "utf8");
    const storesSrc = fs.readFileSync("app/components/StoresUI.jsx", "utf8");

    const reportsHeaderMatch = reportsSrc.match(/<header className="([^"]+)"/);
    const storesHeaderMatch = storesSrc.match(/<header className="([^"]+)"/);
    assert.ok(reportsHeaderMatch, "Manager Reports must have <header className=...>");
    assert.ok(storesHeaderMatch, "StoresUI must have <header className=...>");
    assert.equal(
      storesHeaderMatch[1].replace(/\s+/g, " ").trim(),
      reportsHeaderMatch[1].replace(/\s+/g, " ").trim()
    );
    assert.ok(storesSrc.includes("{t('storePageTitle')}"));
  });
});
