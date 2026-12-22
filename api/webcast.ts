import type { VercelRequest, VercelResponse } from '@vercel/node'
import { webcastFlightTrail, webcastPosition } from './_webcast.js'

/** Ship and booster telemetry pulled from the livestream for the whole flight. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }
  try {
    // ?final=1: the whole recorded flight, for the post-flight page.
    if (req.query?.final) {
      const body = await webcastFlightTrail()
      res.setHeader(
        'Cache-Control',
        body.trail.length ? 'public, max-age=600, s-maxage=1800, stale-while-revalidate=86400' : 'public, max-age=60, s-maxage=60',
      )
      res.status(200).json(body)
      return
    }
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
