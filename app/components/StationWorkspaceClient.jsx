'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import {
  IconArrowLeft,
  IconArchiveFilled,
  IconBookFilled,
  IconChefHat,
  IconDashboardFilled,
  IconRefresh,
  IconSearch,
  IconChevronLeft,
  IconChevronRight,
  IconShieldCheck,
  IconAlertTriangleFilled,
  IconLock,
  IconExternalLink,
  IconEye,
} from '@tabler/icons-react';
import { safeFetchJson, tabLogout } from '@/lib/clientFetch';
import { useLanguage } from '@/app/components/LanguageProvider';
import LanguageToggle from '@/app/components/LanguageToggle';
import ThemeToggleHome from '@/app/components/ThemeToggleHome';
import { INVENTORY_STORE_VALUES } from '@/lib/inventoryStores';
import { RECIPE_COVERAGE } from '@/lib/stationRecipeAccess';
import {
  getStationWorkspaceConfig,
  COVERAGE_STATUS_ORDER,
  summarizeCoverageCounts,
  filterStationInventory,
  filterStationMenuItems,
  filterStationRecipes,
  managerRecipeSetupHref,
  managerRecipeListHref,
  managerMenuPolicyHref,
  classifyStationApiError,
  formatStationAttentionItemDisplay,
  formatStationInventoryDisplay,
  formatStationMenuItemDisplay,
  formatStationRecipeDisplay,
} from '@/lib/stationWorkspaceUi';

const PAGE_LIMIT = 50;

const COPY = {
  en: {
    backToKds: 'Back to KDS',
    tabDashboard: 'Overview',
    tabInventory: 'Station Inventory',
    tabMenu: 'Menu & Recipe Coverage',
    tabRecipes: 'Station Recipes',
    refresh: 'Refresh',
    retry: 'Retry',
    resetPage: 'Reset to Page 1',
    previous: 'Previous',
    next: 'Next',
    pageLabel: 'Page',
    moreAvailable: 'More items available on next page',
    endOfList: 'End of list',
    searchPlaceholderInv: 'Search loaded inventory items...',
    searchPlaceholderMenu: 'Search loaded menu items...',
    searchPlaceholderRecipes: 'Search loaded recipes or ingredients...',
    searchPageScopeNote: 'Searching within currently loaded page',
    itemsCount: 'items',
    noResults: 'No matching items on this page.',
    emptyInventory: 'No inventory items are currently assigned to this station.',
    emptyMenu: 'No menu items are currently assigned to this station.',
    emptyRecipes: 'No recipes found for this station.',
    colItem: 'Item',
    colCategory: 'Category',
    colStockArea: 'Stock Area',
    colAvailable: 'Available',
    colMin: 'Min Stock',
    colStatus: 'Status',
    colStores: 'Store Balances',
    colMenuItem: 'Menu Item',
    colPolicy: 'Policy',
    colCoverage: 'Recipe Coverage',
    colActions: 'Manager Action',
    colAvailability: 'Orderable',
    availableYes: 'Available',
    availableNo: 'Unavailable',
    policyTracked: 'Tracked',
    policyUntracked: 'Not tracked',
    policyUnknown: '',
    covAll: 'All',
    covCovered: 'Covered',
    covMissing: 'Missing Recipe',
    covInactive: 'Inactive Recipe',
    covInvalid: 'Invalid / Unusable',
    covUntracked: 'Not Tracked',
    covUnknown: 'Policy Not Set',
    covCountsNote: 'Counts below reflect the currently loaded page only.',
    covInvalidQualifier: 'Incomplete recipe details; a Manager must review and complete it.',
    covUntrackedNote: 'Recipe is not required for this item.',
    covUnknownNote: 'Needs Manager review in Menu Management.',
    setupRecipeMgr: 'Setup Recipe (Manager)',
    editRecipeMgr: 'Edit in Manager',
    reviewPolicyMgr: 'Review in Manager',
    mgrAuthRequiredHint: 'Manager sign-in required',
    filterAll: 'All',
    filterActive: 'Active',
    filterInactive: 'Inactive',
    activeBadge: 'Active',
    inactiveBadge: 'Inactive',
    ingredientsCount: 'ingredients',
    unknownIngredient: 'Unnamed ingredient',
    unnamedMenuItem: 'Menu item',
    unavailableLabel: 'Unavailable',
    generalCategory: 'General',
    inspectRecipe: 'Inspect',
    recipeDetailsTitle: 'Station Recipe Details',
    close: 'Close',
    loadingDetails: 'Loading recipe details...',
    sessionEndedTitle: 'Station Session Ended',
    sessionEndedDesc: 'Your station session has expired or was revoked. Please sign in again to continue.',
    signInAgain: 'Sign In Again',
    errForbidden: 'Access denied for this station workspace.',
    errDb: 'Service temporarily unavailable. Please try again shortly.',
    errRate: 'Too many requests. Please wait a moment and retry.',
    errInvalidCursor: 'This page is no longer current. Return to page 1.',
    errGeneric: 'Failed to load station data. Please retry.',
    noIngredients: 'No ingredients listed',
    onHand: 'On hand',
    reserved: 'Res',
    availShort: 'Avail',
    dashStaleWarning: 'Showing earlier data — latest refresh failed.',
    dashPartialWarning: 'Some station metrics are temporarily unavailable.',
    dashInvOverview: 'Station Inventory Health',
    dashTotalInv: 'Total Station Items',
    dashZeroAvail: 'Zero Available',
    dashLowStock: 'Below Minimum',
    dashPositiveAvail: 'Positive Available',
    dashInStock: 'In Stock',
    dashStatusConflicts: 'Status Conflicts',
    dashInvAttention: 'Inventory Items Needing Attention',
    dashNoInvAttention: 'All station inventory items are above minimum threshold with no conflicts.',
    dashCovOverview: 'Menu & Recipe Coverage (Full Station Catalog)',
    dashTotalMenu: 'Station Menu Items',
    dashTrackedMenu: 'Tracked Items',
    dashNeedsRecipeAttn: 'Tracked Needing Recipe',
    dashRecipeAttention: 'MenuItems & Recipes Needing Attention',
    dashNoRecipeAttention: 'All tracked station menu items have active recipes.',
    dashReasonZero: 'Zero available stock',
    dashReasonLow: 'Below minimum stock',
    dashReasonConflict: 'Stored status does not match available stock',
    dashPersistedStatus: 'Stored status',
    dashTruncatedList: 'Showing top 50 items requiring attention.',
    dashUnavailableMetric: 'Unavailable',
    statusFilterAll: 'All Statuses',
    statusFilterOut: 'Out Of Stock',
    statusFilterLow: 'Low Stock',
    statusFilterIn: 'In Stock',
  },
  am: {
    backToKds: 'ወደ KDS ተመለስ',
    tabDashboard: 'አጠቃላይ እይታ',
    tabInventory: 'የጣቢያ ክምችት',
    tabMenu: 'ምናሌ እና የሪሲፒ ሽፋን',
    tabRecipes: 'የጣቢያ ሪሲፒዎች',
    refresh: 'አድስ',
    retry: 'እንደገና ሞክር',
    resetPage: 'ወደ ገጽ 1 ተመለስ',
    previous: 'ቀዳሚ',
    next: 'ቀጣይ',
    pageLabel: 'ገጽ',
    moreAvailable: 'ተጨማሪ እቃዎች በቀጣይ ገጽ አሉ',
    endOfList: 'የዝርዝሩ መጨረሻ',
    searchPlaceholderInv: 'በተጫነው ክምችት ውስጥ ፈልግ...',
    searchPlaceholderMenu: 'በተጫነው ምናሌ ውስጥ ፈልግ...',
    searchPlaceholderRecipes: 'በተጫኑ ሪሲፒዎች ወይም ግብዓቶች ውስጥ ፈልግ...',
    searchPageScopeNote: 'ፍለጋው አሁን በተጫነው ገጽ ውስጥ ብቻ ነው',
    itemsCount: 'እቃዎች',
    noResults: 'በዚህ ገጽ ላይ የሚዛመድ እቃ አልተገኘም።',
    emptyInventory: 'ለዚህ ጣቢያ የተመደበ ክምችት አልተገኘም።',
    emptyMenu: 'ለዚህ ጣቢያ የተመደበ የምናሌ እቃ አልተገኘም።',
    emptyRecipes: 'ለዚህ ጣቢያ ምንም ሪሲፒ አልተገኘም።',
    colItem: 'እቃ',
    colCategory: 'ምድብ',
    colStockArea: 'የክምችት ቦታ',
    colAvailable: 'የሚገኝ',
    colMin: 'ዝቅተኛ መጠን',
    colStatus: 'ሁኔታ',
    colStores: 'የመጋዘን ቀሪዎች',
    colMenuItem: 'የምናሌ እቃ',
    colPolicy: 'ፖሊሲ',
    colCoverage: 'የሪሲፒ ሽፋን',
    colActions: 'የማኔጀር እርምጃ',
    colAvailability: 'ለትዕዛዝ ዝግጁ',
    availableYes: 'ይገኛል',
    availableNo: 'አይገኝም',
    policyTracked: 'ክትትል የሚደረግበት',
    policyUntracked: 'ክትትል የሌለው',
    policyUnknown: '',
    covAll: 'ሁሉም',
    covCovered: 'የተሸፈነ',
    covMissing: 'ሪሲፒ የሌለው',
    covInactive: 'የቦዘነ ሪሲፒ',
    covInvalid: 'ያልተሟላ / ልክ ያልሆነ',
    covUntracked: 'ክትትል የሌለው',
    covUnknown: 'ፖሊሲ አልተመደበም',
    covCountsNote: 'ከታች ያሉት ቁጥሮች አሁን የተጫነውን ገጽ ብቻ ያሳያሉ።',
    covInvalidQualifier: 'ያልተሟላ የሪሲፒ ዝርዝር፤ ማኔጀር ማረጋገጥ እና ማጠናቀቅ አለበት።',
    covUntrackedNote: 'ባለው የክምችት ፖሊሲ መሰረት ሪሲፒ አያስፈልግም።',
    covUnknownNote: 'በምናሌ አስተዳደር ውስጥ የማኔጀር ምደባ ያስፈልገዋል።',
    setupRecipeMgr: 'ሪሲፒ አዘጋጅ (ማኔጀር)',
    editRecipeMgr: 'በማኔጀር አርም',
    reviewPolicyMgr: 'በማኔጀር ገምግም',
    mgrAuthRequiredHint: 'የማኔጀር መግቢያ ያስፈልጋል',
    filterAll: 'ሁሉም',
    filterActive: 'ንቁ',
    filterInactive: 'የቦዘነ',
    activeBadge: 'ንቁ',
    inactiveBadge: 'የቦዘነ',
    ingredientsCount: 'ግብዓቶች',
    unknownIngredient: 'ያልተሰየመ ግብዓት',
    unnamedMenuItem: 'የምናሌ እቃ',
    unavailableLabel: 'መረጃው አልተገኘም',
    generalCategory: 'አጠቃላይ',
    inspectRecipe: 'ዝርዝር እይ',
    recipeDetailsTitle: 'የጣቢያ ሪሲፒ ዝርዝር',
    close: 'ዝጋ',
    loadingDetails: 'የሪሲፒ ዝርዝር በመጫን ላይ...',
    sessionEndedTitle: 'የጣቢያ ክፍለ ጊዜ አብቅቷል',
    sessionEndedDesc: 'የጣቢያ መግቢያዎ ጊዜው አልፏል ወይም ተሰርዟል። ለመቀጠል እንደገና ይግቡ።',
    signInAgain: 'እንደገና ይግቡ',
    errForbidden: 'ለዚህ ጣቢያ መዳረሻ ተከልክሏል።',
    errDb: 'አገልግሎቱ ለጊዜው አይገኝም። እባክዎ ቆይተው እንደገና ይሞክሩ።',
    errRate: 'ብዙ ጥያቄዎች ተልከዋል። እባክዎ ትንሽ ይጠብቁ።',
    errInvalidCursor: 'ይህ ገጽ አሁን ትክክል አይደለም። ወደ ገጽ 1 ይመለሱ።',
    errGeneric: 'የጣቢያ መረጃ መጫን አልተቻለም።',
    noIngredients: 'ምንም ግብዓት አልተዘረዘረም',
    onHand: 'በእጅ',
    reserved: 'የተያዘ',
    availShort: 'የሚገኝ',
    dashStaleWarning: 'ቀደም ሲል የተጫነ መረጃ እየታየ ነው — የቅርብ ጊዜ እድሳት አልተሳካም።',
    dashPartialWarning: 'አንዳንድ የጣቢያ መለኪያዎች ለጊዜው አይገኙም።',
    dashInvOverview: 'የጣቢያ ክምችት ሁኔታ',
    dashTotalInv: 'ጠቅላላ የጣቢያ እቃዎች',
    dashZeroAvail: 'ዜሮ ክምችት',
    dashLowStock: 'ከዝቅተኛ በታች',
    dashPositiveAvail: 'ክምችት ያላቸው',
    dashInStock: 'በክምችት ውስጥ',
    dashStatusConflicts: 'የሁኔታ አለመጣጣም',
    dashInvAttention: 'ትኩረት የሚሹ የክምችት እቃዎች',
    dashNoInvAttention: 'ሁሉም የጣቢያ ክምችት እቃዎች በጥሩ ሁኔታ ላይ ናቸው።',
    dashCovOverview: 'ምናሌ እና የሪሲፒ ሽፋን (ሙሉ የጣቢያ ካታሎግ)',
    dashTotalMenu: 'የጣቢያ ምናሌ እቃዎች',
    dashTrackedMenu: 'ክትትል የሚደረግባቸው እቃዎች',
    dashNeedsRecipeAttn: 'ሪሲፒ የሚያስፈልጋቸው',
    dashRecipeAttention: 'ትኩረት የሚሹ ምናሌ እና ሪሲፒዎች',
    dashNoRecipeAttention: 'ሁሉም ክትትል የሚደረግባቸው የጣቢያ ምናሌ እቃዎች ንቁ ሪሲፒ አላቸው።',
    dashReasonZero: 'ዜሮ የሚገኝ ክምችት',
    dashReasonLow: 'ከዝቅተኛ መጠን በታች',
    dashReasonConflict: 'የተቀመጠው ሁኔታ ከሚገኘው ክምችት ጋር አይጣጣምም',
    dashPersistedStatus: 'የተቀመጠ ሁኔታ',
    dashTruncatedList: 'ከፍተኛ ትኩረት የሚሹ 50 እቃዎች እየታዩ ነው።',
    dashUnavailableMetric: 'አይገኝም',
    statusFilterAll: 'ሁሉም ሁኔታዎች',
    statusFilterOut: 'ክምችት አልቋል',
    statusFilterLow: 'ዝቅተኛ ክምችት',
    statusFilterIn: 'በክምችት ውስጥ',
  },
  om: {
    backToKds: 'Gara KDS deebi’i',
    tabDashboard: 'Cuunfaa',
    tabInventory: 'Kuusaa Iddoo',
    tabMenu: 'Menuu fi Haguuggii Riisiippii',
    tabRecipes: 'Riisiippiiwwan Iddoo',
    refresh: 'Haaromsuu',
    retry: 'Irra deebi’i',
    resetPage: 'Gara Fuula 1 deebi’i',
    previous: 'Kan duraa',
    next: 'Kan itti aanu',
    pageLabel: 'Fuula',
    moreAvailable: 'Meeshaaleen dabalataa fuula itti aanu irra jiru',
    endOfList: 'Dhuma tarreeffamaa',
    searchPlaceholderInv: 'Kuusaa fe’ame keessatti barbaadi...',
    searchPlaceholderMenu: 'Menuu fe’ame keessatti barbaadi...',
    searchPlaceholderRecipes: 'Riisiippii ykn galtee fe’ame barbaadi...',
    searchPageScopeNote: 'Barbaachi fuula amma fe’ame qofa keessatti',
    itemsCount: 'meeshaalee',
    noResults: 'Fuula kana irratti meeshaan walsimu hin argamne.',
    emptyInventory: 'Iddoo kanaaf kuusaan ramadame hin jiru.',
    emptyMenu: 'Iddoo kanaaf meeshaan menuu ramadame hin jiru.',
    emptyRecipes: 'Iddoo kanaaf riisiippiin hin argamne.',
    colItem: 'Meeshaa',
    colCategory: 'Gosa',
    colStockArea: 'Iddoo Kuusaa',
    colAvailable: 'Kan argamu',
    colMin: 'Xiqqaa',
    colStatus: 'Haala',
    colStores: 'Madaallii Mana Kuusaa',
    colMenuItem: 'Meeshaa Menuu',
    colPolicy: 'Imaammata',
    colCoverage: 'Haguuggii Riisiippii',
    colActions: 'Tarkaanfii Maaneejaraa',
    colAvailability: 'Ajajaaf Qophii',
    availableYes: 'Ni argama',
    availableNo: 'Hin argamu',
    policyTracked: 'Kan Hordofamu',
    policyUntracked: 'Hin Hordofamne',
    policyUnknown: '',
    covAll: 'Hunda',
    covCovered: 'Haguugame',
    covMissing: 'Riisiippii Hin Qabu',
    covInactive: 'Riisiippii Hin Hojjenne',
    covInvalid: 'Sirrii Hin Taane',
    covUntracked: 'Hin Hordofamne',
    covUnknown: 'Imaammata Hin Qabu',
    covCountsNote: 'Lakkoofsi armaan gadii fuula amma fe’ame qofa agarsiisa.',
    covInvalidQualifier: 'Odeeffannoon riisiippii guutuu miti; Maaneejarri mirkaneessuu fi guutuu qaba.',
    covUntrackedNote: 'Imaammata ammaatiin riisiippiin hin barbaachisu.',
    covUnknownNote: 'Bulchiinsa Menuu keessatti ramaddii Maaneejaraa barbaada.',
    setupRecipeMgr: 'Riisiippii Qopheessi (Maaneejara)',
    editRecipeMgr: 'Maaneejaraan Gulaali',
    reviewPolicyMgr: 'Maaneejaraan Ilaali',
    mgrAuthRequiredHint: 'Seensa Maaneejaraa barbaada',
    filterAll: 'Hunda',
    filterActive: 'Hojii irra',
    filterInactive: 'Dhaabbataa',
    activeBadge: 'Hojii irra',
    inactiveBadge: 'Dhaabbataa',
    ingredientsCount: 'galteewwan',
    unknownIngredient: 'Galtee maqaa hin qabne',
    unnamedMenuItem: 'Meeshaa menuu',
    unavailableLabel: 'Hin argamne',
    generalCategory: 'Waliigalaa',
    inspectRecipe: 'Ilaali',
    recipeDetailsTitle: 'Bal’ina Riisiippii Iddoo',
    close: 'Cufi',
    loadingDetails: 'Bal’ina riisiippii fe’aa jira...',
    sessionEndedTitle: 'Yeroon Iddoo Xumurameera',
    sessionEndedDesc: 'Seensi iddoo keessanii yeroon isaa darbeera ykn haqameera. Itti fufuuf irra deebi’aa seenaa.',
    signInAgain: 'Irra Deebi’ii Seeni',
    errForbidden: 'Iddoo kanaaf hayyamni hin kennamne.',
    errDb: 'Kuusaan odeeffannoo yeroof hin argamu. Maaloo booda yaali.',
    errRate: 'Gaaffiin baay’ateera. Maaloo xiqqoo eegi.',
    errInvalidCursor: 'Akeektuun fuulaa sirrii miti. Gara fuula 1 deebi’i.',
    errGeneric: 'Odeeffannoo iddoo fe’uu hin dandeenye.',
    noIngredients: 'Galteen hin tarreeffamne',
    onHand: 'Harka jiru',
    reserved: 'Qabame',
    availShort: 'Argama',
    dashStaleWarning: 'Ragaan duraanii agarsiifamaa jira — haaromsi dhihoo hin milkoofne.',
    dashPartialWarning: 'Safartuuwwan iddoo tokko tokko yeroof hin argaman.',
    dashInvOverview: 'Haala Kuusaa Iddoo',
    dashTotalInv: 'Waliigala Meeshaalee Iddoo',
    dashZeroAvail: 'Zeeroo Argama',
    dashLowStock: 'Xiqqaa Gadi',
    dashPositiveAvail: 'Argama Qabu',
    dashInStock: 'Kuusaa Keessa',
    dashStatusConflicts: 'Walitti Bu’iinsa Haalaa',
    dashInvAttention: 'Meeshaalee Kuusaa Xiyyeeffannoo Barbaadan',
    dashNoInvAttention: 'Meeshaaleen kuusaa iddoo hundi haala gaarii irra jiru.',
    dashCovOverview: 'Haguuggii Menuu fi Riisiippii (Guutuu Iddoo)',
    dashTotalMenu: 'Meeshaalee Menuu Iddoo',
    dashTrackedMenu: 'Meeshaalee Hordofaman',
    dashNeedsRecipeAttn: 'Kan Riisiippii Barbaadan',
    dashRecipeAttention: 'Menuu fi Riisiippii Xiyyeeffannoo Barbaadan',
    dashNoRecipeAttention: 'Meeshaaleen menuu hordofaman hundi riisiippii hojii irra jiru qabu.',
    dashReasonZero: 'Kuusaan argamu zeeroo dha',
    dashReasonLow: 'Hanga xiqqaa gadi',
    dashReasonConflict: 'Haalli kuufamee fi argamni wal hin simu',
    dashPersistedStatus: 'Haala kuufame',
    dashTruncatedList: 'Meeshaalee xiyyeeffannoo barbaadan 50 olitti argaman.',
    dashUnavailableMetric: 'Hin argamu',
    statusFilterAll: 'Haala Hunda',
    statusFilterOut: 'Kuusaan Dhume',
    statusFilterLow: 'Kuusaa Xiqqaa',
    statusFilterIn: 'Kuusaa Keessa',
  },
};

function invStatusBadge(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'out of stock') {
    return 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5] dark:border-[#3F2A2E]';
  }
  if (s === 'low stock') {
    return 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A] dark:bg-[rgba(255,94,0,0.14)] dark:text-[#FF8A3D] dark:border-[#FFD600]/20';
  }
  return 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7] dark:border-[#10B981]/20';
}

function coverageBadgeStyle(status) {
  switch (status) {
    case RECIPE_COVERAGE.COVERED:
      return 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7] dark:border-[#10B981]/20';
    case RECIPE_COVERAGE.MISSING_RECIPE:
      return 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5] dark:border-[#3F2A2E]';
    case RECIPE_COVERAGE.INACTIVE_RECIPE:
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/30 dark:text-amber-300 dark:border-amber-800/40';
    case RECIPE_COVERAGE.INVALID_RECIPE:
      return 'bg-orange-50 text-orange-800 border-orange-200 dark:bg-orange-950/30 dark:text-orange-300 dark:border-orange-800/40';
    case RECIPE_COVERAGE.UNTRACKED:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800/60 dark:text-slate-300 dark:border-slate-700';
    default:
      return 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700';
  }
}

function coverageLabel(status, c) {
  switch (status) {
    case RECIPE_COVERAGE.COVERED:
      return c.covCovered;
    case RECIPE_COVERAGE.MISSING_RECIPE:
      return c.covMissing;
    case RECIPE_COVERAGE.INACTIVE_RECIPE:
      return c.covInactive;
    case RECIPE_COVERAGE.INVALID_RECIPE:
      return c.covInvalid;
    case RECIPE_COVERAGE.UNTRACKED:
      return c.covUntracked;
    default:
      return c.covUnknown;
  }
}

function formatErrorMessage(classified, c) {
  if (!classified) return c.errGeneric;
  switch (classified.kind) {
    case 'forbidden':
      return c.errForbidden;
    case 'invalidCursor':
      return c.errInvalidCursor;
    case 'rateLimited':
      return c.errRate;
    case 'dbUnavailable':
      return c.errDb;
    default:
      return classified.message || c.errGeneric;
  }
}

function useCursorResource(endpoint, onSessionEnded) {
  const [items, setItems] = useState([]);
  const [pageInfo, setPageInfo] = useState({ limit: PAGE_LIMIT, hasMore: false, nextCursor: null });
  const [cursorStack, setCursorStack] = useState([null]);
  const [loading, setLoading] = useState(true);
  const [errorInfo, setErrorInfo] = useState(null);
  const requestSeq = useRef(0);

  const currentCursor = cursorStack[cursorStack.length - 1] ?? null;
  const pageNumber = cursorStack.length;

  const loadPage = useCallback(
    async (cursor, nextStack) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      setErrorInfo(null);
      try {
        const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
        if (cursor) params.set('cursor', cursor);
        const res = await safeFetchJson(`${endpoint}?${params.toString()}`, { cache: 'no-store' });
        if (seq !== requestSeq.current) return;
        const payload = res?.data;
        if (!payload || !Array.isArray(payload.items) || !payload.pageInfo) {
          throw new Error('Invalid server response');
        }
        setItems(payload.items);
        setPageInfo({
          limit: payload.pageInfo.limit ?? PAGE_LIMIT,
          hasMore: Boolean(payload.pageInfo.hasMore),
          nextCursor: payload.pageInfo.nextCursor || null,
        });
        if (nextStack) setCursorStack(nextStack);
      } catch (err) {
        if (seq !== requestSeq.current) return;
        const classified = classifyStationApiError(err);
        if (classified.kind === 'session') {
          onSessionEnded(classified.sessionKind);
        }
        setErrorInfo(classified);
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
        }
      }
    },
    [endpoint, onSessionEnded]
  );

  const refresh = useCallback(() => {
    loadPage(currentCursor);
  }, [loadPage, currentCursor]);

  const resetToFirst = useCallback(() => {
    loadPage(null, [null]);
  }, [loadPage]);

  const goNext = useCallback(() => {
    if (!pageInfo.hasMore || !pageInfo.nextCursor) return;
    loadPage(pageInfo.nextCursor, [...cursorStack, pageInfo.nextCursor]);
  }, [loadPage, pageInfo, cursorStack]);

  const goPrev = useCallback(() => {
    if (cursorStack.length <= 1) return;
    const prevStack = cursorStack.slice(0, -1);
    const prevCursor = prevStack[prevStack.length - 1] ?? null;
    loadPage(prevCursor, prevStack);
  }, [loadPage, cursorStack]);

  return {
    items,
    pageInfo,
    pageNumber,
    canPrev: cursorStack.length > 1,
    canNext: Boolean(pageInfo.hasMore && pageInfo.nextCursor),
    loading,
    errorInfo,
    refresh,
    resetToFirst,
    goNext,
    goPrev,
  };
}

const BONO_CARD =
  'rounded-2xl border border-[#E5E9EF]/70 bg-white shadow-[0_10px_25px_-5px_rgba(0,0,0,0.05),0_8px_10px_-6px_rgba(0,0,0,0.01)] dark:border-[#2A2B36] dark:bg-[#1C1D24] dark:shadow-[0_12px_30px_rgba(0,0,0,0.45)]';
const BONO_BTN_PRIMARY =
  'tactile inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-[#FF5E00] px-4 text-xs font-extrabold text-white shadow-[0_6px_14px_-6px_rgba(0,0,0,0.25)] transition-colors hover:bg-[#FF5E00]/90 focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#FF5E00] dark:text-white dark:hover:bg-[#F97316] dark:focus:ring-[#FF5E00]/60';
const BONO_BTN_SECONDARY =
  'tactile inline-flex h-9 items-center justify-center gap-1.5 rounded-full border border-[#E5E9EF] bg-white px-4 text-xs font-bold text-[#17212B] transition-colors hover:bg-[#F8FAFC] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#2A2B36] dark:bg-[#1C1D24] dark:text-white dark:hover:bg-[#252631] dark:focus:ring-[#FF5E00]/60';

function PaginationFooter({ resource, c }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/60 px-4 py-3 text-xs">
      <div className="flex items-center gap-2 text-[#667085] dark:text-[#94A3B8] font-semibold">
        <span>
          {c.pageLabel} {resource.pageNumber} · {resource.items.length} {c.itemsCount}
        </span>
        <span className="text-[#CBD5E1] dark:text-[#334155]">•</span>
        <span>{resource.pageInfo.hasMore ? c.moreAvailable : c.endOfList}</span>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={resource.goPrev}
          disabled={resource.loading || !resource.canPrev}
          className={`${BONO_BTN_SECONDARY} !h-8 !px-3`}
        >
          <IconChevronLeft size={14} aria-hidden="true" />
          {c.previous}
        </button>
        <button
          type="button"
          onClick={resource.goNext}
          disabled={resource.loading || !resource.canNext}
          className={`${BONO_BTN_SECONDARY} !h-8 !px-3`}
        >
          {c.next}
          <IconChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function useDashboardResource(onSessionEnded) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorInfo, setErrorInfo] = useState(null);
  const [stale, setStale] = useState(false);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setErrorInfo(null);
    try {
      const res = await safeFetchJson('/api/station/dashboard', { cache: 'no-store' });
      if (seq !== requestSeq.current) return;
      const payload = res?.data;
      if (!payload || typeof payload !== 'object' || !payload.generatedAt) {
        throw new Error('Invalid dashboard response');
      }
      setData(payload);
      setStale(false);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      const classified = classifyStationApiError(err);
      if (classified.kind === 'session') {
        onSessionEnded(classified.sessionKind);
      }
      setErrorInfo(classified);
      setData((prev) => {
        if (prev) setStale(true);
        return prev;
      });
    } finally {
      if (seq === requestSeq.current) {
        setLoading(false);
      }
    }
  }, [onSessionEnded]);

  return { data, loading, errorInfo, stale, refresh: load };
}

export default function StationWorkspaceClient({ station = 'KITCHEN', kdsHref }) {
  const { lang } = useLanguage();
  const c = COPY[lang] || COPY.en;
  const config = getStationWorkspaceConfig(station);
  const backHref = kdsHref || config.kdsHref;

  const [activeTab, setActiveTab] = useState('dashboard');
  const [sessionEnded, setSessionEnded] = useState(false);

  const [invSearch, setInvSearch] = useState('');
  const [invStatusFilter, setInvStatusFilter] = useState('ALL');
  const [menuSearch, setMenuSearch] = useState('');
  const [coverageFilter, setCoverageFilter] = useState('ALL');
  const [recipeSearch, setRecipeSearch] = useState('');
  const [recipeActiveFilter, setRecipeActiveFilter] = useState('ALL');

  const [inspectRecipe, setInspectRecipe] = useState(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState(null);

  const handleSessionEnded = useCallback(() => {
    setSessionEnded(true);
  }, []);

  const dashboardRes = useDashboardResource(handleSessionEnded);
  const inventoryRes = useCursorResource('/api/station/inventory', handleSessionEnded);
  const menuRes = useCursorResource('/api/station/menu', handleSessionEnded);
  const recipesRes = useCursorResource('/api/station/recipes', handleSessionEnded);

  useEffect(() => {
    const id = setTimeout(() => {
      dashboardRes.refresh();
      inventoryRes.resetToFirst();
      menuRes.resetToFirst();
      recipesRes.resetToFirst();
    }, 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenRecipeDetail = async (recipeId) => {
    if (!recipeId) return;
    setInspectRecipe({ id: recipeId });
    setInspectLoading(true);
    setInspectError(null);
    try {
      const res = await safeFetchJson(`/api/station/recipes/${encodeURIComponent(recipeId)}`, {
        cache: 'no-store',
      });
      if (!res?.data?.recipe) throw new Error('Invalid recipe response');
      setInspectRecipe(res.data.recipe);
    } catch (err) {
      const classified = classifyStationApiError(err);
      if (classified.kind === 'session') handleSessionEnded();
      setInspectError(classified);
    } finally {
      setInspectLoading(false);
    }
  };

  const handleSignInAgain = async () => {
    try {
      await tabLogout();
    } catch {}
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const visibleInventory = filterStationInventory(inventoryRes.items, invSearch, invStatusFilter);
  const visibleMenu = filterStationMenuItems(menuRes.items, menuSearch, coverageFilter);
  const visibleRecipes = filterStationRecipes(recipesRes.items, recipeSearch, recipeActiveFilter);
  const coverageCounts = summarizeCoverageCounts(menuRes.items);

  const openInventoryFiltered = (statusKey) => {
    setInvStatusFilter(statusKey);
    setActiveTab('inventory');
  };

  const openMenuFiltered = (covKey) => {
    setCoverageFilter(covKey);
    setActiveTab('menu');
  };

  const dash = dashboardRes.data;

  const STATION_SHORT_TITLES = {
    KITCHEN: { en: 'Kitchen', am: 'ኩሽና', om: 'Kushinaa' },
    BARISTA: { en: 'Barista', am: 'ባሪስታ', om: 'Barista' },
    HOT_DRINK: { en: 'Jebena Buna', am: 'ጀበና ቡና', om: 'Jabanaa Buna' },
  };
  const titleSet = STATION_SHORT_TITLES[config.station] || STATION_SHORT_TITLES.KITCHEN;
  const stationTitle =
    lang === 'am' ? titleSet.am : lang === 'om' ? titleSet.om : titleSet.en;

  return (
    <div className="min-h-screen bg-[#F3F5F7] dark:bg-[#12131A] text-[#17212B] dark:text-white">
      {sessionEnded && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={c.sessionEndedTitle}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] p-6 shadow-2xl text-center">
            <IconAlertTriangleFilled size={32} className="mx-auto text-amber-500 mb-3" aria-hidden="true" />
            <h2 className="text-base font-black">{c.sessionEndedTitle}</h2>
            <p className="mt-2 text-xs text-[#667085] dark:text-[#94A3B8]">{c.sessionEndedDesc}</p>
            <button
              type="button"
              onClick={handleSignInAgain}
              className="mt-4 inline-flex h-10 items-center justify-center rounded-xl bg-[#FF5E00] dark:bg-[#FF5E00] px-5 text-xs font-black uppercase tracking-wide text-white dark:text-white shadow-sm"
            >
              {c.signInAgain}
            </button>
          </div>
        </div>
      )}

      <div className="mx-auto w-full max-w-7xl px-4 pt-4 sm:px-6 sm:pt-6">
        <header className={`${BONO_CARD} px-4 py-3 sm:px-6`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <Link href={backHref} className={BONO_BTN_SECONDARY}>
                  <IconArrowLeft size={14} aria-hidden="true" />
                  {c.backToKds}
                </Link>
                <h1 className="text-xl font-black tracking-tight text-[#17212B] dark:text-white sm:text-2xl">
                  {stationTitle}
                </h1>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <LanguageToggle />
              <ThemeToggleHome />
            </div>
          </div>

          {/* Workspace Tab Navigation */}
          <nav
            aria-label="Station Workspace Tabs"
            className="mt-3 flex flex-wrap gap-2"
          >
            {[
              { key: 'dashboard', label: c.tabDashboard, Icon: IconDashboardFilled },
              {
                key: 'inventory',
                label: c.tabInventory,
                Icon: IconArchiveFilled,
                count: inventoryRes.loading ? '…' : inventoryRes.items.length,
              },
              {
                key: 'menu',
                label: c.tabMenu,
                Icon: IconBookFilled,
                count: menuRes.loading ? '…' : menuRes.items.length,
              },
              {
                key: 'recipes',
                label: c.tabRecipes,
                Icon: IconChefHat,
                count: recipesRes.loading ? '…' : recipesRes.items.length,
              },
            ].map(({ key, label, Icon, count }) => {
              const active = activeTab === key;
              const tabClass = `tactile inline-flex h-10 items-center gap-2 rounded-full border px-4 text-xs font-extrabold transition-colors focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60 ${
                active
                  ? 'border-[#FF5E00] bg-[#FF5E00] text-white shadow-[0_8px_18px_-8px_rgba(0,0,0,0.3)] dark:border-[#FF5E00] dark:bg-[#FF5E00] dark:text-white'
                  : 'border-[#E5E9EF] bg-white text-[#17212B] hover:bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#1C1D24] dark:text-white dark:hover:bg-[#252631]'
              }`;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveTab(key)}
                  aria-pressed={active}
                  className={tabClass}
                >
                  <Icon size={15} aria-hidden="true" />
                  {label}
                  {count !== undefined && (
                    <span className="rounded-full bg-black/10 dark:bg-white/15 px-1.5 py-0.5 text-[10px]">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </header>
      </div>

      <main className="mx-auto mt-4 w-full max-w-7xl space-y-4 px-4 pb-4 sm:px-6 sm:pb-6">
        {/* TAB 0: STATION DASHBOARD */}
        {activeTab === 'dashboard' && (
          <section aria-label="Station Operational Dashboard" className="space-y-4">

            {dashboardRes.stale && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800/60 px-4 py-3 text-xs font-bold text-amber-900 dark:text-amber-200">
                <span>{c.dashStaleWarning}</span>
                <button
                  type="button"
                  onClick={dashboardRes.refresh}
                  className="rounded-lg bg-amber-600 px-3 py-1 text-white font-black"
                >
                  {c.retry}
                </button>
              </div>
            )}

            {dash?.partial && (
              <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800/60 px-4 py-3 text-xs font-bold text-amber-900 dark:text-amber-200">
                {c.dashPartialWarning}
              </div>
            )}

            {dashboardRes.errorInfo && !dash ? (
              <div role="alert" className="rounded-2xl border border-[#FECACA] bg-white dark:bg-[#1C1D24] p-8 text-center space-y-3">
                <p className="text-sm font-bold text-[#DC2626] dark:text-[#FCA5A5]">
                  {formatErrorMessage(dashboardRes.errorInfo, c)}
                </p>
                <button
                  type="button"
                  onClick={dashboardRes.refresh}
                  className="rounded-xl bg-[#17212B] dark:bg-[#FF5E00] px-4 py-2 text-xs font-black text-white"
                >
                  {c.retry}
                </button>
              </div>
            ) : dashboardRes.loading && !dash ? (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-24 animate-pulse rounded-2xl bg-white dark:bg-[#1C1D24] border border-[#E5E9EF] dark:border-[#2A2B36]" />
                ))}
              </div>
            ) : (
              <>
                {/* B1. Inventory Overview */}
                <div className={`${BONO_CARD} p-4 sm:p-5 space-y-3`}>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[11px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">
                      {c.dashInvOverview}
                    </h2>
                    {dash?.inventory?.summary?.statusConflictCount > 0 && (
                      <span className="rounded-full border border-[#E5E9EF] bg-[#F8FAFC] px-2.5 py-0.5 text-[10px] font-bold text-[#667085] dark:border-[#2A2B36] dark:bg-[#12131A] dark:text-[#94A3B8]">
                        {c.dashStatusConflicts}: {dash.inventory.summary.statusConflictCount}
                      </span>
                    )}
                  </div>

                  {!dash?.inventory ? (
                    <p className="text-xs font-bold text-[#DC2626] dark:text-[#FCA5A5]">{c.dashUnavailableMetric}</p>
                  ) : (
                    <div className="grid gap-3 grid-cols-2 lg:grid-cols-5">
                      <button
                        type="button"
                        onClick={() => openInventoryFiltered('ALL')}
                        className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                      >
                        <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashTotalInv}</p>
                        <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.inventory.summary.totalItems}</p>
                      </button>
                      <button
                        type="button"
                        onClick={() => openInventoryFiltered('OUT_OF_STOCK')}
                        className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                      >
                        <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashZeroAvail}</p>
                        <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.inventory.summary.zeroAvailableCount}</p>
                      </button>
                      <button
                        type="button"
                        onClick={() => openInventoryFiltered('LOW_STOCK')}
                        className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                      >
                        <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashLowStock}</p>
                        <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.inventory.summary.lowStockCount}</p>
                      </button>
                      <button
                        type="button"
                        onClick={() => openInventoryFiltered('IN_STOCK')}
                        className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                      >
                        <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashInStock}</p>
                        <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.inventory.summary.inStockCount}</p>
                      </button>
                      <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left">
                        <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashPositiveAvail}</p>
                        <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.inventory.summary.positiveAvailableCount}</p>
                      </div>
                    </div>
                  )}
                </div>

                {/* B2. Inventory Attention List */}
                {dash?.inventory && (
                  <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] shadow-sm overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/40 px-4 py-3">
                      <h3 className="text-xs font-black uppercase tracking-wider text-[#17212B] dark:text-white">
                        {c.dashInvAttention} ({dash.inventory.summary.attentionCount})
                      </h3>
                      {dash.inventory.attentionTruncated && (
                        <span className="text-[11px] font-semibold text-[#667085] dark:text-[#94A3B8]">{c.dashTruncatedList}</span>
                      )}
                    </div>
                    {dash.inventory.attentionItems.length === 0 ? (
                      <p className="p-6 text-center text-xs font-bold text-[#15803D] dark:text-[#6EE7B7]">
                        {c.dashNoInvAttention}
                      </p>
                    ) : (
                      <div className="divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                        {dash.inventory.attentionItems.map((it) => {
                          const att = formatStationAttentionItemDisplay(it, c);
                          return (
                          <div key={it.itemId} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <p className="text-sm font-black">{att.name}</p>
                              <p className="text-[11px] text-[#667085] dark:text-[#94A3B8]">
                                {it.reasons.includes('ZERO_AVAILABLE') && c.dashReasonZero}
                                {it.reasons.includes('BELOW_MINIMUM') && c.dashReasonLow}
                                {it.reasons.includes('STATUS_CONFLICT') &&
                                  `${it.reasons.length > 1 ? ' · ' : ''}${c.dashReasonConflict} (${c.dashPersistedStatus}: ${att.persistedStatusLabel})`}
                              </p>
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="text-xs font-black tabular-nums">
                                {it.availableStock} / {it.minimumStock} {it.unit}
                              </span>
                              <span className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase ${invStatusBadge(it.derivedStatus)}`}>
                                {att.derivedStatusLabel}
                              </span>
                            </div>
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* B3. MenuItem & Recipe Coverage Overview */}
                <div className={`${BONO_CARD} p-4 sm:p-5 space-y-3`}>
                  <h2 className="text-[11px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">
                    {c.dashCovOverview}
                  </h2>

                  {!dash?.coverage ? (
                    <p className="text-xs font-bold text-[#DC2626] dark:text-[#FCA5A5]">{c.dashUnavailableMetric}</p>
                  ) : (
                    <>
                      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
                        <button
                          type="button"
                          onClick={() => openMenuFiltered('ALL')}
                          className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                        >
                          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashTotalMenu}</p>
                          <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.coverage.summary.totalMenuItems}</p>
                        </button>
                        <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left">
                          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashTrackedMenu}</p>
                          <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.coverage.summary.trackedCount}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.COVERED)}
                          className="tactile rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left transition-colors hover:bg-white dark:hover:bg-[#1C1D24] focus:outline-none focus:ring-2 focus:ring-[#FF5E00]/60 dark:focus:ring-[#FF5E00]/60"
                        >
                          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.covCovered}</p>
                          <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.coverage.summary.coveredCount}</p>
                        </button>
                        <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] p-3.5 sm:p-4 text-left">
                          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#667085] dark:text-[#94A3B8]">{c.dashNeedsRecipeAttn}</p>
                          <p className="mt-0.5 text-2xl font-black tabular-nums text-[#17212B] dark:text-white">{dash.coverage.summary.needsRecipeAttentionCount}</p>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.MISSING_RECIPE)}
                          className="rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[#17212B] dark:text-white transition-colors hover:bg-white dark:hover:bg-[#1C1D24]"
                        >
                          {c.covMissing}: {dash.coverage.summary.missingRecipeCount}
                        </button>
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.INACTIVE_RECIPE)}
                          className="rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[#17212B] dark:text-white transition-colors hover:bg-white dark:hover:bg-[#1C1D24]"
                        >
                          {c.covInactive}: {dash.coverage.summary.inactiveRecipeCount}
                        </button>
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.INVALID_RECIPE)}
                          className="rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[#17212B] dark:text-white transition-colors hover:bg-white dark:hover:bg-[#1C1D24]"
                        >
                          {c.covInvalid}: {dash.coverage.summary.invalidRecipeCount}
                        </button>
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.UNTRACKED)}
                          className="rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[#667085] dark:text-[#94A3B8] transition-colors hover:bg-white dark:hover:bg-[#1C1D24]"
                        >
                          {c.covUntracked}: {dash.coverage.summary.untrackedCount}
                        </button>
                        <button
                          type="button"
                          onClick={() => openMenuFiltered(RECIPE_COVERAGE.UNKNOWN_POLICY)}
                          className="rounded-xl border border-[#E5E9EF] bg-[#F8FAFC] dark:border-[#2A2B36] dark:bg-[#12131A] px-3 py-1.5 text-xs font-bold text-[#667085] dark:text-[#94A3B8] transition-colors hover:bg-white dark:hover:bg-[#1C1D24]"
                        >
                          {c.covUnknown}: {dash.coverage.summary.unknownPolicyCount}
                        </button>
                      </div>
                      {dash.coverage.summary.invalidRecipeCount > 0 && (
                        <p className="text-[11px] text-[#667085] dark:text-[#94A3B8]">
                          {c.covInvalidQualifier}
                        </p>
                      )}
                    </>
                  )}
                </div>

                {/* B4. Recipe Attention List */}
                {dash?.coverage && (
                  <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] shadow-sm overflow-hidden">
                    <div className="border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/40 px-4 py-3">
                      <h3 className="text-xs font-black uppercase tracking-wider text-[#17212B] dark:text-white">
                        {c.dashRecipeAttention}
                      </h3>
                    </div>
                    {dash.coverage.summary.needsRecipeAttentionCount === 0 && dash.coverage.summary.unknownPolicyCount === 0 ? (
                      <p className="p-6 text-center text-xs font-bold text-[#15803D] dark:text-[#6EE7B7]">
                        {c.dashNoRecipeAttention}
                      </p>
                    ) : (
                      <div className="divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                        {[
                          ...dash.coverage.attention.missingRecipeItems,
                          ...dash.coverage.attention.inactiveRecipeItems,
                          ...dash.coverage.attention.invalidRecipeItems,
                          ...dash.coverage.attention.unknownPolicyItems,
                        ].map((item) => {
                          const isUnknown = item.recipeCoverage === RECIPE_COVERAGE.UNKNOWN_POLICY;
                          const menuDisp = formatStationMenuItemDisplay(item, c);
                          return (
                            <div key={item.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                              <div className="space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="text-sm font-black">{menuDisp.name}</p>
                                  <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${coverageBadgeStyle(item.recipeCoverage)}`}>
                                    {coverageLabel(item.recipeCoverage, c)}
                                  </span>
                                </div>
                                <p className="text-[11px] text-[#667085] dark:text-[#94A3B8]">
                                  {menuDisp.category}
                                  {menuDisp.policyLabel ? ` · ${menuDisp.policyLabel}` : ''}
                                </p>
                              </div>
                              <Link
                                href={isUnknown ? managerMenuPolicyHref() : managerRecipeSetupHref(item.id)}
                                className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] px-3 text-xs font-bold"
                                title={c.mgrAuthRequiredHint}
                              >
                                {isUnknown ? c.reviewPolicyMgr : c.setupRecipeMgr}
                                <IconExternalLink size={12} aria-hidden="true" />
                              </Link>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {/* TAB 1: STATION INVENTORY */}
        {activeTab === 'inventory' && (
          <section className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] shadow-sm overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/40 px-4 py-3.5">
              <div className="flex flex-wrap items-center gap-2 flex-1">
                <div className="relative flex-1 min-w-[200px] max-w-md">
                  <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#667085]" aria-hidden="true" />
                  <input
                    type="search"
                    value={invSearch}
                    onChange={(e) => setInvSearch(e.target.value)}
                    placeholder={c.searchPlaceholderInv}
                    aria-label={c.searchPlaceholderInv}
                    className="h-9 w-full rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] pl-9 pr-3 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-[#FF5E00] dark:focus:ring-[#FF5E00]"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {[
                    { key: 'ALL', label: c.statusFilterAll },
                    { key: 'OUT_OF_STOCK', label: c.statusFilterOut },
                    { key: 'LOW_STOCK', label: c.statusFilterLow },
                    { key: 'IN_STOCK', label: c.statusFilterIn },
                  ].map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setInvStatusFilter(opt.key)}
                      className={`h-9 rounded-xl px-2.5 text-xs font-bold border ${
                        invStatusFilter === opt.key
                          ? 'bg-[#17212B] dark:bg-[#FF5E00] text-white border-transparent'
                          : 'bg-white dark:bg-[#12131A] text-[#667085] dark:text-[#94A3B8] border-[#E5E9EF] dark:border-[#2A2B36]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {inventoryRes.pageInfo.hasMore && invSearch.trim() && (
                  <span className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                    {c.searchPageScopeNote} ({inventoryRes.items.length})
                  </span>
                )}
                <button
                  type="button"
                  onClick={inventoryRes.refresh}
                  disabled={inventoryRes.loading}
                  className={BONO_BTN_SECONDARY}
                >
                  <IconRefresh size={14} className={inventoryRes.loading ? 'animate-spin' : ''} aria-hidden="true" />
                  {c.refresh}
                </button>
              </div>
            </div>

            {inventoryRes.errorInfo ? (
              <div role="alert" className="p-8 text-center space-y-3">
                <p className="text-sm font-bold text-[#DC2626] dark:text-[#FCA5A5]">
                  {formatErrorMessage(inventoryRes.errorInfo, c)}
                </p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={inventoryRes.refresh}
                    className="rounded-xl bg-[#17212B] dark:bg-[#FF5E00] px-4 py-2 text-xs font-black text-white"
                  >
                    {c.retry}
                  </button>
                  {inventoryRes.errorInfo.kind === 'invalidCursor' && (
                    <button
                      type="button"
                      onClick={inventoryRes.resetToFirst}
                      className="rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] px-4 py-2 text-xs font-bold"
                    >
                      {c.resetPage}
                    </button>
                  )}
                </div>
              </div>
            ) : inventoryRes.loading ? (
              <div className="p-6 space-y-3">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-12 animate-pulse rounded-xl bg-[#F3F5F7] dark:bg-[#2A2B36]/50" />
                ))}
              </div>
            ) : inventoryRes.items.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.emptyInventory}</p>
              </div>
            ) : visibleInventory.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.noResults}</p>
              </div>
            ) : (
              <>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#F8FAFC] dark:bg-[#12131A] text-[11px] uppercase tracking-wide text-[#667085] dark:text-[#94A3B8]">
                      <tr>
                        <th className="px-4 py-3 font-black">{c.colItem}</th>
                        <th className="px-4 py-3 font-black">{c.colCategory}</th>
                        <th className="px-4 py-3 font-black">{c.colStockArea}</th>
                        <th className="px-4 py-3 text-right font-black">{c.colAvailable}</th>
                        <th className="px-4 py-3 text-right font-black">{c.colMin}</th>
                        <th className="px-4 py-3 font-black">{c.colStores}</th>
                        <th className="px-4 py-3 text-right font-black">{c.colStatus}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                      {visibleInventory.map((item) => {
                        const invDisp = formatStationInventoryDisplay(item, c);
                        return (
                        <tr key={item.id || item._id} className="hover:bg-[#F8FAFC] dark:hover:bg-[#12131A]/40">
                          <td className="px-4 py-3 font-bold text-sm">{invDisp.name}</td>
                          <td className="px-4 py-3 text-[#667085] dark:text-[#94A3B8]">{invDisp.category}</td>
                          <td className="px-4 py-3">
                            <span className="inline-flex rounded-full border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-2 py-0.5 text-[10px] font-black uppercase">
                              {item.stockGroup}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right font-black tabular-nums">
                            {item.availableStock ?? 0} {invDisp.unit}
                          </td>
                          <td className="px-4 py-3 text-right text-[#667085] dark:text-[#94A3B8] tabular-nums">
                            {item.minimumStock ?? 0} {invDisp.unit}
                          </td>
                          <td className="px-4 py-3">
                            {item.stores ? (
                              <div className="flex flex-wrap gap-1">
                                {INVENTORY_STORE_VALUES.map((st) => {
                                  const bal = item.stores[st];
                                  if (!bal) return null;
                                  return (
                                    <span
                                      key={st}
                                      className="inline-flex items-center gap-1 rounded-md border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-1.5 py-0.5 text-[10px] font-semibold"
                                      title={`${st}: ${c.onHand} ${bal.onHand}, ${c.reserved} ${bal.reserved}, ${c.availShort} ${bal.available}`}
                                    >
                                      <span className="font-black">{st}:</span> {bal.available}
                                    </span>
                                  );
                                })}
                              </div>
                            ) : (
                              <span className="text-[#667085] dark:text-[#94A3B8]">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <span className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase ${invStatusBadge(item.status)}`}>
                              {invDisp.statusLabel}
                            </span>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {/* Mobile cards */}
                <div className="md:hidden divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                  {visibleInventory.map((item) => {
                    const invDisp = formatStationInventoryDisplay(item, c);
                    return (
                    <div key={item.id || item._id} className="p-4 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-sm font-black">{invDisp.name}</p>
                          <p className="text-xs text-[#667085] dark:text-[#94A3B8]">
                            {invDisp.category} · {item.stockGroup}
                          </p>
                        </div>
                        <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${invStatusBadge(item.status)}`}>
                          {invDisp.statusLabel}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-xs">
                        <span>
                          {c.colAvailable}: <strong>{item.availableStock ?? 0} {invDisp.unit}</strong>
                        </span>
                        <span className="text-[#667085] dark:text-[#94A3B8]">
                          {c.colMin}: {item.minimumStock ?? 0} {invDisp.unit}
                        </span>
                      </div>
                      {item.stores && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {INVENTORY_STORE_VALUES.map((st) => {
                            const bal = item.stores[st];
                            if (!bal) return null;
                            return (
                              <span
                                key={st}
                                className="inline-flex rounded-md border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-1.5 py-0.5 text-[10px] font-semibold"
                              >
                                {st}: {bal.available}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    );
                  })}
                </div>
              </>
            )}

            <PaginationFooter resource={inventoryRes} c={c} />
          </section>
        )}

        {/* TAB 2: MENU & RECIPE COVERAGE */}
        {activeTab === 'menu' && (
          <section className="space-y-4">
            {/* Coverage Summary Bar (loaded page counts, no misleading percentages) */}
            <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] p-4 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-bold text-[#667085] dark:text-[#94A3B8]">
                  {c.covCountsNote}
                </p>
                {menuRes.pageInfo.hasMore && (
                  <span className="rounded-full bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/40 px-2.5 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-300">
                    {c.moreAvailable}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setCoverageFilter('ALL')}
                  className={`rounded-xl px-3 py-1.5 text-xs font-bold border transition-all ${
                    coverageFilter === 'ALL'
                      ? 'bg-[#17212B] dark:bg-[#FF5E00] text-white border-transparent'
                      : 'bg-[#F8FAFC] dark:bg-[#12131A] text-[#667085] dark:text-[#94A3B8] border-[#E5E9EF] dark:border-[#2A2B36]'
                  }`}
                >
                  {c.covAll} ({coverageCounts.total})
                </button>
                {COVERAGE_STATUS_ORDER.map((statusKey) => (
                  <button
                    key={statusKey}
                    type="button"
                    onClick={() => setCoverageFilter(statusKey)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-bold border transition-all ${
                      coverageFilter === statusKey
                        ? 'bg-[#17212B] dark:bg-[#FF5E00] text-white border-transparent'
                        : 'bg-[#F8FAFC] dark:bg-[#12131A] text-[#667085] dark:text-[#94A3B8] border-[#E5E9EF] dark:border-[#2A2B36]'
                    }`}
                  >
                    {coverageLabel(statusKey, c)} ({coverageCounts[statusKey] || 0})
                  </button>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] shadow-sm overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/40 px-4 py-3.5">
                <div className="relative flex-1 min-w-[220px] max-w-md">
                  <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#667085]" aria-hidden="true" />
                  <input
                    type="search"
                    value={menuSearch}
                    onChange={(e) => setMenuSearch(e.target.value)}
                    placeholder={c.searchPlaceholderMenu}
                    aria-label={c.searchPlaceholderMenu}
                    className="h-9 w-full rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] pl-9 pr-3 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-[#FF5E00] dark:focus:ring-[#FF5E00]"
                  />
                </div>
                <div className="flex items-center gap-2">
                  {menuRes.pageInfo.hasMore && menuSearch.trim() && (
                    <span className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                      {c.searchPageScopeNote} ({menuRes.items.length})
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={menuRes.refresh}
                    disabled={menuRes.loading}
                    className={BONO_BTN_SECONDARY}
                  >
                    <IconRefresh size={14} className={menuRes.loading ? 'animate-spin' : ''} aria-hidden="true" />
                    {c.refresh}
                  </button>
                </div>
              </div>

              {menuRes.errorInfo ? (
                <div role="alert" className="p-8 text-center space-y-3">
                  <p className="text-sm font-bold text-[#DC2626] dark:text-[#FCA5A5]">
                    {formatErrorMessage(menuRes.errorInfo, c)}
                  </p>
                  <div className="flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={menuRes.refresh}
                      className="rounded-xl bg-[#17212B] dark:bg-[#FF5E00] px-4 py-2 text-xs font-black text-white"
                    >
                      {c.retry}
                    </button>
                    {menuRes.errorInfo.kind === 'invalidCursor' && (
                      <button
                        type="button"
                        onClick={menuRes.resetToFirst}
                        className="rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] px-4 py-2 text-xs font-bold"
                      >
                        {c.resetPage}
                      </button>
                    )}
                  </div>
                </div>
              ) : menuRes.loading ? (
                <div className="p-6 space-y-3">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="h-14 animate-pulse rounded-xl bg-[#F3F5F7] dark:bg-[#2A2B36]/50" />
                  ))}
                </div>
              ) : menuRes.items.length === 0 ? (
                <div className="p-10 text-center">
                  <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.emptyMenu}</p>
                </div>
              ) : visibleMenu.length === 0 ? (
                <div className="p-10 text-center">
                  <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.noResults}</p>
                </div>
              ) : (
                <div className="divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                  {visibleMenu.map((item) => {
                    const cov = item.recipeCoverage;
                    const menuDisp = formatStationMenuItemDisplay(item, c);
                    const needsSetup =
                      cov === RECIPE_COVERAGE.MISSING_RECIPE ||
                      cov === RECIPE_COVERAGE.INACTIVE_RECIPE ||
                      cov === RECIPE_COVERAGE.INVALID_RECIPE;
                    return (
                      <div key={item.id || item._id} className="p-4 flex flex-wrap items-center justify-between gap-3 hover:bg-[#F8FAFC] dark:hover:bg-[#12131A]/40">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-black">{menuDisp.name}</p>
                            <span className="rounded-full border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-2 py-0.5 text-[10px] font-bold text-[#667085] dark:text-[#94A3B8]">
                              {menuDisp.category}
                            </span>
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${
                              item.isAvailable
                                ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]'
                                : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400'
                            }`}>
                              {item.isAvailable ? c.availableYes : c.availableNo}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            {menuDisp.policyLabel && (
                              <span className="font-bold text-[#667085] dark:text-[#94A3B8]">
                                {c.colPolicy}: <strong>{menuDisp.policyLabel}</strong>
                              </span>
                            )}
                            <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${coverageBadgeStyle(cov)}`}>
                              {coverageLabel(cov, c)}
                            </span>
                          </div>
                          {cov === RECIPE_COVERAGE.INVALID_RECIPE && (
                            <p className="text-[11px] text-orange-700 dark:text-orange-300">{c.covInvalidQualifier}</p>
                          )}
                          {cov === RECIPE_COVERAGE.UNTRACKED && (
                            <p className="text-[11px] text-[#667085] dark:text-[#94A3B8]">{c.covUntrackedNote}</p>
                          )}
                          {cov === RECIPE_COVERAGE.UNKNOWN_POLICY && (
                            <p className="text-[11px] text-[#667085] dark:text-[#94A3B8]">{c.covUnknownNote}</p>
                          )}
                        </div>

                        <div className="flex flex-col items-end gap-1">
                          {needsSetup && (
                            <Link
                              href={managerRecipeSetupHref(item.id || item._id)}
                              className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-[#17212B] dark:bg-[#FF5E00] px-3 text-xs font-black text-white shadow-sm"
                              title={c.mgrAuthRequiredHint}
                            >
                              {c.setupRecipeMgr}
                              <IconExternalLink size={13} aria-hidden="true" />
                            </Link>
                          )}
                          {cov === RECIPE_COVERAGE.COVERED && (
                            <Link
                              href={managerRecipeListHref()}
                              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[#17212B] dark:text-white"
                              title={c.mgrAuthRequiredHint}
                            >
                              {c.editRecipeMgr}
                              <IconExternalLink size={13} aria-hidden="true" />
                            </Link>
                          )}
                          {cov === RECIPE_COVERAGE.UNKNOWN_POLICY && (
                            <Link
                              href={managerMenuPolicyHref()}
                              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[#667085] dark:text-[#94A3B8]"
                              title={c.mgrAuthRequiredHint}
                            >
                              {c.reviewPolicyMgr}
                              <IconExternalLink size={13} aria-hidden="true" />
                            </Link>
                          )}
                          {cov !== RECIPE_COVERAGE.UNTRACKED && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#667085] dark:text-[#94A3B8]">
                              <IconShieldCheck size={11} aria-hidden="true" />
                              {c.mgrAuthRequiredHint}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <PaginationFooter resource={menuRes} c={c} />
            </div>
          </section>
        )}

        {/* TAB 3: STATION RECIPES */}
        {activeTab === 'recipes' && (
          <section className="rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] shadow-sm overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A]/40 px-4 py-3.5">
              <div className="flex flex-wrap items-center gap-2 flex-1">
                <div className="relative flex-1 min-w-[200px] max-w-md">
                  <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#667085]" aria-hidden="true" />
                  <input
                    type="search"
                    value={recipeSearch}
                    onChange={(e) => setRecipeSearch(e.target.value)}
                    placeholder={c.searchPlaceholderRecipes}
                    aria-label={c.searchPlaceholderRecipes}
                    className="h-9 w-full rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] pl-9 pr-3 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-[#FF5E00] dark:focus:ring-[#FF5E00]"
                  />
                </div>
                <div className="flex items-center gap-1">
                  {(['ALL', 'ACTIVE', 'INACTIVE']).map((stateKey) => (
                    <button
                      key={stateKey}
                      type="button"
                      onClick={() => setRecipeActiveFilter(stateKey)}
                      className={`h-9 rounded-xl px-3 text-xs font-bold border ${
                        recipeActiveFilter === stateKey
                          ? 'bg-[#17212B] dark:bg-[#FF5E00] text-white border-transparent'
                          : 'bg-white dark:bg-[#12131A] text-[#667085] dark:text-[#94A3B8] border-[#E5E9EF] dark:border-[#2A2B36]'
                      }`}
                    >
                      {stateKey === 'ALL' ? c.filterAll : stateKey === 'ACTIVE' ? c.filterActive : c.filterInactive}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {recipesRes.pageInfo.hasMore && recipeSearch.trim() && (
                  <span className="text-[11px] font-medium text-[#667085] dark:text-[#94A3B8]">
                    {c.searchPageScopeNote} ({recipesRes.items.length})
                  </span>
                )}
                <button
                  type="button"
                  onClick={recipesRes.refresh}
                  disabled={recipesRes.loading}
                  className={BONO_BTN_SECONDARY}
                >
                  <IconRefresh size={14} className={recipesRes.loading ? 'animate-spin' : ''} aria-hidden="true" />
                  {c.refresh}
                </button>
              </div>
            </div>

            {recipesRes.errorInfo ? (
              <div role="alert" className="p-8 text-center space-y-3">
                <p className="text-sm font-bold text-[#DC2626] dark:text-[#FCA5A5]">
                  {formatErrorMessage(recipesRes.errorInfo, c)}
                </p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={recipesRes.refresh}
                    className="rounded-xl bg-[#17212B] dark:bg-[#FF5E00] px-4 py-2 text-xs font-black text-white"
                  >
                    {c.retry}
                  </button>
                  {recipesRes.errorInfo.kind === 'invalidCursor' && (
                    <button
                      type="button"
                      onClick={recipesRes.resetToFirst}
                      className="rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] px-4 py-2 text-xs font-bold"
                    >
                      {c.resetPage}
                    </button>
                  )}
                </div>
              </div>
            ) : recipesRes.loading ? (
              <div className="p-6 space-y-3">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-20 animate-pulse rounded-xl bg-[#F3F5F7] dark:bg-[#2A2B36]/50" />
                ))}
              </div>
            ) : recipesRes.items.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.emptyRecipes}</p>
              </div>
            ) : visibleRecipes.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-sm font-bold text-[#667085] dark:text-[#94A3B8]">{c.noResults}</p>
              </div>
            ) : (
              <div className="divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                {visibleRecipes.map((recipe) => {
                  const active = recipe.isActive !== false;
                  const recDisp = formatStationRecipeDisplay(recipe, c);
                  return (
                    <div key={recipe.id || recipe._id} className="p-4 flex flex-wrap items-start justify-between gap-3 hover:bg-[#F8FAFC] dark:hover:bg-[#12131A]/40">
                      <div className="min-w-0 space-y-2 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-black">
                            {recDisp.menuName}
                          </p>
                          {recDisp.menuCategory && (
                            <span className="rounded-full border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-2 py-0.5 text-[10px] font-bold text-[#667085] dark:text-[#94A3B8]">
                              {recDisp.menuCategory}
                            </span>
                          )}
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-black uppercase ${
                            active
                              ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]'
                              : 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5]'
                          }`}>
                            {active ? c.activeBadge : c.inactiveBadge}
                          </span>
                          <span className="text-[11px] font-semibold text-[#667085] dark:text-[#94A3B8]">
                            {recipe.ingredientsCount ?? (recipe.ingredients?.length || 0)} {c.ingredientsCount}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {recDisp.ingredients.length === 0 ? (
                            <span className="text-xs text-[#667085] dark:text-[#94A3B8]">{c.noIngredients}</span>
                          ) : (
                            recDisp.ingredients.map((ing, idx) => (
                              <span
                                key={`${ing.inventoryItemId || 'ing'}-${idx}`}
                                className="inline-flex items-center gap-1 rounded-full border border-[#E5E9EF] dark:border-[#2A2B36] bg-[#F8FAFC] dark:bg-[#12131A] px-2.5 py-0.5 text-xs font-semibold"
                              >
                                <span className={ing.name ? '' : 'italic text-amber-600 dark:text-amber-400'}>
                                  {ing.displayName}
                                </span>
                                <span className="font-black text-[#17212B] dark:text-white">
                                  {ing.quantity} {ing.displayUnit}
                                </span>
                              </span>
                            ))
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenRecipeDetail(recipe.id || recipe._id)}
                          className="inline-flex h-8 items-center gap-1 rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] px-3 text-xs font-bold"
                        >
                          <IconEye size={14} aria-hidden="true" />
                          {c.inspectRecipe}
                        </button>
                        <Link
                          href={managerRecipeListHref()}
                          className="inline-flex h-8 items-center gap-1 rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#12131A] px-3 text-xs font-bold text-[#667085] dark:text-[#94A3B8]"
                          title={c.mgrAuthRequiredHint}
                        >
                          {c.editRecipeMgr}
                          <IconExternalLink size={13} aria-hidden="true" />
                        </Link>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <PaginationFooter resource={recipesRes} c={c} />
          </section>
        )}
      </main>

      {/* Station Recipe Detail Modal (GET /api/station/recipes/[id]) */}
      {inspectRecipe && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={c.recipeDetailsTitle}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-lg rounded-2xl border border-[#E5E9EF] dark:border-[#2A2B36] bg-white dark:bg-[#1C1D24] p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-[#E5E9EF]/60 dark:border-[#2A2B36] pb-3">
              <h3 className="text-sm font-black">{c.recipeDetailsTitle}</h3>
              <button
                type="button"
                onClick={() => {
                  setInspectRecipe(null);
                  setInspectError(null);
                }}
                className="rounded-lg px-2.5 py-1 text-xs font-bold text-[#667085] hover:bg-[#F3F5F7] dark:hover:bg-[#252631]"
              >
                {c.close}
              </button>
            </div>

            {inspectLoading ? (
              <p className="py-6 text-center text-xs font-semibold text-[#667085]">{c.loadingDetails}</p>
            ) : inspectError ? (
              <div role="alert" className="py-4 text-center space-y-2">
                <p className="text-xs font-bold text-[#DC2626] dark:text-[#FCA5A5]">
                  {formatErrorMessage(inspectError, c)}
                </p>
              </div>
            ) : (() => {
              const modalRec = formatStationRecipeDisplay(inspectRecipe, c);
              return (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-base font-black">{modalRec.menuName}</p>
                    <p className="text-xs text-[#667085] dark:text-[#94A3B8]">
                      {modalRec.menuCategory || c.generalCategory} · {stationTitle}
                    </p>
                  </div>
                  <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase ${
                    inspectRecipe.isActive !== false
                      ? 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0] dark:bg-[rgba(16,185,129,0.12)] dark:text-[#6EE7B7]'
                      : 'bg-[#FEF2F2] text-[#DC2626] border-[#FECACA] dark:bg-[#2A2B36] dark:text-[#FCA5A5]'
                  }`}>
                    {inspectRecipe.isActive !== false ? c.activeBadge : c.inactiveBadge}
                  </span>
                </div>

                <div className="rounded-xl border border-[#E5E9EF] dark:border-[#2A2B36] divide-y divide-[#E5E9EF]/60 dark:divide-[#2A2B36]">
                  {modalRec.ingredients.length === 0 ? (
                    <p className="p-3 text-xs text-[#667085]">{c.noIngredients}</p>
                  ) : (
                    modalRec.ingredients.map((ing, idx) => (
                      <div key={`${ing.inventoryItemId || 'row'}-${idx}`} className="flex items-center justify-between px-3 py-2 text-xs">
                        <span className={ing.name ? 'font-bold' : 'italic text-amber-600 dark:text-amber-400'}>
                          {ing.displayName}
                        </span>
                        <span className="font-black tabular-nums">
                          {ing.quantity} {ing.displayUnit}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="flex items-center justify-between pt-2 text-[11px] text-[#667085] dark:text-[#94A3B8]">
                  <span className="inline-flex items-center gap-1">
                    <IconLock size={12} aria-hidden="true" />
                    {c.mgrAuthRequiredHint}
                  </span>
                  <Link
                    href={managerRecipeListHref()}
                    className="inline-flex items-center gap-1 font-bold text-[#17212B] dark:text-white underline"
                  >
                    {c.editRecipeMgr}
                    <IconExternalLink size={12} aria-hidden="true" />
                  </Link>
                </div>
              </div>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}
