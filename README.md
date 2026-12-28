# SonoMicro - Water Flow Monitoring Platform

A comprehensive IoT water management platform built with React, TypeScript, PostgreSQL and a Node API. Monitor water usage, manage device fleets, and track analytics across multiple tenants.

## Features

### Admin Dashboard
- **Tenant Management**: Create, edit, and manage customer accounts
- **Device Overview**: Monitor all IoT devices across the platform
- **System Analytics**: View platform-wide metrics and performance data
- **Settings**: Configure system-wide preferences and policies

### Tenant Dashboard
- **Water Usage Monitoring**: Track consumption patterns and trends
- **Fleet Management**: Manage IoT devices with real-time status updates
- **Alert System**: Receive notifications for device issues and anomalies
- **Settings**: Configure account preferences and notifications

### Device Features
- **Real-time Monitoring**: Live flow rate and battery level tracking
- **GPS Location**: Device positioning with Google Maps integration
- **Firmware Management**: Remote firmware updates and version tracking
- **Alert Thresholds**: Configurable alerts for leaks, low battery, and offline devices

## Technology Stack

- **Frontend**: React 18, TypeScript, Tailwind CSS
- **Backend**: self-hosted PostgreSQL + Node (Hono) API, see [server/README.md](server/README.md);
  it replaced Supabase (`supabase/` is kept for reference and the data import)
- **IoT Integration**: Notehub.io for device connectivity
- **Charts**: Recharts for data visualization
- **Icons**: Lucide React
- **Build Tool**: Vite

## Getting Started

### Prerequisites

- Node.js 22 and npm
- Docker (for a local database)
- (Optional) Notehub.io credentials, for device commands and fleet sync

### Installation

```bash
npm install
```

The frontend has no keys or settings: it calls the API at `/api` on its own
address. Start the API and a local database as described in
[server/README.md](server/README.md), then:

```bash
npm run dev                                             # forwards /api to http://localhost:3000
API_TARGET=https://<server-domain> npm run dev          # or to the server's (live) data
```

## Database Setup

PostgreSQL with these main tables: `admins`, `tenants`, `devices`,
`device_data` (readings), `device_env_data`, `device_quality_data`, `alerts`,
`fleet_groups` and `leak_detection_settings`. Logins are in `auth.users`.
Schema changes are files in `server/db/migrations/`.

### Initial Setup

1. Create the first admin on the server: `create-admin` (see deploy/README.md)
2. Use the admin dashboard to create tenant accounts
3. Assign devices to tenants

## Deployment

Frontend, API, database and Caddy (HTTPS) run with Docker Compose on a Linode
server: see [deploy/README.md](deploy/README.md). The old Netlify site stays
only as a redirect for the address in the meters' NFC tags.

## IoT Device Integration

The platform supports integration with Notehub.io for real-time device connectivity:

1. Configure the Notehub project and token in the server's `deploy/.env`
2. Route Notehub events to `https://<domain>/api/webhooks/notehub`
3. Devices send sensor data via Notecard cellular/WiFi modules

### Supported Data Types

- Flow rate (L/min)
- Total volume (L)
- Battery level (%)
- Temperature (°C)
- Pressure (bar)
- GPS coordinates

## API Documentation

The API's endpoints are listed in [deploy/README.md](deploy/README.md#api-endpoints).

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Support

For support and questions:

- Create an issue in this repository
- Contact: support@sonomicro.com

## Acknowledgments

- IoT connectivity powered by [Blues Wireless Notehub](https://notehub.io)
- UI components styled with [Tailwind CSS](https://tailwindcss.com)