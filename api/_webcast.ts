import { discoverFlight } from './_flight.js'

/**
 * Speed, altitude and mission clock from SpaceX's live webcast, placed on
 * the planned flight path. Used only while SpaceX's vehicle tracker is empty.
 * The JSON this returns does not name the reader the numbers come from.
 */
const WEBCAST_LIVE = 'https://clouds.stardash.live/webcast/v1/live.json'
const PATH_SITE = 'https://stardash.live'
/** GPS epoch (1980-01-06) as a Unix timestamp. Matches public/js/utils.js. */
const GPS_TO_UNIX_OFFSET = 315964800
/** Drop a sample whose timestamp is further behind than this. */
const FRESH_S = 25
const PATH_TTL_MS = 6 * 3600_000

export type WebcastFix = {
  gps_time: number
  mission_time: number
  latitude: number
  longitude: number
  altitude: number
  speed: number
  estimated: 'webcast'
}

export type WebcastBody = {
  flight: number | null
  at?: number
  met?: number
  fix: WebcastFix | null
  trail?: WebcastFix[]
}

type Row = [number, number, number, number, number]

type Live = {
  flight?: number
  t0?: number
  at?: number
  met?: number
  on?: boolean
  ship?: { spd?: number | null; alt?: number | null }
  tail?: Array<[number, number | null, number | null, unknown, unknown]>
}

let track: { flight: number; rows: Row[]; at: number } | null = null
let trackLoading: Promise<Row[] | null> | null = null
let liveCache: { at: number; body: Live | null } | null = null

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: '*/*' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

function isRow(row: unknown): row is Row {
  return (
    Array.isArray(row) &&
    row.length >= 5 &&
    row.slice(0, 5).every((n) => typeof n === 'number' && Number.isFinite(n))
  )
}

/** The path table is JavaScript, so numbers may be `.5` rather than `0.5`. */
function jsArrayToJson(source: string): string {
  return source.replace(/([\[,])\s*\./g, '$10.').replace(/([\[,])\s*-\./g, '$1-0.')
}

/** Planned path for this flight: one row per second, [met, altitude_m, lat, lon, speed_m/s]. */
async function fetchPath(flight: number): Promise<Row[] | null> {
  const home = await fetchText(`${PATH_SITE}/`)
  const script = home?.match(/\/?assets\/index-[^"'?\s]+\.js/)?.[0]
  if (!script) return null
  const bundleUrl = script.startsWith('/') ? `${PATH_SITE}${script}` : `${PATH_SITE}/${script}`
  const bundle = await fetchText(bundleUrl)
  const file = bundle?.match(new RegExp(`flight${flight}_sim-[A-Za-z0-9_-]+\\.js`))?.[0]
  if (!file) return null
  const sim = await fetchText(`${PATH_SITE}/assets/${file}`)
  if (!sim) return null
  const start = sim.indexOf('[[')
  const end = sim.lastIndexOf(']]')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(jsArrayToJson(sim.slice(start, end + 2)))
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const rows = parsed.filter(isRow)
  if (rows.length < 10) return null
  const near0 = rows.find((r) => r[0] >= 0) ?? rows[0]
  // Columns are [mission time, altitude in metres, latitude, longitude, speed].
  if (Math.abs(near0[2]) > 90 || Math.abs(near0[3]) > 180) return null
  if (near0[1] < 0 || near0[1] > 2_000_000) return null
  return rows
}

async function loadPath(flight: number): Promise<Row[] | null> {
  if (track && track.flight === flight && Date.now() - track.at < PATH_TTL_MS) return track.rows
  if (!trackLoading) {
    trackLoading = fetchPath(flight).finally(() => {
      trackLoading = null
    })
  }
  const rows = await trackLoading
  if (rows && rows.length) {
    track = { flight, rows, at: Date.now() }
    return rows
  }
  return track?.flight === flight ? track.rows : null
}

async function fetchLive(): Promise<Live | null> {
  if (liveCache && Date.now() - liveCache.at < 1000) return liveCache.body
  const text = await fetchText(WEBCAST_LIVE)
  let body: Live | null = null
  if (text) {
    try {
      body = JSON.parse(text) as Live
    } catch {
      body = null
    }
  }
  liveCache = { at: Date.now(), body }
  return body
}

function latestShip(live: Live): { spd: number; alt: number } | null {
  const spd = live.ship?.spd
  const alt = live.ship?.alt
  if (typeof spd === 'number' && typeof alt === 'number' && Number.isFinite(spd) && Number.isFinite(alt)) {
    return { spd, alt }
  }
  const tail = live.tail ?? []
  for (let i = tail.length - 1; i >= 0; i--) {
    const row = tail[i]
    const s = row?.[1]
    const a = row?.[2]
    if (typeof s === 'number' && typeof a === 'number' && Number.isFinite(s) && Number.isFinite(a)) {
      return { spd: s, alt: a }
    }
  }
  return null
}

/** Webcast altitude is kilometres; a reading already in metres is left alone. */
function altitudeMeters(alt: number, fallback: number): number {
  if (!Number.isFinite(alt)) return fallback
  return alt < 2000 ? alt * 1000 : alt
}

/** Webcast speed is km/h once it is past a low-atmosphere reading. */
function speedMps(spd: number, fallback: number): number {
  if (!Number.isFinite(spd)) return fallback
  return spd > 12_000 ? spd / 3.6 : spd
}

function lerpLon(a: number, b: number, f: number): number {
  let d = b - a
  if (d > 180) d -= 360
  if (d < -180) d += 360
  return ((((a + d * f + 180) % 360) + 360) % 360) - 180
}

function placeAt(rows: Row[], met: number): { lat: number; lon: number; alt: number; spd: number } {
  const first = rows[0]
  const last = rows[rows.length - 1]
  if (met <= first[0]) return { lat: first[2], lon: first[3], alt: first[1], spd: first[4] }
  if (met >= last[0]) return { lat: last[2], lon: last[3], alt: last[1], spd: last[4] }
  let lo = 0
  let hi = rows.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (rows[mid][0] <= met) lo = mid
    else hi = mid
  }
  const a = rows[lo]
  const b = rows[hi]
  const f = (met - a[0]) / (b[0] - a[0] || 1)
  return {
    lat: a[2] + (b[2] - a[2]) * f,
    lon: lerpLon(a[3], b[3], f),
    alt: a[1] + (b[1] - a[1]) * f,
    spd: a[4] + (b[4] - a[4]) * f,
  }
}

function trailStep(met: number): number {
  if (met < 30 * 60) return 10
  if (met < 3 * 3600) return 60
  return 180
}

function trailUntil(rows: Row[], met: number, t0: number): WebcastFix[] {
  const step = trailStep(met)
  const out: WebcastFix[] = []
  const start = Math.max(0, rows[0][0])
  for (let t = start; t < met; t += step) {
    out.push(fixAt(rows, t, t0, null))
  }
  out.push(fixAt(rows, met, t0, null))
  return out
}

function fixAt(
  rows: Row[],
  met: number,
  t0: number,
  live: { spd: number; alt: number } | null,
): WebcastFix {
  const place = placeAt(rows, met)
  return {
    gps_time: t0 + met - GPS_TO_UNIX_OFFSET,
    mission_time: met,
    latitude: place.lat,
    longitude: place.lon,
    altitude: live ? altitudeMeters(live.alt, place.alt) : place.alt,
    speed: live ? speedMps(live.spd, place.spd) : place.spd,
    estimated: 'webcast',
  }
}

/** Current webcast fix, or `{ fix: null }` when the webcast is not live. */
export async function webcastPosition(): Promise<WebcastBody> {
  const info = await discoverFlight()
  const flight = info?.flight ?? null
  if (flight == null) return { flight: null, fix: null }
  const live = await fetchLive()
  if (!live || live.on !== true || live.flight !== flight) return { flight, fix: null }
  const at = Number(live.at)
  const met = Number(live.met)
  const age = Date.now() / 1000 - at
  if (!Number.isFinite(at) || !Number.isFinite(met) || age > FRESH_S || age < -60) {
    return { flight, fix: null }
  }
  const ship = latestShip(live)
  if (!ship) return { flight, fix: null }
  const rows = await loadPath(flight)
  if (!rows?.length) return { flight, fix: null }
  const t0 = Number.isFinite(Number(live.t0)) ? Number(live.t0) : at - met
  const trail = trailUntil(rows, met, t0)
  const fix = fixAt(rows, met, t0, ship)
  trail[trail.length - 1] = fix
  return { flight, at, met, fix, trail }
}
