import { api } from '../lib/api';

// Daily usage rows from the API (admins only); the totals are added up here.

export interface DeviceDataUsage {
  device_id: string;
  bytes_received: number;
  event_count: number;
  period_start: string;
  period_end: string;
  created_at: string;
}

export interface WebhookUsage {
  webhook_name: string;
  invocation_count: number;
  bytes_processed: number;
  period_start: string;
  period_end: string;
}

export interface ProxyUsage {
  proxy_name: string;
  request_count: number;
  bytes_sent: number;
  bytes_received: number;
  period_start: string;
  period_end: string;
}

export interface DataUsageSummary {
  total_device_bytes: number;
  total_webhook_bytes: number;
  total_proxy_bytes: number;
  device_count: number;
  period_start: string;
  period_end: string;
}

export interface DeviceUsageStats {
  device_id: string;
  device_name?: string;
  total_bytes: number;
  total_events: number;
  last_activity: string;
}

export const getDeviceDataUsage = async (
  startDate: Date,
  endDate: Date,
  deviceId?: string
): Promise<DeviceDataUsage[]> => {
  return api.get<DeviceDataUsage[]>('/usage/devices', {
    from: startDate.toISOString(),
    to: endDate.toISOString(),
    device_id: deviceId,
  });
};

export const getWebhookUsage = async (
  startDate: Date,
  endDate: Date
): Promise<WebhookUsage[]> => {
  return api.get<WebhookUsage[]>('/usage/webhooks', { from: startDate.toISOString(), to: endDate.toISOString() });
};

export const getProxyUsage = async (
  startDate: Date,
  endDate: Date
): Promise<ProxyUsage[]> => {
  return api.get<ProxyUsage[]>('/usage/proxy', { from: startDate.toISOString(), to: endDate.toISOString() });
};

export const getTotalDataUsage = async (
  startDate: Date,
  endDate: Date
): Promise<{ totalBytes: number; totalEvents: number }> => {
  const deviceUsage = await getDeviceDataUsage(startDate, endDate);

  const totalBytes = deviceUsage.reduce(
    (sum, usage) => sum + Number(usage.bytes_received),
    0
  );
  const totalEvents = deviceUsage.reduce(
    (sum, usage) => sum + usage.event_count,
    0
  );

  return { totalBytes, totalEvents };
};

export const getDeviceUsageStats = async (
  startDate: Date,
  endDate: Date
): Promise<DeviceUsageStats[]> => {
  try {
    const deviceUsage = await getDeviceDataUsage(startDate, endDate);

    const statsMap = new Map<string, DeviceUsageStats>();

    (deviceUsage || []).forEach(usage => {
      const existing = statsMap.get(usage.device_id);
      if (existing) {
        existing.total_bytes += Number(usage.bytes_received);
        existing.total_events += usage.event_count;
        if (usage.created_at > existing.last_activity) {
          existing.last_activity = usage.created_at;
        }
      } else {
        statsMap.set(usage.device_id, {
          device_id: usage.device_id,
          device_name: usage.device_id,
          total_bytes: Number(usage.bytes_received),
          total_events: usage.event_count,
          last_activity: usage.created_at
        });
      }
    });

    return Array.from(statsMap.values());
  } catch (error) {
    console.error('Error fetching device usage stats:', error);
    return [];
  }
};

export const getDataUsageTrends = async (days: number = 30) => {
  const endDate = new Date();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);

  const [deviceUsage, webhookUsage, proxyUsage] = await Promise.all([
    getDeviceDataUsage(startDate, endDate),
    getWebhookUsage(startDate, endDate),
    getProxyUsage(startDate, endDate)
  ]);

  const dailyMap = new Map<string, {
    date: string;
    deviceBytes: number;
    webhookBytes: number;
    proxyBytes: number;
    totalBytes: number;
  }>();

  deviceUsage.forEach(usage => {
    const date = new Date(usage.period_start).toISOString().split('T')[0];
    const existing = dailyMap.get(date) || {
      date,
      deviceBytes: 0,
      webhookBytes: 0,
      proxyBytes: 0,
      totalBytes: 0
    };
    existing.deviceBytes += Number(usage.bytes_received);
    existing.totalBytes += Number(usage.bytes_received);
    dailyMap.set(date, existing);
  });

  webhookUsage.forEach(usage => {
    const date = new Date(usage.period_start).toISOString().split('T')[0];
    const existing = dailyMap.get(date) || {
      date,
      deviceBytes: 0,
      webhookBytes: 0,
      proxyBytes: 0,
      totalBytes: 0
    };
    existing.webhookBytes += Number(usage.bytes_processed);
    existing.totalBytes += Number(usage.bytes_processed);
    dailyMap.set(date, existing);
  });

  proxyUsage.forEach(usage => {
    const date = new Date(usage.period_start).toISOString().split('T')[0];
    const existing = dailyMap.get(date) || {
      date,
      deviceBytes: 0,
      webhookBytes: 0,
      proxyBytes: 0,
      totalBytes: 0
    };
    const proxyTotal = Number(usage.bytes_sent) + Number(usage.bytes_received);
    existing.proxyBytes += proxyTotal;
    existing.totalBytes += proxyTotal;
    dailyMap.set(date, existing);
  });

  return Array.from(dailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date)
  );
};

export const formatBytes = (bytes: number): string => {
  if (bytes === 0) return '0 Bytes';

  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
};
