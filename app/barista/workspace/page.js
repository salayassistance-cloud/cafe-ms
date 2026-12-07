'use client';

import StationWorkspaceClient from '@/app/components/StationWorkspaceClient';

// Barista Station Inventory & Recipe Workspace — guarded by app/barista/layout.js (BARISTA role).
export default function BaristaWorkspacePage() {
  return <StationWorkspaceClient station="BARISTA" kdsHref="/barista" />;
}
