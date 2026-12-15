/** Shared by the guest and srcdoc shells. Only a host embedding the document requests a size. */
export const PLUGIN_FRAME_HEIGHT_SCRIPT = `  function observeHeight() {
    if (typeof ResizeObserver !== 'function') return
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', observeHeight, { once: true })
      return
    }
    var root = document.documentElement
    var last = 0
    var feedback = 0
    var resizedHeight = 0
    var pending = false
    var next = 0
    function contentHeight() {
      // scrollHeight alone never shrinks below the current frame.
      var height = Math.max(1, Math.ceil(root.getBoundingClientRect().height))
      return root.scrollHeight > window.innerHeight ? Math.max(height, root.scrollHeight) : height
    }
    function measure() {
      pending = false
      if (!root.clientWidth) return
      var height = contentHeight()
      // A viewport-relative layout (e.g. 100vh plus padding) must not grow on every reply.
      feedback = height === resizedHeight && height !== last ? feedback + 1 : 0
      if (height === last || feedback > 2) return
      last = height
      next = performance.now() + 200
      post({ kind: 'evt', event: E.contentHeight, payload: height })
    }
    // Coalesce animated layout changes within the frame's shared message budget.
    function schedule() {
      if (pending) return
      pending = true
      setTimeout(measure, Math.max(0, next - performance.now()))
    }
    window.addEventListener('resize', function () {
      resizedHeight = window.innerHeight === last ? contentHeight() : 0
      schedule()
    })
    var observer = new ResizeObserver(schedule)
    observer.observe(root)
    observer.observe(document.body)
  }
`
