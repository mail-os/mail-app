import { Database } from 'bun:sqlite'
import { hostedOrigin } from '../Provisioning/address'

export function recordGuideOpen(request: Request): Response {
  const path = process.env.MAIL_PRODUCT_METRICS_DB
  const origin = hostedOrigin(process.env.MAIL_PRODUCT_METRICS_ORIGIN ?? '')
  const headers = { 'Cache-Control': 'no-store' }
  if (!path || !origin)
    return new Response(null, { status: 204, headers })
  if (request.headers.get('Origin') !== origin)
    return new Response(null, { status: 403, headers })
  if (request.headers.get('Sec-GPC') === '1' || request.headers.get('DNT') === '1')
    return new Response(null, { status: 204, headers })

  try {
    using db = new Database(path, { create: true, strict: true })
    db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS guide_daily_opens (
        day TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
    `)
    db.run(`
      INSERT INTO guide_daily_opens VALUES (date('now'), 1)
      ON CONFLICT(day) DO UPDATE SET count = count + 1
    `)
  }
  catch {
    return new Response(null, { status: 503, headers })
  }
  return new Response(null, { status: 204, headers })
}
