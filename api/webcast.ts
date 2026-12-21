import type { VercelRequest, VercelResponse } from '@vercel/node'
import { webcastPosition } from './_webcast.js'

/** Ship and booster telemetry pulled from the livestream for the whole flight. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }
  try {
    const body = await webcastPosition()
    res.setHeader(
      'Cache-Control',
      body.fix ? 'public, max-age=1, s-maxage=1' : 'public, max-age=5, s-maxage=5',
    )
    res.status(200).json(body)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upstream fetch failed'
    res.status(502).json({ error: message })
  }
}
