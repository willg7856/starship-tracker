/**
 * When the ship passes over a place: from now until its planned landing,
 * step its predicted position (the published orbit, then the planned
 * re-entry) and work out how high it stands in that place's sky.
 *
 * A pass is a stretch above the horizon; only passes that climb at least
 * MIN_ELEVATION are listed (lower ones hug the horizon and are hard to see).
 * "Visible" means the ship is in sunlight while the Sun is down where you
 * are, the classic condition for seeing a spacecraft with the naked eye.
 */
import { orbitFixAt } from './orbit.js'
import { isSunlit } from './sun.js'

const STEP_S = 20
const MIN_ELEVATION = 10

const A = 6378137
const E2 = 6.69437999014e-3

function ecef(lat, lon, alt = 0) {
  const φ = (lat * Math.PI) / 180
  const λ = (lon * Math.PI) / 180
  const n = A / Math.sqrt(1 - E2 * Math.sin(φ) ** 2)
  return [
    (n + alt) * Math.cos(φ) * Math.cos(λ),
    (n + alt) * Math.cos(φ) * Math.sin(λ),
    (n * (1 - E2) + alt) * Math.sin(φ),
  ]
}

/** Elevation (degrees above the horizon), azimuth (degrees from north) and range (km). */
export function lookAngles(place, fix) {
  const o = ecef(place.lat, place.lon, 0)
  const s =
    Array.isArray(fix.r_ecef) && fix.r_ecef.length >= 3 && fix.r_ecef.every(Number.isFinite)
      ? fix.r_ecef
      : ecef(fix.latitude, fix.longitude, Number.isFinite(fix.altitude) ? fix.altitude : 0)
  const d = [s[0] - o[0], s[1] - o[1], s[2] - o[2]]
  const range = Math.hypot(d[0], d[1], d[2])
  const φ = (place.lat * Math.PI) / 180
  const λ = (place.lon * Math.PI) / 180
  const up = [Math.cos(φ) * Math.cos(λ), Math.cos(φ) * Math.sin(λ), Math.sin(φ)]
  const east = [-Math.sin(λ), Math.cos(λ), 0]
  const north = [-Math.sin(φ) * Math.cos(λ), -Math.sin(φ) * Math.sin(λ), Math.cos(φ)]
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const elevation = (Math.asin(dot(d, up) / range) * 180) / Math.PI
  let azimuth = (Math.atan2(dot(d, east), dot(d, north)) * 180) / Math.PI
  if (azimuth < 0) azimuth += 360
  return { elevation, azimuth, rangeKm: range / 1000 }
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
export function compass(azimuth) {
  return COMPASS[Math.round(azimuth / 45) % 8]
}

/**
 * Passes over `place` ({ lat, lon }) between fromMs and toMs, soonest first:
 * { startMs, peakMs, endMs, maxElevation, riseDir, peakDir, setDir,
 *   closestKm, visible }. `covered` is false when no predicted positions
 * exist for the window (before the orbit is known).
 */
export function predictPasses(place, fromMs, toMs) {
  const passes = []
  let covered = false
  let current = null
  for (let t = fromMs; t <= toMs; t += STEP_S * 1000) {
    const fix = orbitFixAt(t)
    if (!fix || !Number.isFinite(fix.latitude) || !Number.isFinite(fix.altitude) || fix.altitude < 60_000) {
      if (current) {
        passes.push(current)
        current = null
      }
      continue
    }
    covered = true
    const look = lookAngles(place, fix)
    if (look.elevation > 0) {
      if (!current) {
        current = {
          startMs: t,
          riseDir: compass(look.azimuth),
          maxElevation: look.elevation,
          peakMs: t,
          peakDir: compass(look.azimuth),
          peakFix: fix,
          closestKm: look.rangeKm,
        }
      }
      if (look.elevation > current.maxElevation) {
        current.maxElevation = look.elevation
        current.peakMs = t
        current.peakDir = compass(look.azimuth)
        current.peakFix = fix
      }
      current.closestKm = Math.min(current.closestKm, look.rangeKm)
      current.endMs = t
      current.setDir = compass(look.azimuth)
    } else if (current) {
      passes.push(current)
      current = null
    }
  }
  if (current) passes.push(current)
  return {
    covered,
    passes: passes
      .filter((p) => p.maxElevation >= MIN_ELEVATION)
      .map(({ peakFix, ...p }) => {
        const date = new Date(p.peakMs)
        const shipLit = isSunlit(peakFix.latitude, peakFix.longitude, peakFix.altitude, date)
        const placeLit = isSunlit(place.lat, place.lon, 0, date)
        return { ...p, endMs: p.endMs ?? p.startMs, visible: shipLit === true && placeLit === false }
      }),
  }
}
