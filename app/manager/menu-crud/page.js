import MenuCrudClient from "./MenuCrudClient";
import { getUnifiedMenu } from "@/lib/menuService";
import ManagerSidebar from "@/app/components/ManagerSidebar";

export const dynamic = "force-dynamic";

// Canonical menu fetch — delegates to lib/menuService (single alias resolver).
// This page previously duplicated serialization; now it reuses the same service
// as GET /api/menu so /manager/menu-crud and /waiter see identical catalogs.
async function getData() {
  try {
    const { categories, items } = await getUnifiedMenu({ includeUnavailable: true });
    return {
      categories,
      items,
      source: "mongodb:hotel_management",
    };
  } catch (e) {
    return { categories: [], items: [], source: "mongodb:empty" };
  }
}

export default async function MenuCrudPage() {
  const { categories, items, source } = await getData();
  return (
    <div className="min-h-screen bg-[#F3F5F7] dark:bg-[#12131A] text-[#17212B] dark:text-white flex flex-col lg:flex-row">
      <ManagerSidebar />
      <div className="flex-1 min-w-0 overflow-x-hidden">
        <MenuCrudClient initialCategories={categories} initialItems={items} source={source} />
      </div>
    </div>
  );
}
