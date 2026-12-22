import { discoverFlight } from './_flight.js'

/**
 * Ship and booster telemetry from SpaceX's livestream, for the whole flight.
 * Latitude and longitude use the live map's ground track, on that map's
 * clock. The JSON this returns does not name the reader.
 */
const WEBCAST_LIVE = 'https://clouds.stardash.live/webcast/v1/live.json'
const WEBCAST_HISTORY = 'https://clouds.stardash.live/webcast/v1/history.json'
const PATH_SITE = 'https://stardash.live'
/** GPS epoch (1980-01-06) as a Unix timestamp. Matches public/js/utils.js. */
const GPS_TO_UNIX_OFFSET = 315964800
/** Drop a sample whose timestamp is further behind than this. */
const FRESH_S = 25
const PATH_TTL_MS = 6 * 3600_000
/**
 * The live map draws the ship 12 seconds behind wall time, snapped onto a
 * 2-second grid through ascent and entry and a 30-second grid on orbit.
 * The grid starts at 9.5 seconds. The first 58 coast steps are still on
 * the fast grid; the next 2,634 are on the slow one.
 */
const MARKER_LAG_S = 12
const GRID_ORIGIN_S = 9.5
const ASCENT_STEP_S = 2
const COAST_STEP_S = 30
const COAST_FAST_STEPS = 58
const COAST_SLOW_STEPS = 2634
const COAST_INDEX = (COAST_STEP_S / ASCENT_STEP_S) * COAST_FAST_STEPS
const REENTRY_INDEX = COAST_INDEX + COAST_SLOW_STEPS - COAST_FAST_STEPS

export type WebcastFix = {
  gps_time: number
  mission_time: number
  latitude: number
  longitude: number
  altitude: number
  speed: number
  estimated: 'webcast'
  /** Booster speed in m/s, while the livestream is showing it. */
  booster_speed?: number
  /** Booster altitude in metres, while the livestream is showing it. */
  booster_altitude?: number
  /** Engines lit on the livestream, e.g. "Ship 6/6". */
  engines?: string
}

export type WebcastBody = {
  flight: number | null
  at?: number
  met?: number
  fix: WebcastFix | null
  trail?: WebcastFix[]
}

type Row = [number, number, number, number, number]

type Sample = {
  met: number
  shipSpd: number | null
  shipAlt: number | null
  booSpd: number | null
  booAlt: number | null
}

type Eng = {
  to?: number
  b?: Array<[number, string]>
  s?: Array<[number, string]>
}

type Live = {
  flight?: number
  t0?: number
  at?: number
  met?: number
  on?: boolean
  ship?: { spd?: number | null; alt?: number | null }
  boo?: { spd?: number | null; alt?: number | null }
  tail?: unknown[]
  eng?: Eng
}

type History = {
  flight?: number
  t0?: number
  at?: number
  rows?: unknown[]
  eng?: Eng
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

let historyCache: { at: number; body: History | null } | null = null

async function fetchJson<T>(url: string): Promise<T | null> {
  const text = await fetchText(url)
  if (!text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function fetchLive(): Promise<Live | null> {
  if (liveCache && Date.now() - liveCache.at < 1000) return liveCache.body
  const body = await fetchJson<Live>(WEBCAST_LIVE)
  if (body) liveCache = { at: Date.now(), body }
  else if (liveCache && Date.now() - liveCache.at < FRESH_S * 1000) return liveCache.body
  return body
}

async function fetchHistory(): Promise<History | null> {
  if (historyCache && Date.now() - historyCache.at < 5000) return historyCache.body
  const body = await fetchJson<History>(WEBCAST_HISTORY)
  // A missed read must not wipe the flight so far. The trail would collapse
  // to the last few seconds until the next one succeeded.
  if (body?.rows?.length) historyCache = { at: Date.now(), body }
  else if (historyCache?.body) return historyCache.body
  return body
}

function kmh(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 32_000 ? value : null
}

function km(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 400 ? value : null
}

function parseSample(row: unknown): Sample | null {
  if (!Array.isArray(row)) return null
  const met = row[0]
  if (typeof met !== 'number' || !Number.isFinite(met) || met < -60 || met > 200_000) return null
  const sample: Sample = {
    met,
    shipSpd: kmh(row[1]),
    shipAlt: km(row[2]),
    booSpd: kmh(row[3]),
    booAlt: km(row[4]),
  }
  if (sample.shipSpd == null && sample.shipAlt == null && sample.booSpd == null && sample.booAlt == null) {
    return null
  }
  return sample
}

/** History for the whole flight, with the live tail laid over the last seconds. */
function mergeSamples(history: History | null, live: Live | null): Sample[] {
  const rows = [...(history?.rows ?? []), ...(live?.tail ?? [])]
    .map(parseSample)
    .filter((row): row is Sample => row != null)
  if (live && Number.isFinite(Number(live.met))) {
    const met = Number(live.met)
    const tip: Sample = {
      met,
      shipSpd: kmh(live.ship?.spd),
      shipAlt: km(live.ship?.alt),
      booSpd: kmh(live.boo?.spd),
      booAlt: km(live.boo?.alt),
    }
    if (tip.shipSpd != null || tip.shipAlt != null || tip.booSpd != null || tip.booAlt != null) rows.push(tip)
  }
  rows.sort((a, b) => a.met - b.met)
  const out: Sample[] = []
  for (const row of rows) {
    const prev = out[out.length - 1]
    if (prev && row.met - prev.met < 0.05) {
      out[out.length - 1] = {
        met: row.met,
        shipSpd: row.shipSpd ?? prev.shipSpd,
        shipAlt: row.shipAlt ?? prev.shipAlt,
        booSpd: row.booSpd ?? prev.booSpd,
        booAlt: row.booAlt ?? prev.booAlt,
      }
      continue
    }
    out.push(row)
  }
  return out
}

/** Mission time of the map marker for a query already in seconds after liftoff. */
function snappedMet(query: number): number {
  const early = Math.floor((query - GRID_ORIGIN_S) / ASCENT_STEP_S)
  let index = early
  if (early > COAST_INDEX) {
    const late =
      REENTRY_INDEX +
      Math.floor((query - GRID_ORIGIN_S - COAST_STEP_S * COAST_SLOW_STEPS) / ASCENT_STEP_S)
    index =
      late > REENTRY_INDEX
        ? late
        : COAST_INDEX + Math.floor((query - GRID_ORIGIN_S) / COAST_STEP_S) - COAST_FAST_STEPS
  }
  if (index <= COAST_INDEX) return GRID_ORIGIN_S + ASCENT_STEP_S * index
  if (index <= REENTRY_INDEX) {
    return GRID_ORIGIN_S + COAST_STEP_S * (COAST_FAST_STEPS + index - COAST_INDEX)
  }
  return GRID_ORIGIN_S + COAST_STEP_S * COAST_SLOW_STEPS + ASCENT_STEP_S * (index - REENTRY_INDEX)
}

/**
 * Where the ship is drawn. While the overlay is keeping up, that is the
 * wall clock minus the map lag. Once the overlay falls behind, it is the
 * last overlay reading instead.
 */
function markerMet(wallUnix: number, t0: number, overlayMet: number): number {
  const wallMet = wallUnix - t0
  const caughtUp = overlayMet - 0.5 + MARKER_LAG_S
  const query = caughtUp < wallMet ? overlayMet - 0.5 : wallMet - MARKER_LAG_S
  return snappedMet(query)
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

function upperBound(samples: Sample[], met: number): number {
  let lo = 0
  let hi = samples.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (samples[mid].met > met) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** How long a blank on the overlay can last before the reading is gone. */
function gapLimit(met: number): number {
  return met > 1200 && met < 79_000 ? 25 : 3.5
}

function sampleAt(samples: Sample[], met: number, col: keyof Omit<Sample, 'met'>): number | null {
  if (!samples.length) return null
  const limit = gapLimit(met)
  let after = upperBound(samples, met)
  let before = after - 1
  while (before >= 0 && samples[before][col] == null && met - samples[before].met <= limit) before--
  if (before < 0 || samples[before][col] == null || met - samples[before].met > limit) return null
  const left = samples[before][col] as number
  if (met - samples[before].met < 1e-6) return left
  while (after < samples.length && samples[after][col] == null && samples[after].met - met <= limit) after++
  if (after >= samples.length || samples[after][col] == null || samples[after].met - samples[before].met > limit) {
    return null
  }
  const right = samples[after][col] as number
  const span = samples[after].met - samples[before].met
  return left + ((right - left) * (met - samples[before].met)) / span
}

/**
 * Altitude in metres. Below 100 km the livestream number is used directly.
 * Above that, the flight-path altitude is shifted by how far the livestream
 * has been running from it, and that shift fades after the overlay drops
 * the number.
 */
function altitudeMeters(samples: Sample[], met: number, pathAltAt: (met: number) => number): number {
  const webcastKm = sampleAt(samples, met, 'shipAlt')
  const pathAlt = pathAltAt(met)
  if (webcastKm != null && webcastKm < 99.95) return webcastKm * 1000
  let alt = pathAlt
  const bias: number[] = []
  let newest = -Infinity
  for (let i = upperBound(samples, met) - 1; i >= 0 && met - samples[i].met <= 140; i--) {
    const km = samples[i].shipAlt
    if (km == null) continue
    if (newest === -Infinity) newest = samples[i].met
    if (newest - samples[i].met > 20) break
    bias.push(km * 1000 - pathAltAt(samples[i].met))
  }
  if (bias.length) {
    bias.sort((a, b) => a - b)
    const decay = Math.max(0, 1 - Math.max(0, met - newest - 2) / 120)
    alt += bias[bias.length >> 1] * decay
  }
  if (webcastKm != null) {
    alt = Math.min((webcastKm + 1.1) * 1000, Math.max((webcastKm - 0.6) * 1000, alt))
  }
  return Math.max(0, alt)
}

function engineLabel(events: Array<[number, string]> | undefined, met: number, name: string): string | null {
  if (!events?.length) return null
  let bits: string | null = null
  let at = -Infinity
  for (const [t, state] of events) {
    if (typeof t !== 'number' || typeof state !== 'string') continue
    if (t > met + 0.2) break
    bits = state
    at = t
  }
  if (!bits || bits === '.' || !/^[01]+$/.test(bits)) return null
  const lit = [...bits].filter((c) => c === '1').length
  if (lit === 0 && met - at > 30) return null
  return `${name} ${lit}/${bits.length}`
}

function enginesAt(eng: Eng | undefined, met: number): string | undefined {
  const parts = [engineLabel(eng?.s, met, 'Ship'), engineLabel(eng?.b, met, 'Booster')].filter(
    (part): part is string => part != null,
  )
  return parts.length ? parts.join(' · ') : undefined
}

function trailStep(met: number): number {
  if (met < 30 * 60) return 5
  if (met < 3 * 3600) return 30
  return 120
}

function trailFrom(path: Row[], samples: Sample[], met: number, t0: number): WebcastFix[] {
  const step = trailStep(met)
  const out: WebcastFix[] = []
  let last = -1e9
  for (const sample of samples) {
    if (sample.met < 0 || sample.met > met || sample.met - last < step) continue
    last = sample.met
    const place = placeAt(path, sample.met)
    out.push({
      gps_time: t0 + sample.met - GPS_TO_UNIX_OFFSET,
      mission_time: sample.met,
      latitude: place.lat,
      longitude: place.lon,
      altitude: sample.shipAlt != null ? sample.shipAlt * 1000 : place.alt,
      speed: sample.shipSpd != null ? sample.shipSpd / 3.6 : place.spd,
      estimated: 'webcast',
    })
  }
  return out
}

function fixFrom(
  path: Row[],
  samples: Sample[],
  met: number,
  t0: number,
  eng: Eng | undefined,
  locMet: number,
): WebcastFix {
  const place = placeAt(path, locMet)
  const pathAltAt = (t: number) => placeAt(path, t).alt
  const spdKmh = sampleAt(samples, met, 'shipSpd')
  const booSpd = sampleAt(samples, met, 'booSpd')
  const booAlt = sampleAt(samples, met, 'booAlt')
  const fix: WebcastFix = {
    gps_time: t0 + met - GPS_TO_UNIX_OFFSET,
    mission_time: met,
    latitude: place.lat,
    longitude: place.lon,
    altitude: altitudeMeters(samples, met, pathAltAt),
    speed: spdKmh != null ? spdKmh / 3.6 : place.spd,
    estimated: 'webcast',
  }
  if (booSpd != null) fix.booster_speed = booSpd / 3.6
  if (booAlt != null) fix.booster_altitude = booAlt * 1000
  const engines = enginesAt(eng, met)
  if (engines) fix.engines = engines
  return fix
}

function fresh(at: unknown): boolean {
  const t = Number(at)
  if (!Number.isFinite(t)) return false
  const age = Date.now() / 1000 - t
  return age <= FRESH_S && age >= -60
}

/** Current livestream fix, or `{ fix: null }` when the livestream is not on. */
export async function webcastPosition(): Promise<WebcastBody> {
  const info = await discoverFlight()
  const flight = info?.flight ?? null
  if (flight == null) return { flight: null, fix: null }
  const [live, history] = await Promise.all([fetchLive(), fetchHistory()])
  const liveOk = live?.on === true && live.flight === flight && fresh(live.at) && Number.isFinite(Number(live.met))
  // The history file is the whole flight. It can lag the live sample without
  // being wrong, so it stays usable for longer than the live reading.
  const histAge = history ? Date.now() / 1000 - Number(history.at) : Infinity
  const histOk =
    history?.flight === flight &&
    Array.isArray(history.rows) &&
    history.rows.length > 10 &&
    histAge < 600 &&
    histAge > -60
  if (!liveOk && !histOk) return { flight, fix: null }
  const samples = mergeSamples(histOk ? history : null, liveOk ? live : null)
  if (!samples.length) return { flight, fix: null }
  const met = liveOk ? Number(live!.met) : samples[samples.length - 1].met
  const at = liveOk ? Number(live!.at) : Number(history!.at)
  const t0 = Number(liveOk ? live!.t0 : history!.t0)
  const liftoff = Number.isFinite(t0) ? t0 : at - met
  const path = await loadPath(flight)
  if (!path?.length) return { flight, fix: null }
  const eng = (liveOk ? live!.eng : undefined) ?? history?.eng
  const locMet = markerMet(Date.now() / 1000, liftoff, met)
  const trail = trailFrom(path, samples, locMet, liftoff)
  const fix = fixFrom(path, samples, met, liftoff, eng, locMet)
  trail.push(fix)
  return { flight, at, met, fix, trail }
}

/**
 * The whole flight as recorded from the livestream, for the post-flight
 * page: every sample from liftoff to the end of the webcast, placed on the
 * live map's ground track. Unlike webcastPosition, no freshness check: the
 * flight is over and the history file stays the record of it.
 */
export async function webcastFlightTrail(): Promise<{ flight: number | null; trail: WebcastFix[] }> {
  const info = await discoverFlight()
  const flight = info?.flight ?? null
  if (flight == null) return { flight: null, trail: [] }
  const history = await fetchHistory()
  if (history?.flight !== flight || !Array.isArray(history.rows) || history.rows.length <= 10) {
    return { flight, trail: [] }
  }
  const samples = mergeSamples(history, null)
  if (!samples.length) return { flight, trail: [] }
  const lastMet = samples[samples.length - 1].met
  const t0 = Number(history.t0)
  const liftoff = Number.isFinite(t0) ? t0 : Number(history.at) - lastMet
  if (!Number.isFinite(liftoff)) return { flight, trail: [] }
  const path = await loadPath(flight)
  if (!path?.length) return { flight, trail: [] }
  return { flight, trail: trailFrom(path, samples, lastMet, liftoff) }
}
