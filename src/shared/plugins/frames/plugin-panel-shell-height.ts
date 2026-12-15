/** Shared by the guest and srcdoc shells. Only a host embedding the document requests a size. */
export const PLUGIN_FRAME_HEIGHT_SCRIPT = `  function observeHeight() {
    if (typeof ResizeObserver !== 'function') return
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', observeHeight, { once: true })
      return
    }
    var root = document.documentElement
    var body = document.body
    var last = 0
    var width = window.innerWidth
    var measuredByViewport = new Map()
    var locked = false
    var timer = null
    var next = 0
    function contentHeight() {
      var height = Math.ceil(root.getBoundingClientRect().height)
      if (root.scrollHeight > window.innerHeight) return Math.max(height, root.scrollHeight)
      // Percentage-height roots and scrollHeight both keep the old viewport after content shrinks.
      if (height === window.innerHeight && root.computedStyleMap?.().get('height')?.unit === 'percent') {
        var contents = document.createRange()
        contents.selectNodeContents(body)
        height = Math.ceil(contents.getBoundingClientRect().bottom + window.scrollY +
          parseFloat(getComputedStyle(body).paddingBottom))
      }
      return Math.max(1, height)
    }
    function measure() {
      timer = null
      if (!root.clientWidth) return
      var viewport = window.innerHeight
      var height = contentHeight()
      var previous = measuredByViewport.get(viewport)
      // Resize handlers can mutate the DOM without changing layout at this viewport.
      if (width !== window.innerWidth || (previous !== undefined && previous !== height)) {
        width = window.innerWidth
        measuredByViewport.clear()
        locked = false
      }
      if (locked) return
      if (height === last || height === viewport) {
        if (previous !== height) measuredByViewport.clear()
        last = height
        return
      }
      // Record applied sizes, including host clamps. Keep the largest size in a cycle.
      var applied = Array.from(measuredByViewport.keys())
      var cycle = applied.indexOf(viewport)
      measuredByViewport.set(viewport, height)
      if (cycle >= 0 || applied.length >= 3) {
        locked = true
        height = Math.max(viewport, ...applied.slice(Math.max(0, cycle)))
        if (height === viewport) {
          last = height
          return
        }
      }
      last = height
      next = performance.now() + 200
      post({ kind: 'evt', event: E.contentHeight, payload: height })
    }
    // Coalesce animated layout changes within the frame's shared message budget.
    function schedule() {
      if (timer === null) timer = setTimeout(measure, Math.max(0, next - performance.now()))
    }
    var observer = new ResizeObserver(schedule)
    var mutations = new MutationObserver(function (records) {
      for (var record of records) {
        if (record.target !== body || record.type !== 'childList') continue
        for (var removed of record.removedNodes) if (removed.nodeType === 1) observer.unobserve(removed)
        for (var added of record.addedNodes) if (added.nodeType === 1) observer.observe(added)
      }
      schedule()
    })
    mutations.observe(root, { attributes: true, childList: true, characterData: true, subtree: true })
    observer.observe(root)
    observer.observe(body)
    for (var child of body.children) observer.observe(child)
    window.addEventListener('resize', schedule)
    window.addEventListener('pagehide', function () {
      window.removeEventListener('resize', schedule)
      clearTimeout(timer)
      observer.disconnect()
      mutations.disconnect()
    }, { once: true })
  }
`
