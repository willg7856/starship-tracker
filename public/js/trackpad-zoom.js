// Trackpad pinch arrives as a wheel event with ctrlKey. Plain wheel events stay
// with the page so scrolling past the map does not zoom it.
export function bindTrackpadZoom(element, applyZoom) {
  let pending = 0
  let lastEvent = null
  let frame = 0

  const onWheel = (event) => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
    pending += pixels
    lastEvent = event
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const delta = pending
      const source = lastEvent
      pending = 0
      lastEvent = null
      if (!delta || !source) return
      applyZoom(delta, source)
    })
  }

  element.addEventListener('wheel', onWheel, { passive: false })
  return () => {
    element.removeEventListener('wheel', onWheel)
    if (frame) cancelAnimationFrame(frame)
  }
}

export function zoomFromPinch(current, delta, minZoom, maxZoom) {
  const next = current - delta / 90
  return Math.min(maxZoom, Math.max(minZoom, next))
}
