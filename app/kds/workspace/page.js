'use client';

import StationWorkspaceClient from '@/app/components/StationWorkspaceClient';

// Kitchen Station Inventory & Recipe Workspace — guarded by app/kds/layout.js (KITCHEN role).
export default function KitchenWorkspacePage() {
  return <StationWorkspaceClient station="KITCHEN" kdsHref="/kds" />;
}
