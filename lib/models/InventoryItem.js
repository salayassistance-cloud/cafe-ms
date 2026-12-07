import mongoose from "mongoose";
import {
  STOCK_GROUP_READ_VALUES,
  STOCK_ACCESS,
  STOCK_ACCESS_VALUES,
} from "../inventoryCategories.js";
import { INVENTORY_STORE } from "../inventoryStores.js";

// InventoryItem model — Phase C database foundation (independent of MenuItem/Order).
// Isolated collection `inventoryitems`; no mutation of existing schemas.

// WP-1 Store Balance Schema: optional per-store balance foundation.
// Each store balance holds:
//   - onHand: physical count in the store (Number >= 0)
//   - reserved: stock held by active orders drawing from this store (Number >= 0)
//   - generation: monotonic CAS concurrency version counter (Number >= 0)
// Note: available is derived (onHand - reserved), not persisted.
// This structure is optional and inert until a separately approved migration.
const StoreBalanceSchema = new mongoose.Schema(
  {
    onHand: { type: Number, min: 0, default: 0 },
    reserved: { type: Number, min: 0, default: 0 },
    generation: { type: Number, min: 0, default: 0 },
  },
  { _id: false }
);

const InventoryItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    // Three physically separate stock areas (KITCHEN, BARISTA, JEBENA).
    // Legacy EXTRA / null remain readable without silent backfill, while new
    // writes are restricted to KITCHEN/BARISTA/JEBENA in validation.
    stockGroup: {
      type: String,
      enum: STOCK_GROUP_READ_VALUES,
      default: null,
    },
    stockAccess: {
      type: String,
      enum: STOCK_ACCESS_VALUES,
      default: STOCK_ACCESS.OWN_STATION,
    },
    // WP-1 multi-store foundation: optional per-store balance tracking.
    // Preserves legacy document compatibility (optional/nullable map).
    // Root fields (currentStock, reservedStock) remain canonical in legacy mode.
    stores: {
      type: {
        [INVENTORY_STORE.MAIN]: { type: StoreBalanceSchema, default: null },
        [INVENTORY_STORE.KITCHEN]: { type: StoreBalanceSchema, default: null },
        [INVENTORY_STORE.BARISTA]: { type: StoreBalanceSchema, default: null },
        [INVENTORY_STORE.JEBENA]: { type: StoreBalanceSchema, default: null },
      },
      default: null,
    },
    unit: { type: String, required: true, trim: true },
    currentStock: { type: Number, default: 0, min: 0 },
    // Phase 1: physical stock held by live orders. Available = currentStock - reservedStock.
    // Never used to represent a shortage (approved shortages live on InventoryReservation).
    reservedStock: { type: Number, default: 0, min: 0 },
    minimumStock: { type: Number, default: 0, min: 0 },
    cost: { type: Number, default: 0, min: 0 },
    supplier: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      default: null,
    },
    status: {
      type: String,
      enum: ["In Stock", "Low Stock", "Out Of Stock"],
      default: "In Stock",
    },
    // OBS-3 coordination token: incremented by every committed Recipe write
    // that references this item and by every committed unit change. It is NOT
    // the authoritative unit (that stays `unit`) and is never read for
    // decisions. Declared explicitly because `strict: true` strips undeclared
    // `$inc` paths. No index, no backfill: legacy docs start at 0 and `$inc`
    // creates the field on first use.
    unitRevision: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, strict: true }
);

// Indexes per spec
InventoryItemSchema.index({ category: 1, status: 1 });
InventoryItemSchema.index({ supplier: 1, status: 1 });

export function getInventoryItemModel(connection) {
  return (
    connection.models.InventoryItem ||
    connection.model("InventoryItem", InventoryItemSchema, "inventoryitems")
  );
}

export { InventoryItemSchema, STOCK_ACCESS, STOCK_ACCESS_VALUES };
