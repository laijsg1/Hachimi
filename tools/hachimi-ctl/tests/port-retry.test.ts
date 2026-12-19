import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAddrInUseFailure, launchWithPortRetry } from '../src/port-retry.ts'

describe('launchWithPortRetry', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  it('does not retry when error has non-EADDRINUSE code even if output mentions EADDRINUSE', async () => {
    let attempts = 0
    const err = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    expect(isAddrInUseFailure(err, 'Error: listen EADDRINUSE')).toBe(false)

    await expect(launchWithPortRetry(async ({ captureOutput }) => {
      attempts += 1
      captureOutput('noisy stderr with EADDRINUSE')
      throw err
    })).rejects.toMatchObject({
      message: expect.stringContaining('[captured output]'),
      cause: err,
    })
    expect(attempts).toBe(1)
  })

  it('stops retrying once deadline is exceeded', async () => {
    let attempts = 0
    const started = Date.now()
    await expect(launchWithPortRetry(async ({ captureOutput }) => {
      attempts += 1
      captureOutput('Error: listen EADDRINUSE: 127.0.0.1:4550')
      throw new Error('startup failed')
    }, { maxAttempts: 5, deadlineMs: 40 })).rejects.toThrow(/startup failed/u)

    expect(attempts).toBeLessThan(5)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('stops retrying without starting a second attempt if backoff consumes the remaining deadline', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const pending = launchWithPortRetry(async ({ captureOutput }) => {
      attempts += 1
      captureOutput('Error: listen EADDRINUSE: 127.0.0.1:4551')
      throw new Error('startup failed')
    }, { maxAttempts: 5, deadlineMs: 10 })
    const assertion = expect(pending).rejects.toThrow(/startup failed[\s\S]*\[captured output\]/u)
    await vi.advanceTimersByTimeAsync(10)
    await assertion

    expect(attempts).toBe(1)
  })

  it('retries EADDRINUSE with distinct ports, succeeds on attempt 2, and stops buffering post-success output', async () => {
    const ports: number[] = []
    const forwarded: string[] = []
    let postStartupCapture: ((chunk: string) => void) | undefined

    const result = await launchWithPortRetry(async ({ attempt, allocatePort, captureOutput }) => {
      const port = await allocatePort()
      ports.push(port)
      if (attempt === 1) {
        captureOutput('Error: listen EADDRINUSE: 127.0.0.1:' + port)
        throw new Error('exit 1')
      }
      postStartupCapture = captureOutput
      captureOutput('ready')
      return port
    }, {
      onAttemptOutput: (chunk) => forwarded.push(chunk),
    })

    expect(ports).toHaveLength(2)
    expect(ports[0]).not.toBe(ports[1])
    expect(result).toBe(ports[1])
    postStartupCapture?.('after-startup')
    expect(forwarded).toEqual([
      'Error: listen EADDRINUSE: 127.0.0.1:' + ports[0],
      'ready',
      'after-startup',
    ])
  })
})
