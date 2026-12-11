'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, useEffect, useRef } from 'react';
import {
  IconDashboardFilled,
  IconBookFilled,
  IconArchiveFilled,
  IconBuildingStore,
  IconUsers,
  IconFileTypeCsv,
  IconFileTypePdf,
  IconBedFilled,
  IconClipboardListFilled,
  IconChevronLeft,
  IconChevronRight,
  IconGripVertical,
} from '@tabler/icons-react';

const STORAGE_KEY = 'bono_manager_sidebar_order';

// Sidebar entries — reusing actual existing routes and homepage icon set
// Kitchen/Barista intentionally omitted here (still available via homepage portals /kds + /barista)
const RAW_ENTRIES = [
  { id: 'reports', label: 'Manager Reports', href: '/manager/reports', icon: IconDashboardFilled, type: 'link' },
  { id: 'menu', label: 'Menu Management', href: '/manager/menu-crud', icon: IconBookFilled, type: 'link' },
  { id: 'inventory', label: 'Inventory', href: '/manager/inventory', icon: IconArchiveFilled, type: 'link' },
  { id: 'stores', label: 'Stores Management', href: '/manager/stores', icon: IconBuildingStore, type: 'link' },
  { id: 'staff', label: 'Staff Management', href: '/manager/staff', icon: IconUsers, type: 'link' },
  { id: 'hotelRooms', label: 'Room Management', href: '/hotel/rooms', icon: IconBedFilled, type: 'link' },
  { id: 'hotelReports', label: 'Room Reports', href: '/hotel/reports', icon: IconClipboardListFilled, type: 'link' },
  { id: 'exportCsv', label: 'Export CSV', icon: IconFileTypeCsv, type: 'action', action: 'exportCsv' },
  { id: 'exportPdf', label: 'Export PDF', icon: IconFileTypePdf, type: 'action', action: 'exportPdf' },
];

function reconcileOrder(savedOrder) {
  const validIds = new Set(RAW_ENTRIES.map((e) => e.id));
  const result = [];
  const seen = new Set();
  if (Array.isArray(savedOrder)) {
    for (const id of savedOrder) {
      if (validIds.has(id) && !seen.has(id)) {
        result.push(id);
        seen.add(id);
      }
    }
  }
  for (const e of RAW_ENTRIES) {
    if (!seen.has(e.id)) {
      result.push(e.id);
      seen.add(e.id);
    }
  }
  return result;
}

export default function ManagerSidebar({ onExportCsv, onExportPdf, hideCashier = false }) {
  const pathname = usePathname();
  const [order, setOrder] = useState(() => RAW_ENTRIES.map((e) => e.id));
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const dragIdRef = useRef(null);
  const [dragOverId, setDragOverId] = useState(null);
  const [draggingId, setDraggingId] = useState(null);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const saved = window.localStorage.getItem(STORAGE_KEY);
        if (saved) {
          const parsed = JSON.parse(saved);
          setOrder(reconcileOrder(parsed));
        }
      } catch {}
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveOrder = (newOrder) => {
    setOrder(newOrder);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(newOrder));
    } catch {}
  };

  const entries = order
    .filter((id) => !(hideCashier && id === 'cashier'))
    .map((id) => RAW_ENTRIES.find((e) => e.id === id))
    .filter(Boolean);

  const handleDragStart = (e, id) => {
    dragIdRef.current = id;
    setDraggingId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  };

  const handleDragOver = (e, id) => {
    e.preventDefault();
    if (dragIdRef.current === null || dragIdRef.current === id) return;
    setDragOverId(id);
  };

  const handleDrop = (e, targetId) => {
    e.preventDefault();
    const dragged = dragIdRef.current;
    if (!dragged || dragged === targetId) {
      setDragOverId(null);
      return;
    }
    const from = order.indexOf(dragged);
    const to = order.indexOf(targetId);
    if (from === -1 || to === -1) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, dragged);
    saveOrder(next);
    setDragOverId(null);
  };

  const handleDragEnd = () => {
    dragIdRef.current = null;
    setDraggingId(null);
    setDragOverId(null);
  };

  const handleKeyReorder = (id, direction) => {
    const idx = order.indexOf(id);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= order.length) return;
    const next = [...order];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    saveOrder(next);
  };

  const isActive = (href) => {
    if (!pathname) return false;
    if (href === '/manager/reports') {
      return pathname === '/manager/reports';
    }
    return pathname === href || pathname.startsWith(href + '/');
  };

  const handleAction = (entry) => {
    if (entry.action === 'exportCsv' && onExportCsv) {
      onExportCsv();
    } else if (entry.action === 'exportPdf' && onExportPdf) {
      onExportPdf();
    }
  };

  const renderItem = (entry) => {
    const Icon = entry.icon;
    const active = entry.href ? isActive(entry.href) : false;
    const isDragging = draggingId === entry.id;
    const isOver = dragOverId === entry.id;

    const isExportAction = entry.type === 'action';
    const isCsv = entry.action === 'exportCsv';
    const isPdf = entry.action === 'exportPdf';
    const hasCallback = isCsv ? Boolean(onExportCsv) : isPdf ? Boolean(onExportPdf) : false;
    const isActionDisabled = isExportAction && !hasCallback;

    // Full Accent Color Theme Contract with Glass-Effect Selected Item:
    // Light: Orange #FF5E00 surface -> text-white
    //   - Active: bg-white/40 dark:bg-black/25 text-[#344054] backdrop-blur-md border border-white/60 dark:border-white/30 border-l-4 border-l-white dark:border-l-white shadow-md
    //   - Inactive: text-white hover:bg-[#FF5E00]/90
    // Dark: Orange #FF5E00 surface -> text-white
    //   - Active: bg-white/20 dark:bg-black/25 text-white backdrop-blur-md border border-white/30 border-l-4 border-l-white shadow-md
    //   - Inactive: text-white hover:bg-[#FF5E00]/90
    const baseCls = `group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-bold transition-all tactile flex-1 min-w-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-current ${
      isActionDisabled
        ? 'cursor-not-allowed opacity-50 text-white dark:text-white'
        : active
        ? 'bg-white/40 text-[#344054] border border-white/60 border-l-4 border-l-white shadow-md backdrop-blur-md dark:bg-black/25 dark:text-white dark:border-white/30 dark:border-l-4 dark:border-l-white'
        : 'text-white hover:bg-white/15 border border-transparent dark:text-white dark:hover:bg-[#F97316]'
    }`;

    const iconEl = (
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-transparent ${
          isActionDisabled
            ? 'text-white'
            : active
            ? 'text-[#344054] dark:text-white'
            : 'text-white'
        }`}
      >
        <Icon size={20} className="h-5 w-5" aria-hidden="true" />
      </span>
    );
    const labelEl = !collapsed ? <span className="truncate flex-1">{entry.label}</span> : null;

    const dragProps = {
      draggable: true,
      onDragStart: (e) => handleDragStart(e, entry.id),
      onDragOver: (e) => handleDragOver(e, entry.id),
      onDrop: (e) => handleDrop(e, entry.id),
      onDragEnd: handleDragEnd,
      onDragLeave: () => setDragOverId((cur) => (cur === entry.id ? null : cur)),
    };

    const reorderControls = !collapsed ? (
      <span className="hidden group-hover:flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
        <IconGripVertical size={14} className="h-3.5 w-3.5 text-white/75 dark:text-white/70" aria-hidden="true" />
        <span className="hidden lg:flex flex-col -space-y-1">
          <button
            type="button"
            aria-label={`Move ${entry.label} up`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              handleKeyReorder(entry.id, 'up');
            }}
            className="h-3 w-3 flex items-center justify-center text-white/80 hover:text-white dark:text-white/80 dark:hover:text-white"
            tabIndex={0}
          >
            ▲
          </button>
          <button
            type="button"
            aria-label={`Move ${entry.label} down`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              handleKeyReorder(entry.id, 'down');
            }}
            className="h-3 w-3 flex items-center justify-center text-white/80 hover:text-white dark:text-white/80 dark:hover:text-white"
            tabIndex={0}
          >
            ▼
          </button>
        </span>
      </span>
    ) : null;

    if (entry.type === 'link' && entry.href) {
      return (
        <div
          key={entry.id}
          className={`flex items-center gap-2 rounded-xl ${isDragging ? 'opacity-50 ring-2 ring-white' : ''} ${isOver ? 'ring-2 ring-white/50' : ''}`}
          {...dragProps}
          title={collapsed ? entry.label : undefined}
          aria-label={entry.label}
        >
          <Link
            href={entry.href}
            prefetch
            onClick={(e) => {
              if (draggingId) {
                e.preventDefault();
                return;
              }
              setMobileOpen(false);
            }}
            aria-label={entry.label}
            title={collapsed ? entry.label : undefined}
            className={baseCls}
          >
            {iconEl}
            {labelEl}
          </Link>
          {reorderControls}
        </div>
      );
    }

    const actionTooltip = isActionDisabled
      ? 'Export available on Reports pages'
      : collapsed
      ? entry.label
      : undefined;

    return (
      <div
        key={entry.id}
        className={`flex items-center gap-2 rounded-xl ${isDragging ? 'opacity-50 ring-2 ring-white' : ''} ${isOver ? 'ring-2 ring-white/50' : ''}`}
        {...dragProps}
        title={actionTooltip}
        aria-label={entry.label}
      >
        <button
          type="button"
          onClick={() => {
            if (!isActionDisabled) handleAction(entry);
          }}
          disabled={isActionDisabled}
          aria-disabled={isActionDisabled}
          aria-label={entry.label}
          title={actionTooltip}
          className={baseCls}
        >
          {iconEl}
          {labelEl}
        </button>
        {reorderControls}
      </div>
    );
  };

  const sidebarInner = (
    <div
      className={`flex h-full flex-col bg-[#FF5E00] dark:bg-[#FF5E00] border-r border-[#FF5E00] dark:border-[#EA580C] shadow-sm ${
        collapsed ? 'w-[72px] p-2' : 'w-[260px] p-3'
      }`}
    >
      {/* Brand — single line BONO MANAGER with collapse icon on right */}
      <div className={`flex items-center gap-2 px-2 py-3 ${collapsed ? 'justify-center' : 'justify-between'}`}>
        {!collapsed && <p className="text-sm font-black tracking-widest text-white dark:text-white truncate">BONO MANAGER</p>}
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand' : 'Collapse'}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-white hover:bg-white/15 dark:text-white dark:hover:bg-[#F97316] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-current"
        >
          {collapsed ? <IconChevronRight size={16} className="h-4 w-4" /> : <IconChevronLeft size={16} className="h-4 w-4" />}
        </button>
      </div>

      {/* Nav */}
      <nav className="mt-4 flex-1 space-y-1 overflow-y-auto no-scrollbar" aria-label="Manager navigation">
        {entries.map(renderItem)}
      </nav>

      {/* Footer hint */}
      {!collapsed && (
        <p className="mt-3 px-2 text-[10px] font-bold uppercase tracking-widest text-white/80 dark:text-white/80">
          Drag to reorder · Click to open
        </p>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop persistent */}
      <aside className="hidden lg:flex lg:shrink-0 lg:sticky lg:top-0 lg:h-screen lg:overflow-hidden">
        {sidebarInner}
      </aside>
      {/* Mobile top bar + drawer */}
      <div className="flex lg:hidden w-full items-center justify-between gap-2 bg-[#FF5E00] dark:bg-[#FF5E00] border-b border-[#FF5E00] dark:border-[#EA580C] px-3 py-2">
        <button
          type="button"
          onClick={() => setMobileOpen((v) => !v)}
          aria-label={mobileOpen ? 'Close manager menu' : 'Open manager menu'}
          aria-expanded={mobileOpen}
          className="flex h-9 items-center gap-2 rounded-xl bg-white/20 dark:bg-[#F97316] px-3 text-xs font-black uppercase tracking-wide text-white dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-current"
        >
          <IconGripVertical size={16} className="h-4 w-4" />
          Menu
        </button>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? 'Expand' : 'Collapse'}
          className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/20 dark:bg-[#F97316] text-white dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-current"
        >
          {collapsed ? <IconChevronRight size={16} /> : <IconChevronLeft size={16} />}
        </button>
      </div>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden" onClick={() => setMobileOpen(false)}>
          <div className="flex-1 bg-[#17212B]/30 dark:bg-[#12131A]/60 backdrop-blur-sm" />
          <div
            className="h-full w-[280px] max-w-[85vw] shrink-0 overflow-hidden bg-[#FF5E00] dark:bg-[#FF5E00] border-l border-[#FF5E00] dark:border-[#EA580C]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="h-full overflow-y-auto p-3">
              <div className="flex justify-end mb-2">
                <button
                  type="button"
                  onClick={() => setMobileOpen(false)}
                  className="rounded-full bg-[#17212B] text-white dark:bg-[#1C1D24] dark:text-white px-3 py-1 text-xs font-bold focus:outline-none focus-visible:ring-2 focus-visible:ring-current"
                >
                  Close
                </button>
              </div>
              <div className="space-y-1">{entries.map(renderItem)}</div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
