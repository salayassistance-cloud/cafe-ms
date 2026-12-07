// tests/wp3-5-1-reconciliation-rules.test.mjs — WP-3.5.1 Pure Reconciliation Rules Test Suite
//
// DB-Free verification of pure reconciliation planning foundation:
// 1. Demand normalization identity
// 2. Exact demand merging
// 3. Deterministic merging order
// 4. Station provenance retention
// 5. Conflicting station fail-closed (OD-3.3-02)
// 6. Invalid quantity rejection
// 7. Invalid item identity rejection
// 8. Same-store allocation stickiness
// 9. Quantity increase planning (same store)
// 10. Quantity decrease planning (same store)
// 11. New item demand planning
// 12. Removed item planning
// 13. Full-demand alternative-store reallocation (OD-3.3-01)
// 14. No-store-splitting behavior
// 15. Shortage planning under existing policy
// 16. Allocation epoch behavior for reallocation (epoch + 1)
// 17. Allocation identity transition requirements
// 18. Existing allocation identity preservation for same-store changes
// 19. Missing inventory item snapshot fail-closed
// 20. Legacy inventory planning compatibility (stores: null)
// 21. Deterministic mutation sorting (${itemId}:${storeId})
// 22. Input immutability
// 23. Deterministic repeated plan results
// 24. Invalid store availability handling
// 25. Cross-station shared-item conflict

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  normalizeAndMergeRequirements,
  planReconciliation,
  mintAllocationId,
} from "../lib/inventoryReservationRules.js";

describe("WP-3.5.1 Pure Reconciliation Planning Rules & Reallocation Foundation", () => {
  const ORDER_ID = "674000000000000000000001";
  const ITEM_A = "67400000000000000000000a";
  const ITEM_B = "67400000000000000000000b";
  const ITEM_C = "67400000000000000000000c";

  test("1. Demand normalization identity: trims and normalizes unit and id", () => {
    const raw = [
      { inventoryItemId: "  " + ITEM_A + "  ", unit: "  KG  ", requiredQuantity: 2.5, station: "kitchen" },
    ];
    const { items, unresolved } = normalizeAndMergeRequirements(raw);
    assert.equal(unresolved.length, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].inventoryItemId, ITEM_A);
    assert.equal(items[0].unit, "kg");
    assert.equal(items[0].station, "KITCHEN");
    assert.equal(items[0].requiredQuantity, 2.5);
  });

  test("2. Exact demand merging: consolidates multiple lines of same item and unit", () => {
    const raw = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 1.25, station: "KITCHEN" },
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2.75, station: "KITCHEN" },
    ];
    const { items, unresolved } = normalizeAndMergeRequirements(raw);
    assert.equal(unresolved.length, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].requiredQuantity, 4.0);
  });

  test("3. Deterministic merging order: sorts alphabetically by itemId:unit", () => {
    const raw = [
      { inventoryItemId: ITEM_B, unit: "kg", requiredQuantity: 1 },
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2 },
      { inventoryItemId: ITEM_C, unit: "ltr", requiredQuantity: 3 },
    ];
    const { items } = normalizeAndMergeRequirements(raw);
    assert.deepEqual(
      items.map((it) => it.inventoryItemId),
      [ITEM_A, ITEM_B, ITEM_C]
    );
  });

  test("4. Station provenance retention: preserves originating station", () => {
    const raw = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 1, station: "BARISTA" },
    ];
    const { items } = normalizeAndMergeRequirements(raw);
    assert.equal(items[0].station, "BARISTA");
  });

  test("5. Station-scoped identity: multiple stations for same item remain separate requirements", () => {
    const raw = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 1, station: "KITCHEN" },
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2, station: "BARISTA" },
    ];
    const { items, unresolved, conflicts } = normalizeAndMergeRequirements(raw);
    assert.equal(conflicts.length, 0);
    assert.equal(unresolved.length, 0);
    assert.equal(items.length, 2);
    assert.equal(items[0].station, "BARISTA");
    assert.equal(items[0].requiredQuantity, 2);
    assert.equal(items[1].station, "KITCHEN");
    assert.equal(items[1].requiredQuantity, 1);
  });

  test("6. Invalid quantity rejection: negative or non-finite quantities generate unresolved errors", () => {
    const raw = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: -1 },
      { inventoryItemId: ITEM_B, unit: "kg", requiredQuantity: NaN },
    ];
    const { unresolved } = normalizeAndMergeRequirements(raw);
    assert.equal(unresolved.length, 2);
  });

  test("7. Invalid item identity rejection: missing inventoryItemId is rejected", () => {
    const raw = [{ unit: "kg", requiredQuantity: 5 }];
    const { unresolved } = normalizeAndMergeRequirements(raw);
    assert.ok(unresolved.length > 0);
  });

  test("8. Same-store allocation stickiness: retains existing store if it can cover new demand", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 50, reserved: 0 },
          KITCHEN: { onHand: 20, reserved: 5 }, // 15 available + 5 held = 20 available for this order
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "KITCHEN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 5,
      },
    ];
    const newRequirements = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 10, station: "KITCHEN" },
    ];

    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements,
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.status, "RESERVED");
    assert.equal(plan.items[0].storeId, "KITCHEN");
    assert.equal(plan.items[0].reservedQuantity, 10);
    assert.equal(plan.epochIncrement, false);
  });

  test("9. Quantity increase planning (same store): plans RESERVE delta with version bump", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 10, reserved: 2 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "MAIN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 2,
        reservedQuantity: 2,
      },
    ];
    const newRequirements = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 5, station: "MAIN" },
    ];

    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements,
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.mutations.length, 1);
    const mut = plan.mutations[0];
    assert.equal(mut.action, "RESERVE");
    assert.equal(mut.quantity, 3); // 5 - 2 = 3
    assert.equal(mut.storeId, "MAIN");
    assert.equal(mut.version, 3);
  });

  test("10. Quantity decrease planning (same store): plans RELEASE delta with version bump", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 10, reserved: 6 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "MAIN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 6,
      },
    ];
    const newRequirements = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2, station: "MAIN" },
    ];

    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements,
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.mutations.length, 1);
    const mut = plan.mutations[0];
    assert.equal(mut.action, "RELEASE");
    assert.equal(mut.quantity, 4); // 6 - 2 = 4
    assert.equal(mut.storeId, "MAIN");
    assert.equal(mut.version, 2);
  });

  test("11. New item demand planning: creates new allocation at current epoch, version 1", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 20, reserved: 0 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentEpoch: 1,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 7, station: "MAIN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].allocationId, `ALC:${ORDER_ID}:${ITEM_A}:MAIN:1`);
    assert.equal(plan.items[0].version, 1);
    assert.equal(plan.items[0].reservedQuantity, 7);
    assert.equal(plan.mutations.length, 1);
    assert.equal(plan.mutations[0].action, "RESERVE");
    assert.equal(plan.mutations[0].quantity, 7);
  });

  test("12. Removed item planning: plans complete release and retains zeroed historical record", () => {
    const invSnapshots = {};
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "BARISTA",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 4,
        unit: "kg",
      },
    ];

    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements: [], // ITEM_A removed
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.mutations.length, 1);
    const mut = plan.mutations[0];
    assert.equal(mut.action, "RELEASE");
    assert.equal(mut.quantity, 4);
    assert.equal(mut.storeId, "BARISTA");

    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].inventoryItemId, ITEM_A);
    assert.equal(plan.items[0].reservedQuantity, 0);
  });

  test("13. Full-demand alternative-store reallocation (OD-3.3-01): old store releases, new store reserves, epoch increments", () => {
    // Current hold: KITCHEN has 3. New requirement: 8.
    // KITCHEN only has 3 total onHand. But BARISTA has 15 onHand.
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 0, reserved: 0 },
          KITCHEN: { onHand: 3, reserved: 3 }, // 0 available after hold
          BARISTA: { onHand: 15, reserved: 0 }, // 15 available
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "KITCHEN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 3,
      },
    ];
    const newRequirements = [
      { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 8, station: "KITCHEN" },
    ];

    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentEpoch: 1,
      currentItems,
      newRequirements,
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.epochIncrement, true);
    assert.equal(plan.nextEpoch, 2);
    assert.equal(plan.status, "RESERVED");

    // Allocation should be at epoch 2
    assert.equal(plan.items[0].allocationId, `ALC:${ORDER_ID}:${ITEM_A}:KITCHEN:2`);
    assert.equal(plan.items[0].storeId, "BARISTA");
    assert.equal(plan.items[0].reservedQuantity, 8);
    assert.equal(plan.items[0].version, 1);

    // Two mutations: 1 RELEASE from KITCHEN (qty: 3), 1 RESERVE in BARISTA (qty: 8)
    assert.equal(plan.mutations.length, 2);
    const releaseMut = plan.mutations.find((m) => m.action === "RELEASE");
    const reserveMut = plan.mutations.find((m) => m.action === "RESERVE");

    assert.equal(releaseMut.storeId, "KITCHEN");
    assert.equal(releaseMut.quantity, 3);
    assert.equal(reserveMut.storeId, "BARISTA");
    assert.equal(reserveMut.quantity, 8);
  });

  test("14. No-store-splitting behavior: does not split demand across stores when none fully covers", () => {
    // Required: 10. KITCHEN has 4, BARISTA has 5, MAIN has 6.
    // No single store covers 10.
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 6, reserved: 0 },
          KITCHEN: { onHand: 4, reserved: 0 },
          BARISTA: { onHand: 5, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 10, station: "KITCHEN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    // Partial hold in preferred store KITCHEN (4), shortage is 6.
    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.items[0].storeId, "KITCHEN");
    assert.equal(plan.items[0].reservedQuantity, 4);
    assert.equal(plan.items[0].shortageQuantity, 6);
  });

  test("15. Shortage planning under existing policy: sets status INSUFFICIENT_STOCK and reports shortage", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 2, reserved: 0 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 5, station: "MAIN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.items[0].reservedQuantity, 2);
    assert.equal(plan.items[0].shortageQuantity, 3);
  });

  test("16. Allocation epoch behavior for reallocation: increments epoch from 3 to 4", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 20, reserved: 0 },
          KITCHEN: { onHand: 2, reserved: 2 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "KITCHEN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:3`,
        version: 1,
        reservedQuantity: 2,
      },
    ];
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentEpoch: 3,
      currentItems,
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 10, station: "KITCHEN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.epochIncrement, true);
    assert.equal(plan.nextEpoch, 4);
    assert.equal(plan.items[0].allocationId, `ALC:${ORDER_ID}:${ITEM_A}:KITCHEN:4`);
  });

  test("17. Allocation identity transition requirements: new allocation starts at version 1", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 20, reserved: 0 },
          KITCHEN: { onHand: 1, reserved: 1 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "KITCHEN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 4, // Was at version 4 before reallocation
        reservedQuantity: 1,
      },
    ];
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentEpoch: 1,
      currentItems,
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 5, station: "KITCHEN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.items[0].version, 1);
  });

  test("18. Existing allocation identity preservation for same-store changes: preserves allocationId", () => {
    const invSnapshots = {
      [ITEM_A]: {
        stores: {
          MAIN: { onHand: 10, reserved: 2 },
          KITCHEN: { onHand: 0, reserved: 0 },
          BARISTA: { onHand: 0, reserved: 0 },
          JEBENA: { onHand: 0, reserved: 0 },
        },
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: "MAIN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 2,
        reservedQuantity: 2,
      },
    ];
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 4, station: "MAIN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.items[0].allocationId, `ALC:${ORDER_ID}:${ITEM_A}:1`);
    assert.equal(plan.items[0].version, 3);
  });

  test("19. Missing inventory item snapshot fail-closed: reports unresolved error", () => {
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [{ inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2 }],
      inventorySnapshots: {}, // Missing ITEM_A
    });

    assert.equal(plan.unresolved, true);
    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.ok(plan.unresolvedReasons[0].includes("not found in inventory snapshot"));
  });

  test("20. Legacy inventory planning compatibility (stores: null): plans legacy reservations", () => {
    const invSnapshots = {
      [ITEM_A]: {
        currentStock: 20,
        reservedStock: 5,
        stores: null, // Legacy item
      },
    };
    const currentItems = [
      {
        inventoryItemId: ITEM_A,
        storeId: null,
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 5,
      },
    ];
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems,
      newRequirements: [{ inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 8 }],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.status, "RESERVED");
    assert.equal(plan.items[0].storeId, null);
    assert.equal(plan.items[0].reservedQuantity, 8);
    assert.equal(plan.mutations[0].action, "RESERVE");
    assert.equal(plan.mutations[0].quantity, 3);
    assert.equal(plan.mutations[0].storeId, null);
  });

  test("21. Deterministic mutation sorting: sorts lexicographically by itemId:storeId", () => {
    const invSnapshots = {
      [ITEM_B]: { stores: { MAIN: { onHand: 10, reserved: 0 }, KITCHEN: { onHand: 0, reserved: 0 }, BARISTA: { onHand: 0, reserved: 0 }, JEBENA: { onHand: 0, reserved: 0 } } },
      [ITEM_A]: { stores: { KITCHEN: { onHand: 10, reserved: 0 }, MAIN: { onHand: 0, reserved: 0 }, BARISTA: { onHand: 0, reserved: 0 }, JEBENA: { onHand: 0, reserved: 0 } } },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: ITEM_B, unit: "kg", requiredQuantity: 1, station: "MAIN" },
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 1, station: "KITCHEN" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.mutations.length, 2);
    // ITEM_A comes before ITEM_B alphabetically
    assert.equal(plan.mutations[0].itemId, ITEM_A);
    assert.equal(plan.mutations[1].itemId, ITEM_B);
  });

  test("22. Input immutability: does not mutate currentItems or newRequirements objects", () => {
    const currentItems = Object.freeze([
      Object.freeze({
        inventoryItemId: ITEM_A,
        storeId: "MAIN",
        allocationId: `ALC:${ORDER_ID}:${ITEM_A}:1`,
        version: 1,
        reservedQuantity: 2,
        unit: "kg",
      }),
    ]);
    const newRequirements = Object.freeze([
      Object.freeze({
        inventoryItemId: ITEM_A,
        unit: "kg",
        requiredQuantity: 5,
      }),
    ]);
    const invSnapshots = {
      [ITEM_A]: {
        stores: { MAIN: { onHand: 10, reserved: 2 } },
      },
    };

    assert.doesNotThrow(() => {
      planReconciliation({
        orderId: ORDER_ID,
        currentItems,
        newRequirements,
        inventorySnapshots: invSnapshots,
      });
    });
  });

  test("23. Deterministic repeated plan results: identical inputs produce identical plans", () => {
    const invSnapshots = {
      [ITEM_A]: { stores: { MAIN: { onHand: 10, reserved: 0 } } },
    };
    const params = {
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [{ inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 3 }],
      inventorySnapshots: invSnapshots,
    };

    const plan1 = planReconciliation(params);
    const plan2 = planReconciliation(params);
    assert.deepEqual(plan1, plan2);
  });

  test("24. Invalid store availability handling: missing stores object handled defensively", () => {
    const invSnapshots = {
      [ITEM_A]: { stores: { MAIN: null } },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [{ inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 3, station: "MAIN" }],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.items[0].reservedQuantity, 0);
    assert.equal(plan.items[0].shortageQuantity, 3);
  });

  test("25. Cross-station OWN_STATION item conflict: fail-closed with zero mutations", () => {
    const invSnapshots = {
      [ITEM_A]: { stockGroup: "KITCHEN", stockAccess: "OWN_STATION", stores: { MAIN: { onHand: 100, reserved: 0 } } },
    };
    const plan = planReconciliation({
      orderId: ORDER_ID,
      currentItems: [],
      newRequirements: [
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 2, station: "KITCHEN" },
        { inventoryItemId: ITEM_A, unit: "kg", requiredQuantity: 3, station: "BARISTA" },
      ],
      inventorySnapshots: invSnapshots,
    });

    assert.equal(plan.status, "INSUFFICIENT_STOCK");
    assert.equal(plan.unresolved, true);
    assert.equal(plan.mutations.length, 0);
    assert.ok(plan.conflicts.length > 0);
  });
});
