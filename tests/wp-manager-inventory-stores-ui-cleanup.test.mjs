import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  isRawBackendId,
  safeManagerText,
  formatManagerCategory,
  formatManagerPolicyLabel,
  formatManagerStationLabel,
  formatManagerAuditAction,
  formatMovementItemDisplay,
  formatAuditItemDisplay,
  formatAuditActorDisplay,
  formatExtraOptionDisplay,
  formatExtraRowDisplay,
} from "../lib/managerUiSanitize.js";
import { translations as TRANSLATIONS } from "../lib/translations.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("WP-MANAGER-INVENTORY-STORES-UI-BACKEND-TEXT-CLEANUP-1", () => {
  const id1 = "6adb1f948b062aef28c08e7b";
  const id2 = "6a9624fbba52f481a6966297";
  const id3 = "6b0123456789abcdef012345";

  test("sanitizes full, wrapped, and matching internal ObjectIds while preserving valid business text", () => {
    assert.equal(isRawBackendId(id1), true);
    assert.equal(isRawBackendId(`ObjectId("${id2}")`), true);
    assert.equal(isRawBackendId("custom-ref-99", ["custom-ref-99"]), true);
    assert.equal(isRawBackendId("Cafe Coffee Beans"), false);
    assert.equal(safeManagerText("Cafe Coffee Beans", "Unavailable"), "Cafe Coffee Beans");
    assert.equal(safeManagerText(id1, "Unavailable"), "Unavailable");
    assert.equal(safeManagerText("null", "Unavailable"), "Unavailable");
    assert.equal(safeManagerText("undefined", "Unavailable"), "Unavailable");
  });

  test("prevents raw ObjectIds in Inventory & Stores movement, audit, category, and actor displays", () => {
    const items = [{ _id: id2, name: "Cooking Oil", unit: "L", category: id1 }];

    // 1. Store/Inventory movement item not on current page (raw ObjectId in m.item)
    const movUnresolvedEn = formatMovementItemDisplay(
      { _id: "m1", item: id1, quantity: 5 },
      items,
      TRANSLATIONS.en.invUnavailable
    );
    const movUnresolvedAm = formatMovementItemDisplay(
      { _id: "m1", item: id1, quantity: 5 },
      items,
      TRANSLATIONS.am.invUnavailable
    );
    assert.equal(movUnresolvedEn, "Unavailable");
    assert.equal(movUnresolvedAm, TRANSLATIONS.am.invUnavailable);

    // 2. Resolved movement item returns real name
    const movResolved = formatMovementItemDisplay(
      { _id: "m2", item: id2, quantity: 3 },
      items,
      TRANSLATIONS.en.invUnavailable
    );
    assert.equal(movResolved, "Cooking Oil");

    // 3. Audit item & actor sanitization
    assert.equal(
      formatAuditItemDisplay({ _id: "a1", item: id3 }, items, "Unavailable"),
      "Unavailable"
    );
    assert.equal(formatAuditActorDisplay({ actor: id1 }, "System"), "System");
    assert.equal(formatAuditActorDisplay({ actorName: "Abebe", actor: id1 }, "System"), "Abebe");

    // 4. Category sanitization
    assert.equal(formatManagerCategory(id1, "—"), "—");
    assert.equal(formatManagerCategory({ _id: id1, name: "Produce" }, "—"), "Produce");

    const rendered = [movUnresolvedEn, movUnresolvedAm, movResolved].join("\n");
    for (const rawId of [id1, id2, id3, id1.slice(-6), id2.slice(-6), id3.slice(-6)]) {
      assert.equal(rendered.includes(rawId), false);
    }
  });

  test("formats policy, station, and audit action enums cleanly in English and Amharic", () => {
    const tEn = (k) => TRANSLATIONS.en[k];
    const tAm = (k) => TRANSLATIONS.am[k];

    assert.equal(formatManagerPolicyLabel("TRACKED", tEn), "Tracked");
    assert.equal(formatManagerPolicyLabel("UNKNOWN", tEn), tEn("invUnknown") || "Needs review");
    assert.equal(formatManagerPolicyLabel("TRACKED", tAm), TRANSLATIONS.am.invTracked);

    assert.equal(formatManagerStationLabel("HOT_DRINK", tEn), tEn("invStockGroupJebena") || "Jebena Buna");
    assert.equal(formatManagerStationLabel("KITCHEN", tAm), TRANSLATIONS.am.invStockGroupKitchen);

    assert.equal(formatManagerAuditAction("STOCK_RECEIVED", tEn), "Receive Stock");
    assert.equal(formatManagerAuditAction("STORE_TRANSFERRED", tEn), "Transfer");
  });

  test("InventoryUI.jsx and StoresUI.jsx wire sanitizers and contain no truncated ID slices or raw m.item fallbacks", () => {
    const invSrc = readRepoFile("app/components/InventoryUI.jsx");
    const storesSrc = readRepoFile("app/components/StoresUI.jsx");

    // No truncated ID fallbacks or raw m.item/a.item fallbacks
    assert.equal(invSrc.includes("String(itemId).slice(-6)"), false);
    assert.equal(invSrc.includes("String(selection.selectedId).slice(-6)"), false);
    assert.equal(invSrc.includes("String(ing.inventoryItemId).slice(-4)"), false);
    assert.equal(invSrc.includes("String(m.refOrderId).slice(-6)"), false);
    assert.equal(invSrc.includes("matchedItem?.name || a.itemName || a.item"), false);
    assert.equal(invSrc.includes("? getMenuDisplayName(r.menuItem, lang) : r.menuItemId"), false);
    assert.equal(storesSrc.includes("it?.name || m.item"), false);

    // Sanitizers wired
    assert.match(invSrc, /formatAuditItemDisplay/);
    assert.match(invSrc, /formatAuditActorDisplay/);
    assert.match(invSrc, /formatManagerPolicyLabel/);
    assert.match(storesSrc, /formatMovementItemDisplay/);
    assert.match(storesSrc, /formatManagerCategory/);
    assert.match(storesSrc, /formatManagerStationLabel/);
    assert.match(storesSrc, /formatManagerAuditAction/);
  });

  test("defines invUnavailable in both EN and AM translations", () => {
    assert.equal(TRANSLATIONS.en.invUnavailable, "Unavailable");
    assert.ok(TRANSLATIONS.am.invUnavailable);
  });

  test("WP-MANAGER-UI-BACKEND-ID-LEAKAGE-ROOT-CAUSE-FIX-2: Extra designation & Inventory movements never render raw ObjectIds while preserving business guidance and internal IDs", () => {
    const id1 = "6adb1f948b062aef28c08e7b";
    const id2 = "6a9624fbba52f481a6966297";
    const id3 = "6a9e08fde181fd8bca085a3e";
    const id4 = "6b0123456789abcdef012345";

    const invSrc = readRepoFile("app/components/InventoryUI.jsx");

    // 1. Defective Linked Stock (${formState.inventoryItemId}) and raw m.item fallbacks are gone
    assert.equal(invSrc.includes("Linked Stock (${formState.inventoryItemId})"), false);
    assert.equal(invSrc.includes("|| m.item || '—'"), false);
    assert.match(invSrc, /formatExtraOptionDisplay\(/);
    assert.match(invSrc, /formatExtraRowDisplay\(/);
    assert.match(invSrc, /formatMovementItemDisplay\(/);

    // 2. Extra approval sentence explicitly removed by WP-INVENTORY-UNTRACKED-RECIPES-MENU-INVENTORY-UI-CLEANUP-1
    assert.equal(
      invSrc.includes(
        "Approve existing Kitchen, Barista, or Jebena stock items for Waiter Extra selection. Extras use the canonical InventoryItem balance and unit."
      ),
      false
    );

    // 3. Unresolved / null / undefined Extra option returns neutral fallback, never raw ID
    assert.equal(
      formatExtraOptionDisplay(null, id1, { unavailableLabel: TRANSLATIONS.en.invUnavailable }),
      "Unavailable"
    );
    assert.equal(
      formatExtraOptionDisplay(null, id2, { unavailableLabel: TRANSLATIONS.am.invUnavailable }),
      TRANSLATIONS.am.invUnavailable
    );
    assert.equal(
      formatExtraOptionDisplay(undefined, id3, { unavailableLabel: "Unavailable" }),
      "Unavailable"
    );

    // 4. Resolved Extra option renders business name, unit, and group
    const resolvedOption = formatExtraOptionDisplay(
      { _id: id4, name: "Extra Cheese", unit: "g", stockGroupLabel: "Kitchen" },
      id4,
      { unavailableLabel: "Unavailable" }
    );
    assert.equal(resolvedOption, "Extra Cheese · g · Kitchen (Current)");

    // 5. Extra table row & modal title sanitize unresolved or ID-valued names
    const unresolvedRow = formatExtraRowDisplay(
      { _id: id1, inventoryItemId: id2, name: id2 },
      null,
      { unavailableLabel: "Unavailable" }
    );
    assert.equal(unresolvedRow.title, "Unavailable");

    const resolvedRow = formatExtraRowDisplay(
      { _id: id3, inventoryItemId: id4, name: "Avocado" },
      { _id: id4, name: "Avocado" },
      { unavailableLabel: "Unavailable" }
    );
    assert.equal(resolvedRow.title, "Avocado");

    // 6. Inventory movement with unresolved ObjectId item
    const movDisplay = formatMovementItemDisplay(
      { _id: "m1", item: id1, quantity: 2 },
      [],
      TRANSLATIONS.en.invUnavailable
    );
    assert.equal(movDisplay, "Unavailable");

    const renderedOutputs = [
      resolvedOption,
      unresolvedRow.title,
      resolvedRow.title,
      movDisplay,
    ].join("\n");
    for (const rawId of [id1, id2, id3, id4]) {
      assert.equal(renderedOutputs.includes(rawId), false);
    }
  });
});
