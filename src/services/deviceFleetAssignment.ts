import { api } from '../lib/api';

export interface FleetAssignmentResult {
  success: boolean;
  deviceId: string;
  error?: string;
}

// Assigning devices to tenants happens on the server, which also moves them
// into the tenant's Notehub fleet ("Unassigned" without a tenant). A device
// whose Notehub move failed is still assigned; its result says why.
export class DeviceFleetAssignmentService {
  static async assignDevicesToTenant(
    deviceIds: string[],
    tenantId: string
  ): Promise<FleetAssignmentResult[]> {
    const { results } = await api.post<{ results: FleetAssignmentResult[] }>('/devices/assign', {
      device_ids: deviceIds,
      tenant_id: tenantId,
    });
    for (const result of results) {
      if (!result.success) console.warn(`Device ${result.deviceId}: ${result.error}`);
    }
    return results;
  }

  static async unassignDeviceFromTenant(deviceId: string): Promise<void> {
    const { results } = await api.post<{ results: FleetAssignmentResult[] }>('/devices/assign', {
      device_ids: [deviceId],
      tenant_id: null,
    });
    if (!results[0]?.success) throw new Error(results[0]?.error ?? 'Unassigning failed');
  }
}
