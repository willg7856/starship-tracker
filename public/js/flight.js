/**
 * The flight being tracked, discovered server-side from SpaceX's website
 * (/api/flight). Loaded once before the rest of the app so labels, the ship
 * to follow and storage keys all match the current flight.
 *
 * Falls back to the last flight this browser saw, so a slow or failed lookup
 * never blanks the page. The lookup starts in index.html so it overlaps CSS
 * and script download instead of blocking module evaluation.
 */

const CACHE_KEY = 'bsz-flight-info-v1'

const DEFAULT_FLIGHT = {
  flight: null,
  slug: null,
  title: 'Starship',
  ship: null,
  plannedLiftoff: null,
  paused: false,
  landingMissionTime: null,
  landingKind: null,
  pad: null,
}

function readCached() {
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null')
    return saved && Number.isFinite(saved.flight) ? saved : null
  } catch {
    return null
  }
}

function remember(info) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(info))
  } catch {
    /* ignore */
  }
}

function applyFlight(info) {
  if (!info || !Number.isFinite(info.flight)) return
  Object.assign(flight, info)
  flightLabel = `Flight ${flight.flight}`
  shipLabel = Number.isFinite(flight.ship) ? `Ship ${flight.ship}` : 'Starship'
  shipKey = Number.isFinite(flight.ship) ? `ship${flight.ship}` : null
  missionPageUrl = flight.slug
    ? `https://www.spacex.com/launches/${flight.slug}`
    : 'https://www.spacex.com/launches/'
}

async function fetchFlightJson(timeoutMs) {
  const early = typeof window !== 'undefined' ? window.__bszFlight : null
  if (early) {
    window.__bszFlight = null
    let timer = 0
    try {
      return await Promise.race([
        early,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
        }),
      ])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch('/api/flight', { cache: 'no-store', signal: controller.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchFlightInfo(timeoutMs = 6000) {
  const info = await fetchFlightJson(timeoutMs)
  if (!Number.isFinite(info?.flight)) return null
  remember(info)
  applyFlight(info)
  return info
}

export const flight = { ...DEFAULT_FLIGHT, ...(readCached() || {}) }

/** "Flight 15", or "" when unknown. */
export let flightLabel = ''

/** "Ship 42", or "Starship" when the ship is not known yet. */
export let shipLabel = 'Starship'

/** Key in SpaceX's tracker JSON, e.g. "ship42". */
export let shipKey = null

export let missionPageUrl = 'https://www.spacex.com/launches/'

applyFlight(flight)

let flightReady = null

/** Resolve once labels and storage keys match the current flight. */
export function ensureFlight() {
  if (!flightReady) {
    flightReady = fetchFlightInfo().then((info) => {
      if (!info) applyFlight(readCached())
      return flight
    })
  }
  return flightReady
}

/** Per-flight localStorage key, so one flight's history never leaks into the next. */
export function flightStorageKey(name) {
  return `bsz-flight${flight.flight ?? 'x'}-${name}`
}
