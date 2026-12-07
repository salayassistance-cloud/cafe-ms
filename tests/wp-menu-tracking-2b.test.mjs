import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { register } from "node:module";
import mongoose from "mongoose";
import { versionMatches } from "./helpers/policy-version-fakes.mjs";

register(new URL("./helpers/pos-phase25-loader.mjs", import.meta.url));

const {
  beginTrackedRecipeSetup,
  MENU_POLICY_ERROR_CODES,
  OPEN_ORDER_STATUSES,
} = await import("../lib/menuInventoryPolicyService.js");
const { hasPendingMenuItemEdits } = await import("../lib/inventoryPolicy.js");
const {
  buildReconciledMenuItemSnapshot,
  runConfigureRecipeWorkflow,
  runCreateTrackedNavigation,
} = await import("../lib/menuCrudWorkflow.js");

const ITEM_ID = "507f1f77bcf86cd799439011";
const OTHER_ITEM_ID = "507f1f77bcf86cd799439012";
const STAFF_ID = "507f1f77bcf86cd799439099";

const oid = (id) => new mongoose.Types.ObjectId(String(id));

function menuDoc(policy, extra = {}) {
  return {
    _id: oid(ITEM_ID),
    targetStation: "KITCHEN",
    inventoryPolicy: policy,
    policyVersion: 0,
    name: { en: "Test Item" },
    ...extra,
  };
}

function chain(value, calls, name) {
  const read = () => (typeof value === "function" ? value() : value);
  const q = {
    session(s) {
      calls.sessions.push({ name, session: s });
      return q;
    },
    select() {
      return q;
    },
    limit() {
      return q;
    },
    lean: async () => read(),
  };
  return q;
}

function makeConn({
  item = menuDoc("UNTRACKED"),
  orders = [],
  menuItems = [],
  auditError = null,
  writeError = null,
  versionConflict = false,
} = {}) {
  const calls = {
    writes: [],
    audits: [],
    sessions: [],
    commits: 0,
    aborts: 0,
    persistedPolicy: item?.inventoryPolicy ?? null,
    persistedVersion: item?.policyVersion ?? 0,
  };

  let txPolicy = calls.persistedPolicy;
  let txVersion = calls.persistedVersion;
  let txAudits = [];

  const MenuItem = {
    findOne(filter) {
      const match =
        !item ||
        (filter?._id && String(filter._id) !== String(item._id)) ||
        (filter?.isDeleted?.$ne === true && item.isDeleted === true)
          ? null
          : item;
      return chain(() => match, calls, "menu.findOne");
    },
    find(filter) {
      let rows = menuItems.filter((m) => String(m._id) !== String(item?._id));
      if (filter?.isDeleted?.$ne === true) {
        rows = rows.filter((m) => m.isDeleted !== true);
      }
      return chain(() => rows, calls, "menu.find");
    },
    async findOneAndUpdate(filter, update, opts) {
      calls.writes.push({ filter, update, opts });
      if (writeError) throw writeError;
      if (versionConflict || !versionMatches(txVersion, filter?.policyVersion)) {
        return null;
      }
      if (update?.$set?.inventoryPolicy) {
        txPolicy = update.$set.inventoryPolicy;
      }
      if (update?.$set?.policyVersion !== undefined) {
        txVersion = update.$set.policyVersion;
      } else if (update?.$inc?.policyVersion) {
        txVersion += update.$inc.policyVersion;
      }
      return {
        ...item,
        inventoryPolicy: txPolicy,
        policyVersion: txVersion,
      };
    },
  };

  const Order = {
    find(filter) {
      if (filter?.status?.$in) {
        for (const s of filter.status.$in) {
          assert.ok(OPEN_ORDER_STATUSES.includes(s));
        }
      }
      const matched = orders.filter((order) => {
        if (!OPEN_ORDER_STATUSES.includes(order.status)) return false;
        const elem = filter?.items?.$elemMatch;
        if (!elem) return true;
        if (elem.itemId && elem.cancelled?.$ne === true) {
          return (order.items || []).some(
            (line) =>
              String(line.itemId) === String(elem.itemId) && line.cancelled !== true
          );
        }
        if (
          (elem.itemId === null ||
            (Array.isArray(elem.$or) && elem.$or.some((c) => c.itemId === null))) &&
          elem.cancelled?.$ne === true
        ) {
          return (order.items || []).some(
            (line) => line.itemId == null && line.cancelled !== true
          );
        }
        return false;
      });
      return chain(() => matched, calls, "order.find");
    },
  };

  const InventoryAudit = {
    async create(docs, opts) {
      if (auditError) throw auditError;
      const doc = Array.isArray(docs) ? docs[0] : docs;
      txAudits.push({ doc, opts });
      return docs;
    },
  };

  const conn = {
    models: {
      MenuItem,
      Order,
      InventoryAudit,
      Recipe: { find: () => chain(() => [], calls, "recipe.find") },
      InventoryItem: { find: () => chain(() => [], calls, "inv.find") },
    },
    async startSession() {
      let inTx = false;
      const session = {
        inTransaction() {
          return inTx;
        },
        startTransaction() {
          inTx = true;
          txPolicy = calls.persistedPolicy;
          txVersion = calls.persistedVersion;
          txAudits = [];
        },
        async commitTransaction() {
          inTx = false;
          calls.commits += 1;
          calls.persistedPolicy = txPolicy;
          calls.persistedVersion = txVersion;
          calls.audits.push(...txAudits);
        },
        async abortTransaction() {
          inTx = false;
          calls.aborts += 1;
          txPolicy = calls.persistedPolicy;
          txVersion = calls.persistedVersion;
          txAudits = [];
        },
        async withTransaction(fn) {
          session.startTransaction();
          try {
            const res = await fn();
            await session.commitTransaction();
            return res;
          } catch (err) {
            await session.abortTransaction();
            throw err;
          }
        },
        async endSession() {},
      };
      return session;
    },
  };

  return { conn, calls };
}

describe("WP-MENU-TRACKING-2B — beginTrackedRecipeSetup service behavior", () => {
  const managerActor = { staffId: STAFF_ID, role: "MANAGER" };

  test("rejects non-MANAGER / invalid actor and invalid MenuItem ID", async () => {
    const { conn } = makeConn();
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(conn, {
          menuItemId: ITEM_ID,
          actor: { staffId: STAFF_ID, role: "WAITER" },
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.UNAUTHORIZED && err.status === 403
    );

    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(conn, {
          menuItemId: "not-an-object-id",
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.INVALID_MENU_ITEM_ID
    );
  });

  test("rejects missing/deleted MenuItem and keeps EXTERNAL read-only", async () => {
    const missing = makeConn({ item: null });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(missing.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.MENU_ITEM_NOT_FOUND
    );

    const deleted = makeConn({ item: menuDoc("UNTRACKED", { isDeleted: true }) });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(deleted.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.MENU_ITEM_NOT_FOUND
    );

    const ext = makeConn({ item: menuDoc("EXTERNAL") });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(ext.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.HISTORICAL_POLICY_READ_ONLY
    );
    assert.equal(ext.calls.writes.length, 0);
    assert.equal(ext.calls.audits.length, 0);
  });

  test("returns no-op when MenuItem is already TRACKED", async () => {
    const { conn, calls } = makeConn({ item: menuDoc("TRACKED") });
    const res = await beginTrackedRecipeSetup(conn, {
      menuItemId: ITEM_ID,
      actor: managerActor,
    });
    assert.equal(res.changed, false);
    assert.equal(res.inventoryPolicy, "TRACKED");
    assert.equal(calls.writes.length, 0);
    assert.equal(calls.audits.length, 0);
  });

  test("rejects when an open order or ambiguous legacy open order exists", async () => {
    const open = makeConn({
      item: menuDoc("UNTRACKED"),
      orders: [
        {
          _id: oid("507f1f77bcf86cd799439021"),
          status: "PENDING",
          items: [{ itemId: oid(ITEM_ID), cancelled: false }],
        },
      ],
    });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(open.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.OPEN_ORDERS
    );

    const ambiguous = makeConn({
      item: menuDoc("UNTRACKED"),
      menuItems: [],
      orders: [
        {
          _id: oid("507f1f77bcf86cd799439022"),
          status: "PREPARING",
          items: [{ itemId: null, name: "Unknown Legacy Name", cancelled: false }],
        },
      ],
    });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(ambiguous.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.LEGACY_LINE_IDENTITY_UNRESOLVED
    );
  });

  test("transitions UNTRACKED -> TRACKED with policyVersion CAS and durable audit", async () => {
    const { conn, calls } = makeConn({ item: menuDoc("UNTRACKED", { policyVersion: 3 }) });
    const res = await beginTrackedRecipeSetup(conn, {
      menuItemId: ITEM_ID,
      actor: managerActor,
    });
    assert.equal(res.changed, true);
    assert.equal(res.inventoryPolicy, "TRACKED");
    assert.equal(calls.commits, 1);
    assert.equal(calls.persistedPolicy, "TRACKED");
    assert.equal(calls.persistedVersion, 4);
    assert.equal(calls.audits.length, 1);
    assert.equal(calls.audits[0].doc.afterSnapshot.resolvedPolicy, "TRACKED");
    assert.match(calls.audits[0].doc.reason, /RECIPE_SETUP/);
    assert.ok(calls.audits[0].opts.session);
  });

  test("aborts cleanly on policyVersion CAS conflict, audit failure, or write failure", async () => {
    const conflict = makeConn({ item: menuDoc("UNTRACKED"), versionConflict: true });
    await assert.rejects(() =>
      beginTrackedRecipeSetup(conflict.conn, {
        menuItemId: ITEM_ID,
        actor: managerActor,
      })
    );
    assert.equal(conflict.calls.persistedPolicy, "UNTRACKED");
    assert.equal(conflict.calls.audits.length, 0);

    const auditFail = makeConn({
      item: menuDoc("UNTRACKED"),
      auditError: new Error("audit down"),
    });
    await assert.rejects(
      () =>
        beginTrackedRecipeSetup(auditFail.conn, {
          menuItemId: ITEM_ID,
          actor: managerActor,
        }),
      (err) => err.code === MENU_POLICY_ERROR_CODES.AUDIT_WRITE_FAILED
    );
    assert.equal(auditFail.calls.aborts, 1);
    assert.equal(auditFail.calls.persistedPolicy, "UNTRACKED");
    assert.equal(auditFail.calls.audits.length, 0);

    const writeFail = makeConn({
      item: menuDoc("UNTRACKED"),
      writeError: new Error("write failed"),
    });
    await assert.rejects(() =>
      beginTrackedRecipeSetup(writeFail.conn, {
        menuItemId: ITEM_ID,
        actor: managerActor,
      })
    );
    assert.equal(writeFail.calls.aborts, 1);
    assert.equal(writeFail.calls.persistedPolicy, "UNTRACKED");
    assert.equal(writeFail.calls.audits.length, 0);
  });
});

describe("WP-MENU-TRACKING-2B — Partial-failure UI reconciliation & retry", () => {
  test("reconciles saved fields on updateMenuItem pass + setup fail, skips re-upload on retry, and navigates once", async () => {
    let items = [
      {
        _id: ITEM_ID,
        nameEn: "Old Name",
        nameAm: "Old",
        nameOm: "Old",
        descriptionEn: "Desc",
        descriptionAm: "",
        descriptionOm: "",
        price: 100,
        category: "cat1",
        targetStation: "KITCHEN",
        station: "KITCHEN",
        imageUrl: "/old.png",
        isSpecial: false,
        isNew: false,
        isAvailable: true,
        isFasting: false,
        isNonFasting: true,
        inventoryPolicy: "UNTRACKED",
      },
    ];
    let form = {
      nameEn: "New Name",
      nameAm: "Old",
      nameOm: "Old",
      descriptionEn: "Desc",
      descriptionAm: "",
      descriptionOm: "",
      price: "150",
      category: "cat1",
      isSpecial: false,
      isNew: false,
      isAvailable: true,
      isFasting: false,
      isNonFasting: true,
    };
    let imageFile = { name: "new.png" };
    let updateCalls = 0;
    let setupCalls = 0;
    let refreshCalls = 0;
    const navigations = [];
    const errors = [];

    const firstAttempt = await runConfigureRecipeWorkflow({
      editingId: ITEM_ID,
      hasEdits: hasPendingMenuItemEdits(items[0], form, "KITCHEN", imageFile),
      partialFailureMessagePrefix: "Menu item changes were saved, but Recipe setup could not be started.",
      updateMenuItemFn: async () => {
        updateCalls += 1;
        return { success: true, itemId: ITEM_ID, imageUrl: "/uploaded-new.png" };
      },
      reconcileSavedItemFn: (res) => {
        items = items.map((it) =>
          it._id === ITEM_ID
            ? buildReconciledMenuItemSnapshot(it, {
                form,
                priceNum: 150,
                categories: [{ _id: "cat1", name: "Food" }],
                activeTab: "KITCHEN",
                resolvedImageUrl: res.imageUrl,
              })
            : it
        );
        imageFile = null;
      },
      refreshFn: () => {
        refreshCalls += 1;
      },
      beginTrackedSetupFn: async () => {
        setupCalls += 1;
        return { success: false, error: "Open order exists" };
      },
      navigateFn: (id) => navigations.push(id),
      onErrorFn: (msg) => errors.push(msg),
    });

    assert.equal(firstAttempt.ok, false);
    assert.equal(firstAttempt.stage, "SETUP");
    assert.equal(updateCalls, 1);
    assert.equal(setupCalls, 1);
    assert.equal(refreshCalls, 1);
    assert.equal(navigations.length, 0);
    assert.equal(items[0].nameEn, "New Name");
    assert.equal(items[0].price, 150);
    assert.equal(items[0].imageUrl, "/uploaded-new.png");
    assert.equal(imageFile, null);
    assert.match(errors[0], /Menu item changes were saved.*Open order exists/);

    // Retry: hasPendingMenuItemEdits is now false -> no updateMenuItem / no image re-upload
    const retryHasEdits = hasPendingMenuItemEdits(items[0], form, "KITCHEN", imageFile);
    assert.equal(retryHasEdits, false);

    const secondAttempt = await runConfigureRecipeWorkflow({
      editingId: ITEM_ID,
      hasEdits: retryHasEdits,
      updateMenuItemFn: async () => {
        updateCalls += 1;
        return { success: true, itemId: ITEM_ID };
      },
      beginTrackedSetupFn: async () => {
        setupCalls += 1;
        return { success: true, itemId: ITEM_ID, inventoryPolicy: "TRACKED" };
      },
      navigateFn: (id) => navigations.push(id),
      onErrorFn: (msg) => errors.push(msg),
    });

    assert.equal(secondAttempt.ok, true);
    assert.equal(updateCalls, 1);
    assert.equal(setupCalls, 2);
    assert.deepEqual(navigations, [ITEM_ID]);
  });

  test("failed updateMenuItem does not call beginTrackedRecipeSetup or navigate", async () => {
    let setupCalls = 0;
    const navigations = [];
    const errors = [];

    const result = await runConfigureRecipeWorkflow({
      editingId: ITEM_ID,
      hasEdits: true,
      updateMenuItemFn: async () => ({ success: false, error: "Invalid station" }),
      beginTrackedSetupFn: async () => {
        setupCalls += 1;
        return { success: true };
      },
      navigateFn: (id) => navigations.push(id),
      onErrorFn: (msg) => errors.push(msg),
    });

    assert.equal(result.ok, false);
    assert.equal(result.stage, "UPDATE");
    assert.equal(setupCalls, 0);
    assert.equal(navigations.length, 0);
    assert.deepEqual(errors, ["Invalid station"]);
  });

  test("Create TRACKED succeeds and navigates cleanly when router.push succeeds", () => {
    let formResetCount = 0;
    const navigations = [];
    let navFailCount = 0;

    const outcome = runCreateTrackedNavigation({
      createdItemId: ITEM_ID,
      wasTrackStock: true,
      navigateFn: (id) => navigations.push(id),
      resetCreateFormFn: () => {
        formResetCount += 1;
      },
      onNavFailureFn: () => {
        navFailCount += 1;
      },
    });

    assert.deepEqual(outcome, { navigated: true, recoveredToEdit: false });
    assert.deepEqual(navigations, [ITEM_ID]);
    assert.equal(formResetCount, 1);
    assert.equal(navFailCount, 0);
  });

  test("Create TRACKED navigation failure enters Edit mode, preserves form values, clears stale success, and retries without duplicate create", async () => {
    let createCalls = 0;
    let setupCalls = 0;
    let editingId = null;
    let savedPolicy = "";
    let classificationDraft = "";
    let formSuccess = "Menu item created";
    let formError = "";
    let refreshCalls = 0;
    let form = {
      nameEn: "Tibs",
      nameAm: "ጥብስ",
      nameOm: "Tibs",
      descriptionEn: "Grilled beef",
      descriptionAm: "",
      descriptionOm: "",
      price: "320",
      category: "cat1",
      isSpecial: false,
      isNew: true,
      isAvailable: true,
      isFasting: false,
      isNonFasting: true,
      inventoryPolicy: "TRACKED",
    };
    const navigations = [];

    // Step 1: createMenuItem succeeds once
    createCalls += 1;
    const createdItemId = ITEM_ID;
    const createdItem = {
      _id: createdItemId,
      ...form,
      price: 320,
      targetStation: "KITCHEN",
      station: "KITCHEN",
      inventoryPolicy: "TRACKED",
      inventoryPolicyResolved: true,
    };

    // Step 2: router.push throws during Create TRACKED navigation
    const outcome = runCreateTrackedNavigation({
      createdItemId,
      wasTrackStock: true,
      navigateFn: () => {
        throw new Error("Navigation interrupted");
      },
      resetCreateFormFn: () => {
        form = { nameEn: "", price: "", inventoryPolicy: "" };
      },
      onNavFailureFn: ({ createdItemId: id }) => {
        formSuccess = "";
        editingId = String(id);
        savedPolicy = "TRACKED";
        classificationDraft = "TRACKED";
        formError = "Menu item was created, but Recipe setup could not open. Click Configure Recipe to retry.";
      },
      refreshFn: () => {
        refreshCalls += 1;
      },
    });

    assert.deepEqual(outcome, { navigated: false, recoveredToEdit: true });
    assert.equal(editingId, ITEM_ID);
    assert.equal(savedPolicy, "TRACKED");
    assert.equal(classificationDraft, "TRACKED");
    assert.equal(form.nameEn, "Tibs");
    assert.equal(form.price, "320");
    assert.equal(formSuccess, "");
    assert.match(formError, /Menu item was created.*Recipe setup could not open/);
    assert.equal(refreshCalls, 1);
    assert.equal(navigations.length, 0);

    // Step 3: Retry in Edit mode via runConfigureRecipeWorkflow -> does NOT call createMenuItem, navigates once
    const retryResult = await runConfigureRecipeWorkflow({
      editingId,
      hasEdits: hasPendingMenuItemEdits(createdItem, form, "KITCHEN", null),
      updateMenuItemFn: async () => ({ success: true }),
      beginTrackedSetupFn: async (id) => {
        setupCalls += 1;
        return { success: true, itemId: id, inventoryPolicy: "TRACKED" };
      },
      navigateFn: (id) => navigations.push(id),
      onErrorFn: (msg) => {
        formError = msg;
      },
    });

    assert.equal(retryResult.ok, true);
    assert.equal(createCalls, 1);
    assert.equal(setupCalls, 1);
    assert.deepEqual(navigations, [ITEM_ID]);
  });
});
