'use client';

import StationWorkspaceClient from '@/app/components/StationWorkspaceClient';

// Jebena Buna Station Inventory & Recipe Workspace — guarded by app/jebena/layout.js (HOT_DRINK role).
export default function JebenaWorkspacePage() {
  return <StationWorkspaceClient station="HOT_DRINK" kdsHref="/jebena" />;
}
