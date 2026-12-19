/**
 * Sun position, day/night terminator, and ship illumination.
 * The subsolar point is where the Sun is overhead. A ship is in daylight
 * when it can see the Sun, including above Earth's shadow in orbit.
 */

const EARTH_R_KM = 6371
const DEG = Math.PI / 180

function wrapLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

function julianDate(date) {
  return date.getTime() / 86400000 + 2440587.5
}

function gmstHours(jd) {
  const t = (jd - 2451545.0) / 36525
  let gmst = 280.46061837 + 360.98564736629 * (jd - 2451545.0) + 0.000387933 * t * t
  gmst = ((gmst % 360) + 360) % 360
  return gmst / 15
}

/** Subsolar latitude and longitude for `date`. */
export function sunPosition(date = new Date()) {
  const jd = julianDate(date)
  const n = jd - 2451545.0
  const L = ((280.46 + 0.9856474 * n) % 360 + 360) % 360
  const g = ((((357.528 + 0.9856003 * n) % 360) + 360) % 360) * DEG
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG
  const epsilon = (23.439 - 4e-7 * n) * DEG
  const decl = Math.asin(Math.sin(epsilon) * Math.sin(lambda))
  const ra = Math.atan2(Math.cos(epsilon) * Math.sin(lambda), Math.cos(lambda))
  const lon = wrapLon((ra / DEG) - gmstHours(jd) * 15)
  return { lat: decl / DEG, lon }
}

function terminatorLat(lon, sun) {
  const decl = sun.lat * DEG
  const hour = (lon - sun.lon) * DEG
  if (Math.abs(sun.lat) < 0.35) {
    return Math.abs(wrapLon(lon - sun.lon)) > 90 ? (sun.lat >= 0 ? -0.01 : 0.01) : sun.lat >= 0 ? 0.01 : -0.01
  }
  return Math.atan(-Math.cos(hour) / Math.tan(decl)) / DEG
}

/** Night-side ring as [lat, lon] pairs, closed through the dark pole. */
export function nightRing(date = new Date(), lonMin = -180, lonMax = 180) {
  const sun = sunPosition(date)
  const ring = []
  const pole = sun.lat >= 0 ? -85 : 85
  if (Math.abs(sun.lat) < 0.35) {
    const west = wrapLon(sun.lon + 90)
    const east = wrapLon(sun.lon - 90)
    ring.push([pole, west], [pole, east], [-pole, east], [-pole, west], [pole, west])
    return ring
  }
  for (let lon = lonMin; lon <= lonMax; lon += 2) {
    ring.push([terminatorLat(lon, sun), lon])
  }
  // Walk the dark pole instead of jumping from +180 to -180. Those longitudes
  // are the same meridian on the globe, and a jump draws a seam.
  for (let lon = lonMax; lon >= lonMin; lon -= 2) {
    ring.push([pole, lon])
  }
  ring.push(ring[0])
  return ring
}

/** Day/night curve only, without the polar closing edges. */
export function terminatorLine(date = new Date(), lonMin = -180, lonMax = 180) {
  const sun = sunPosition(date)
  const line = []
  for (let lon = lonMin; lon <= lonMax; lon += 2) {
    line.push([terminatorLat(lon, sun), lon])
  }
  return line
}

function ecefKm(lat, lon, altKm) {
  const φ = lat * DEG
  const λ = lon * DEG
  const r = EARTH_R_KM + altKm
  return [r * Math.cos(φ) * Math.cos(λ), r * Math.cos(φ) * Math.sin(λ), r * Math.sin(φ)]
}

function unitFromLatLon(lat, lon) {
  const φ = lat * DEG
  const λ = lon * DEG
  return [Math.cos(φ) * Math.cos(λ), Math.cos(φ) * Math.sin(λ), Math.sin(φ)]
}

function latLonFromUnit(v) {
  const lat = Math.asin(Math.max(-1, Math.min(1, v[2]))) / DEG
  const lon = Math.atan2(v[1], v[0]) / DEG
  return [lat, lon]
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function normalize(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / n, v[1] / n, v[2] / n]
}

/**
 * Night-side longitude strips. Small pieces keep the globe fill from
 * clipping a seam along the antimeridian.
 */
export function nightStripPolygons(date = new Date(), step = 4) {
  const sun = sunPosition(date)
  const pole = sun.lat >= 0 ? -85 : 85
  const polygons = []
  for (let lon = -180; lon < 180; lon += step) {
    const lon2 = Math.min(180, lon + step)
    const a = terminatorLat(lon, sun)
    const b = terminatorLat(lon2, sun)
    polygons.push([
      [a, lon],
      [b, lon2],
      [pole, lon2],
      [pole, lon],
      [a, lon],
    ])
  }
  return polygons
}

/**
 * Night hemisphere as a closed ring around the terminator circle.
 * This avoids a polar/antimeridian closing edge on the globe.
 */
export function nightHemisphereRing(date = new Date()) {
  const sun = sunPosition(date)
  const sunDir = unitFromLatLon(sun.lat, sun.lon)
  const tmp = Math.abs(sunDir[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]
  const u = normalize(cross(tmp, sunDir))
  const v = cross(sunDir, u)
  const ring = []
  for (let i = 0; i <= 90; i++) {
    const t = (i / 90) * Math.PI * 2
    const p = [
      Math.cos(t) * u[0] + Math.sin(t) * v[0],
      Math.cos(t) * u[1] + Math.sin(t) * v[1],
      Math.cos(t) * u[2] + Math.sin(t) * v[2],
    ]
    ring.push(latLonFromUnit(p))
  }
  // Unwrap so neighbouring points stay continuous across the antimeridian.
  for (let i = 1; i < ring.length; i++) {
    let lon = ring[i][1]
    const prev = ring[i - 1][1]
    while (lon - prev > 180) lon -= 360
    while (lon - prev < -180) lon += 360
    ring[i][1] = lon
  }
  return ring
}

/** True when the ship, or the pad, can see the Sun. */
export function isSunlit(lat, lon, altM, date = new Date()) {
  if (![lat, lon].every(Number.isFinite)) return null
  const sun = sunPosition(date)
  const sunDir = unitFromLatLon(sun.lat, sun.lon)
  const altKm = Number.isFinite(altM) ? Math.max(0, altM) / 1000 : 0
  const ship = ecefKm(lat, lon, altKm)
  const proj = ship[0] * sunDir[0] + ship[1] * sunDir[1] + ship[2] * sunDir[2]
  if (proj >= 0) return true
  const dist = Math.hypot(ship[0], ship[1], ship[2])
  const perp = Math.sqrt(Math.max(0, dist * dist - proj * proj))
  return perp > EARTH_R_KM
}

function formatWait(ms) {
  const totalMin = Math.max(1, Math.round(ms / 60000))
  const hours = Math.floor(totalMin / 60)
  const minutes = totalMin % 60
  if (hours <= 0) return `${minutes} min`
  if (minutes === 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

/**
 * Current day/night state and the wait until it flips.
 * `futureFix(ms)` may return a later ship position, or null to stay put.
 */
export function lightStatus({ lat, lon, altM, date = new Date(), futureFix = null }) {
  const lit = isSunlit(lat, lon, altM, date)
  if (lit == null) return null
  const start = date.getTime()
  const step = 20_000
  const horizon = 24 * 3600_000
  let previous = lit
  for (let t = start + step; t <= start + horizon; t += step) {
    const next = typeof futureFix === 'function' ? futureFix(t) : null
    const nLat = Number.isFinite(next?.latitude) ? next.latitude : lat
    const nLon = Number.isFinite(next?.longitude) ? next.longitude : lon
    const nAlt = Number.isFinite(next?.altitude) ? next.altitude : altM
    const nLit = isSunlit(nLat, nLon, nAlt, new Date(t))
    if (nLit !== previous) {
      let lo = t - step
      let hi = t
      while (hi - lo > 5000) {
        const mid = (lo + hi) / 2
        const midFix = typeof futureFix === 'function' ? futureFix(mid) : null
        const midLit = isSunlit(
          Number.isFinite(midFix?.latitude) ? midFix.latitude : lat,
          Number.isFinite(midFix?.longitude) ? midFix.longitude : lon,
          Number.isFinite(midFix?.altitude) ? midFix.altitude : altM,
          new Date(mid),
        )
        if (midLit === previous) lo = mid
        else hi = mid
      }
      const wait = formatWait(hi - start)
      return {
        lit,
        nextLit: nLit,
        waitMs: hi - start,
        label: lit ? `In daylight · night in ${wait}` : `In night · daylight in ${wait}`,
      }
    }
    previous = nLit
  }
  return {
    lit,
    nextLit: null,
    waitMs: null,
    label: lit ? 'In daylight' : 'In night',
  }
}
