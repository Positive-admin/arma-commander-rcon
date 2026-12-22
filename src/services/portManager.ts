// ============================================================================
// SERVER UPNP & PORT FORWARDING CLIENT PROXY (services/portManager.ts)
// Direct Client <-> Server architecture:
//   - Port forwarding (UPnP / NAT-PMP) is executed strictly on the Server side.
//   - Clients query Server UPnP status via GET /api/server/upnp/status.
// ============================================================================

import { buildClientServerApiUrl, getActiveAdminAuthHeaders } from './clientServerConfig.ts';
import type { ServerUpnpStatus } from '../types/arma.ts';

export type { ServerUpnpStatus };

export interface NatMappingResult {
  mapped: boolean;
  protocol: 'UPnP' | 'NAT-PMP' | 'NONE' | string;
  internalPort: number;
  externalPort: number;
  externalIp?: string;
  gateway?: string;
  error?: string;
}

export async function fetchServerUpnpStatus(timeoutMs = 5000): Promise<ServerUpnpStatus | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(buildClientServerApiUrl('/api/server/upnp/status'), {
      method: 'GET',
      headers: { Accept: 'application/json', ...getActiveAdminAuthHeaders() },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.upnp || null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
