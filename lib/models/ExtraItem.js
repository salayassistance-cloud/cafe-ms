import mongoose from "mongoose";

// ExtraItem model — a small, sellable wrapper around an existing canonical
// InventoryItem. It intentionally stores no recipe: ordering an Extra Item
// deducts one linked stock unit per selected quantity through the same
// reservation/consumption lifecycle as every other inventory movement.
//
// `sellingPrice` is the price charged to the guest. It is deliberately separate
// from `InventoryItem.cost` (the stock unit cost used for cost snapshots).

const ExtraItemSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 100, default: "" },
    category: { type: String, trim: true, default: "Extra Items" },
    // Legacy fields retained as nullable for backward-compatible reads only.
    // New Extra designations do not require or authorize Manager-set price,
    // stockQuantity, or menuItemIds.
    sellingPrice: { type: Number, min: 0, max: 100000, default: null },
    inventoryItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: true,
      index: true,
    },
    stockQuantity: { type: Number, min: 0.001, default: null },
    menuItemIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "MenuItem" }],
      default: [],
      index: true,
    },
    isAvailable: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, strict: true }
);

ExtraItemSchema.index({ isAvailable: 1, name: 1 });

export function getExtraItemModel(connection) {
  return (
    connection.models.ExtraItem ||
    connection.model("ExtraItem", ExtraItemSchema, "extraitems")
  );
}

export { ExtraItemSchema };
