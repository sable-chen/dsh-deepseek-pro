/**
 * Serial task queue for batch conversation sync.
 *
 * All tasks run one at a time (batch sync must never navigate two
 * conversations concurrently). A task failure rejects only its own caller and
 * never stops the queue. Cancellation marks a pending task so its batch loop
 * can stop between chunks; a task already running observes `job.cancelled`
 * between batches.
 */

export function createSerialQueue() {
  let tail = Promise.resolve()
  const pending = new Map()

  const run = (task) => {
    const result = tail.then(task)
    tail = result.catch(() => {})
    return result
  }

  return {
    /**
     * Enqueue one task.
     * @param id - queue slot id; `cancel(id)` targets it.
     * @param task - `(job) => Promise<value>`; check `job.cancelled` between batches.
     * @param hooks - optional `{ onStart, onDone, onError }` callbacks.
     * @returns the task result; rejects when the task throws or was cancelled.
     */
    enqueue(id, task, hooks = {}) {
      // The abort controller lets a cancel interrupt in-flight work (network
      // fetches, long reads), not just the loop between batches.
      const controller = new AbortController()
      const job = { cancelled: false, signal: controller.signal, abort: () => controller.abort() }
      pending.set(id, job)
      return run(async () => {
        try {
          if (job.cancelled) {
            const error = new Error(`task "${id}" cancelled before start`)
            error.code = 'CANCELLED'
            throw error
          }
          try {
            hooks.onStart?.()
          } catch {
            // Hook failures must not derail the task.
          }
          const value = await task(job)
          try { hooks.onDone?.(value) } catch { /* hook only */ }
          return value
        } catch (error) {
          try { hooks.onError?.(error) } catch { /* hook only */ }
          throw error
        } finally {
          pending.delete(id)
        }
      })
    },

    /** Mark a pending or running task cancelled; returns whether the id existed. */
    cancel(id) {
      const job = pending.get(id)
      if (job === undefined) return false
      job.cancelled = true
      try { job.abort() } catch { /* already aborted */ }
      return true
    },

    /** Mark every pending/running task cancelled. */
    cancelAll() {
      for (const job of pending.values()) {
        job.cancelled = true
        try { job.abort() } catch { /* already aborted */ }
      }
    },

    /** Number of tasks not yet finished. */
    pendingCount() {
      return pending.size
    },
  }
}
