import type { VercelRequest, VercelResponse } from '@vercel/node'
import { webcastPosition } from './_webcast.js'

/** Speed, altitude and mission clock from the live webcast, on the planned path. */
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
