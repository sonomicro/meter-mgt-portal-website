import { api, ApiError } from '../lib/api';
import type { Database } from '../lib/dbTypes';

// Data access through the portal's API (server/). The server decides what
// each user may see and change: tenants only ever get their own data, so
// nothing here needs to filter for access.

type Tables = Database['public']['Tables'];
type Tenant = Tables['tenants']['Row'];
type Device = Tables['devices']['Row'];
type Alert = Tables['alerts']['Row'];
type FleetGroup = Tables['fleet_groups']['Row'];

/** A tenant as the API returns it, with its statistics. */
interface ApiTenant extends Tenant {
  devices_count: number;
  total_usage: number;
  active_alerts: number;
  logo_url: string | null;
  primary_color: string | null;
}

/** A response may carry a warning, e.g. when Notehub could not be updated. */
function logWarning<T>(result: T & { warning?: string }): T {
  if (result.warning) console.warn(result.warning);
  return result;
}

// Tenant Management Service
export class TenantService {
  // All tenants with their statistics (admin), or the tenant itself.
  static async getAllTenants() {
    const tenants = await api.get<ApiTenant[]>('/tenants');
    return tenants.map((tenant) => ({
      ...tenant,
      devicesCount: tenant.devices_count,
      totalUsage: tenant.total_usage,
      dataUsage: 0, // Placeholder - would need to be calculated from actual usage data
      monthlyDataUsage: 0, // Placeholder - would need to be calculated from actual usage data
      createdAt: tenant.created_at,
      lastLogin: tenant.last_login,
    }));
  }

  static async getTenant(id: string): Promise<ApiTenant | null> {
    try {
      return await api.get<ApiTenant>(`/tenants/${id}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Creates the tenant, its login (email + password) and its Notehub fleet. */
  static async createTenant(tenant: {
    name: string;
    email: string;
    company: string;
    password: string;
    phone?: string | null;
    address?: string | null;
    plan?: string;
  }): Promise<ApiTenant> {
    return logWarning(await api.post<ApiTenant & { warning?: string }>('/tenants', tenant));
  }

  /** Admins may also send status, plan, email and password; tenants only their contact details. */
  static async updateTenant(id: string, updates: Record<string, unknown>): Promise<ApiTenant> {
    return logWarning(await api.patch<ApiTenant & { warning?: string }>(`/tenants/${id}`, updates));
  }

  static async deleteTenant(id: string): Promise<void> {
    await api.delete(`/tenants/${id}`);
  }

  static async getTenantStats(tenantId: string) {
    const tenant = await api.get<ApiTenant>(`/tenants/${tenantId}`);
    return {
      deviceCount: tenant.devices_count,
      totalUsage: tenant.total_usage,
      activeAlerts: tenant.active_alerts,
    };
  }

  /** Sets a tenant's password (admin). */
  static async resetPassword(tenantId: string, newPassword: string): Promise<void> {
    await api.post(`/admin/tenants/${tenantId}/password`, { newPassword });
  }

  /** Uploads a PNG, JPEG, WebP or GIF logo (max 2 MB); returns its URL. */
  static async uploadLogo(tenantId: string, file: File): Promise<string> {
    const form = new FormData();
    form.append('file', file);
    const result = await api.put<{ logo_url: string }>(`/tenants/${tenantId}/logo`, form);
    return result.logo_url;
  }

  static async removeLogo(tenantId: string): Promise<void> {
    await api.delete(`/tenants/${tenantId}/logo`);
  }
}

/** A device as the API returns it: the row, its computed status and deletion mark. */
export type ApiDevice = Device & { deleted_at?: string | null; deleted_by?: string | null };

/**
 * What /api/notehub/fleet-sync reports: 'status' lists the differences,
 * 'sync' counts them and how many devices it updated.
 */
export interface FleetSyncResult {
  success: boolean;
  action: 'status' | 'sync';
  totalDevices?: number;
  syncedDevices?: number;
  orphanedDevices?: Array<{ id: string; name: string; notehub_device_uid: string | null }>;
  unregisteredDevices?: Array<{ uid: string; serial_number: string; last_activity: string }>;
  lastSync?: string;
  updated?: number;
  total?: number;
  orphaned?: number;
  unregistered?: number;
}

// Device Management Service
export class DeviceService {
  /**
   * The devices the user may see, with computed online status. Admins may
   * filter by tenant, and include devices tenants have deleted.
   */
  static async getDevices(tenantId?: string, options: { deleted?: 'only' | 'include' } = {}): Promise<ApiDevice[]> {
    return api.get<ApiDevice[]>('/devices', { tenant_id: tenantId, deleted: options.deleted });
  }

  static async getDevice(id: string): Promise<ApiDevice | null> {
    try {
      return await api.get<ApiDevice>(`/devices/${id}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  // The server adds it to Notehub when it has a Notehub UID and a tenant.
  static async createDevice(device: Tables['devices']['Insert'] | Record<string, unknown>): Promise<ApiDevice> {
    return logWarning(await api.post<ApiDevice & { warning?: string }>('/devices', device));
  }

  static async updateDevice(id: string, updates: Tables['devices']['Update'] | Record<string, unknown>): Promise<ApiDevice> {
    return api.patch<ApiDevice>(`/devices/${id}`, updates);
  }

  /**
   * Marks the device deleted: it disappears for its tenant, but stays in
   * Notehub and keeps its history, so an admin can restore it.
   */
  static async deleteDevice(id: string): Promise<void> {
    await api.delete(`/devices/${id}`);
  }

  /** Admin: removes the device, its history and its Notehub device for good. */
  static async deleteDevicePermanently(id: string): Promise<void> {
    logWarning(await api.delete<{ warning?: string }>(`/devices/${id}`, { permanent: true }));
  }

  /** Admin: brings back a device a tenant deleted. */
  static async restoreDevice(id: string): Promise<ApiDevice> {
    return api.post<ApiDevice>(`/devices/${id}/restore`);
  }

  // The server records the command, sends it to Notehub and marks the device
  // "<version> (updating...)" until it reports the new version.
  static async updateDeviceFirmware(deviceId: string, firmwareVersion: string): Promise<void> {
    await api.post(`/notehub/devices/${deviceId}/commands`, {
      command_type: 'firmware_update',
      payload: { firmware_version: firmwareVersion },
    });
  }

  static async updateMultipleDevicesFirmware(deviceIds: string[], firmwareVersion: string): Promise<void> {
    await Promise.all(deviceIds.map((id) => this.updateDeviceFirmware(id, firmwareVersion)));
  }

  static async updateDeviceEnvironmentVariables(deviceId: string, variables: Record<string, string>): Promise<void> {
    await api.post(`/notehub/devices/${deviceId}/commands`, {
      command_type: 'env_variable',
      payload: { variables },
    });
  }

  /** Admin: compares the portal's devices with Notehub's ('status'), or also copies Notehub's latest values ('sync'). */
  static async fleetSync(action: 'status' | 'sync') {
    return api.post<FleetSyncResult>('/notehub/fleet-sync', undefined, { action });
  }
}

/** One flow reading (data.qo note), as /api/readings returns it. */
export type Reading = Pick<Tables['device_data']['Row'],
  'device_id' | 'timestamp' | 'flow_rate' | 'total_volume' | 'period_s' | 'battery_level'>;

// Readings: flow, ambient environment and measurement quality
export class ReadingService {
  /** Flow readings in a period: one device, or all of a tenant's (tenants: always their own). */
  static async getReadings(params: { from: Date; to?: Date; deviceId?: string; tenantId?: string }) {
    return api.get<Reading[]>('/readings', {
      from: params.from.toISOString(),
      to: params.to?.toISOString(),
      device_id: params.deviceId,
      tenant_id: params.tenantId,
    });
  }

  static async getEnvironment(deviceId: string, from: Date, to?: Date) {
    return api.get<unknown[]>(`/devices/${deviceId}/env`, { from: from.toISOString(), to: to?.toISOString() });
  }

  static async getQuality(deviceId: string, from: Date, to?: Date) {
    return api.get<unknown[]>(`/devices/${deviceId}/quality`, { from: from.toISOString(), to: to?.toISOString() });
  }
}

// Alert Management Service
export class AlertService {
  // Alerts with their device ({ id, device_id, name, tenant_id }), newest first.
  static async getAlerts(tenantId?: string): Promise<Alert[]> {
    return api.get<Alert[]>('/alerts', { tenant_id: tenantId });
  }

  static async resolveAlert(alertId: string): Promise<Alert> {
    return api.post<Alert>(`/alerts/${alertId}/resolve`);
  }

  static async deleteAlert(alertId: string): Promise<void> {
    await api.delete(`/alerts/${alertId}`);
  }
}

// Fleet Group Service
export class FleetGroupService {
  static async getFleetGroups(tenantId?: string): Promise<FleetGroup[]> {
    return api.get<FleetGroup[]>('/fleet-groups', { tenant_id: tenantId });
  }

  // Tenants always create groups for themselves; admins give tenant_id.
  static async createFleetGroup(group: Tables['fleet_groups']['Insert']): Promise<FleetGroup> {
    return api.post<FleetGroup>('/fleet-groups', group);
  }

  static async updateFleetGroup(id: string, updates: Tables['fleet_groups']['Update']): Promise<FleetGroup> {
    return api.patch<FleetGroup>(`/fleet-groups/${id}`, updates);
  }

  static async deleteFleetGroup(id: string): Promise<void> {
    await api.delete(`/fleet-groups/${id}`);
  }
}

export interface LeakDetectionSetting {
  id: string;
  tenant_id: string;
  device_id: string | null;
  enabled: boolean;
  flow_duration_threshold: number;
  min_flow_rate_threshold: number;
  no_flow_enabled: boolean;
  no_flow_duration_threshold: number;
  max_flow_rate_threshold: number;
  created_at: string;
  updated_at: string;
}

// Leak detection: a tenant's defaults (device_id null) and per-device overrides
export class LeakSettingsService {
  static async getSettings(params: { tenantId?: string; deviceId?: string }): Promise<LeakDetectionSetting[]> {
    return api.get<LeakDetectionSetting[]>('/leak-settings', { tenant_id: params.tenantId, device_id: params.deviceId });
  }

  /**
   * Creates or updates the row for the device (null: the tenant's defaults).
   * A new device row starts from the tenant's defaults. Admins give tenantId
   * for the defaults; tenants always save their own.
   */
  static async saveSettings(
    deviceId: string | null,
    fields: Partial<Omit<LeakDetectionSetting, 'id' | 'tenant_id' | 'device_id' | 'created_at' | 'updated_at'>>,
    tenantId?: string,
  ): Promise<LeakDetectionSetting> {
    return api.put<LeakDetectionSetting>('/leak-settings', { ...fields, device_id: deviceId, tenant_id: tenantId });
  }
}
