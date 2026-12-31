// Copies tenant logos from Supabase Storage (public URLs in tenants.logo_url)
// into UPLOAD_DIR and points logo_url at the copy. Run after importing the
// database, and again at cutover; logos already copied are skipped.
//
//   docker compose run --rm api node dist/cli/import-logos.js
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { sql } from '../db.js';

const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const dir = join(config.uploadDir, 'tenant-logos');
await mkdir(dir, { recursive: true });

const tenants = await sql`
  select id, company, logo_url from tenants
  where logo_url is not null and logo_url not like '/uploads/%'`;
let copied = 0;
for (const tenant of tenants) {
  try {
    const response = await fetch(tenant.logo_url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim();
    const extension = TYPES[type];
    if (!extension) throw new Error(`unsupported type "${type}" (SVG and others are not served)`);
    const name = `${tenant.id}-${randomBytes(6).toString('hex')}.${extension}`;
    await writeFile(join(dir, name), Buffer.from(await response.arrayBuffer()));
    await sql`update tenants set logo_url = ${`/uploads/tenant-logos/${name}`} where id = ${tenant.id}`;
    copied++;
    console.log(`copied: ${tenant.company}`);
  } catch (error) {
    console.error(`skipped: ${tenant.company} (${tenant.logo_url}): ${error instanceof Error ? error.message : error}`);
  }
}
console.log(`${copied} of ${tenants.length} logo(s) copied`);
await sql.end();
