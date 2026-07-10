import { afterEach, describe, expect, test } from 'bun:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import {
  AppServerResponseError,
  AppServerTransport,
  type AppServerRequest,
  type AppServerRequestResponder,
  type AppServerTransportOptions,
} from './app-server-transport'

const activeTransports: AppServerTransport[] = []

afterEach(() => {
  for (const transport of activeTransports.splice(0)) transport.dispose()
})

describe('AppServerTransport', () => {
  test('sends initialize and client requests with monotonic newline-framed ids', async () => {
    const { child, stdin, transport } = createHarness()
    const initialize = transport.initialize({
      clientInfo: { name: 'Proma', title: null, version: '1.0.0' },
      capabilities: null,
    })
    const request = transport.request<{ threadId: string }>(
      'thread/start',
      { cwd: '/workspace' },
    )

    await waitForFrames(stdin, 2)
    expect(stdin.frames.every(frame => frame.endsWith('\n'))).toBe(true)
    expect(readFrames(stdin)).toEqual([
      {
        method: 'initialize',
        id: 1,
        params: {
          clientInfo: { name: 'Proma', title: null, version: '1.0.0' },
          capabilities: null,
        },
      },
      {
        method: 'thread/start',
        id: 2,
        params: { cwd: '/workspace' },
      },
    ])

    child.stdout.write(
      '{"id":1,"result":{"userAgent":"codex","codexHome":"/tmp/codex","platformFamily":"unix","platformOs":"macos"}}\n'
      + '{"id":2,"result":{"threadId":"thread-1"}}\n',
    )
    expect((await initialize).userAgent).toBe('codex')
    expect(await request).toEqual({ threadId: 'thread-1' })

    await transport.notify('initialized')
    await waitForFrames(stdin, 3)
    expect(readFrames(stdin)[2]).toEqual({ method: 'initialized' })
  })

  test('waits for the second half of a stdout frame before parsing it', async () => {
    const { child, stdin, transport } = createHarness()
    const response = transport.request<{ ok: boolean }>('example/half')
    let settled = false
    void response.then(
      () => { settled = true },
      () => { settled = true },
    )

    await waitForFrames(stdin, 1)
    child.stdout.write('{"id":1,"res')
    await nextTurn()
    expect(settled).toBe(false)

    child.stdout.write('ult":{"ok":true}}\n')
    expect(await response).toEqual({ ok: true })
  })

  test('splits sticky stdout frames and correlates out-of-order responses', async () => {
    const { child, stdin, transport } = createHarness()
    const first = transport.request<string>('example/first')
    const second = transport.request<string>('example/second')

    await waitForFrames(stdin, 2)
    child.stdout.write(
      '{"id":2,"result":"second"}\n{"id":1,"result":"first"}\n',
    )

    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
  })

  test('forwards unknown notifications raw and keeps stderr on its own callback', async () => {
    const notifications: Array<Record<string, unknown>> = []
    const stderr: string[] = []
    const { child } = createHarness({
      onNotification: notification => {
        notifications.push(notification)
      },
      onStderr: chunk => {
        stderr.push(chunk)
      },
    })

    child.stdout.write(
      '{"method":"future/notification","params":{"value":7},"extra":true}\n',
    )
    child.stderr.write('warning: part one')
    child.stderr.write(' and part two')
    await nextTurn()

    expect(notifications).toEqual([{
      method: 'future/notification',
      params: { value: 7 },
      extra: true,
    }])
    expect(stderr.join('')).toBe('warning: part one and part two')
  })

  test('fans notifications out to independent subscribers without replacing the primary handler', async () => {
    const primary: string[] = []
    const first: string[] = []
    const second: string[] = []
    const { child, transport } = createHarness({
      onNotification: (notification) => {
        primary.push(notification.method)
      },
    })
    const unsubscribeFirst = transport.subscribeNotifications((notification) => {
      first.push(notification.method)
    })
    transport.subscribeNotifications((notification) => {
      second.push(notification.method)
    })

    child.stdout.write('{"method":"thread/started","params":{}}\n')
    await nextTurn()
    unsubscribeFirst()
    unsubscribeFirst()
    child.stdout.write('{"method":"turn/started","params":{}}\n')
    await nextTurn()

    expect(primary).toEqual(['thread/started', 'turn/started'])
    expect(first).toEqual(['thread/started'])
    expect(second).toEqual(['thread/started', 'turn/started'])
  })

  test('handles server requests and responds with each exact server id', async () => {
    const requests: AppServerRequest[] = []
    const writes: Promise<void>[] = []
    const { child, stdin } = createHarness({
      onServerRequest: (request, responder) => {
        requests.push(request)
        const write = respondToServerRequest(request, responder)
        writes.push(write)
        return write
      },
    })

    child.stdout.write(
      '{"method":"approval/request","id":"server-7","params":{"path":"a.txt"}}\n'
      + '{"method":"approval/reject","id":41,"params":{}}\n',
    )
    await waitForFrames(stdin, 2)
    await Promise.all(writes)

    expect(requests.map(request => request.id)).toEqual(['server-7', 41])
    expect(readFrames(stdin)).toEqual([
      { id: 'server-7', result: { decision: 'accept' } },
      {
        id: 41,
        error: { code: -32001, message: 'Request rejected' },
      },
    ])
  })

  test('rejects server requests by default when no trusted handler is installed', async () => {
    const { child, stdin } = createHarness()

    child.stdout.write(
      '{"method":"item/commandExecution/requestApproval","id":"approval-1","params":{}}\n',
    )
    await waitForFrames(stdin, 1)

    expect(readFrames(stdin)).toEqual([{
      id: 'approval-1',
      error: {
        code: -32601,
        message: 'App-server request is not supported',
      },
    }])
  })

  test('rejects only the correlated request for an app-server error response', async () => {
    const { child, stdin, transport } = createHarness()
    const failed = transport.request('example/fails')
    const rejection = captureRejection(failed)

    await waitForFrames(stdin, 1)
    child.stdout.write(
      '{"id":1,"error":{"code":-32020,"message":"Rejected","data":{"retry":false}}}\n',
    )
    const error = await rejection
    expect(error).toMatchObject({
      name: 'AppServerResponseError',
      requestId: 1,
      code: -32020,
      message: 'Rejected',
      data: { retry: false },
    })
    expect(error).toBeInstanceOf(AppServerResponseError)

    const healthy = transport.request<string>('example/healthy')
    await waitForFrames(stdin, 2)
    child.stdout.write('{"id":2,"result":"ok"}\n')
    expect(await healthy).toBe('ok')
  })

  test('times out one request and ignores its late response', async () => {
    const { child, stdin, transport } = createHarness({ requestTimeoutMs: 20 })
    const timedOut = transport.request('example/slow')
    await expect(timedOut).rejects.toMatchObject({
      code: 'request_timeout',
      requestId: 1,
    })

    child.stdout.write('{"id":1,"result":"late"}\n')
    const next = transport.request<string>('example/next')
    await waitForFrames(stdin, 2)
    expect(readFrames(stdin)[1]?.id).toBe(2)
    child.stdout.write('{"id":2,"result":"current"}\n')
    expect(await next).toBe('current')
  })

  test('terminates and rejects pending work when a partial line exceeds the limit', async () => {
    const { child, transport } = createHarness({ maxLineBytes: 64 })
    const pending = transport.request('example/wait')
    const rejection = captureRejection(pending)

    child.stdout.write(Buffer.alloc(65, 0x78))
    expect(await rejection).toMatchObject({ code: 'line_too_large' })
    expect(child.killCalls).toBe(1)
  })

  test('rejects every pending request on invalid JSON', async () => {
    const { child, stdin, transport } = createHarness()
    const first = transport.request('example/one')
    const second = transport.request('example/two')
    const firstRejection = captureRejection(first)
    const secondRejection = captureRejection(second)

    await waitForFrames(stdin, 2)
    child.stdout.write('not-json\n')
    const errors = await Promise.all([firstRejection, secondRejection])
    expect(errors.map(error => error.code)).toEqual([
      'invalid_json',
      'invalid_json',
    ])
  })

  test('rejects pending work on a malformed response envelope', async () => {
    const { child, stdin, transport } = createHarness()
    const pending = transport.request('example/wait')
    const rejection = captureRejection(pending)

    await waitForFrames(stdin, 1)
    child.stdout.write(
      '{"id":1,"result":{},"error":{"code":-1,"message":"both"}}\n',
    )
    expect(await rejection).toMatchObject({ code: 'malformed_envelope' })
  })

  test('rejects pending work when stdout reaches EOF', async () => {
    const { child, stdin, transport } = createHarness()
    const pending = transport.request('example/wait')
    const rejection = captureRejection(pending)

    await waitForFrames(stdin, 1)
    child.stdout.end()
    expect(await rejection).toMatchObject({ code: 'stdout_eof' })
  })

  test('rejects pending work on child errors and exits without exposing error text', async () => {
    const errorHarness = createHarness()
    const failed = errorHarness.transport.request('example/error')
    const childError = captureRejection(failed)
    errorHarness.child.emit('error', new Error('secret-token-value'))
    const error = await childError
    expect(error).toMatchObject({
      code: 'child_error',
      message: 'App-server child process failed',
    })
    expect(error.message).not.toContain('secret-token-value')

    const exitHarness = createHarness()
    const exited = exitHarness.transport.request('example/exit')
    const childExit = captureRejection(exited)
    exitHarness.child.emit('exit', 9, null)
    expect(await childExit).toMatchObject({ code: 'child_exit' })
  })

  test('bounds pending requests without consuming an id for overload rejection', async () => {
    const { child, stdin, transport } = createHarness({
      maxPendingRequests: 1,
    })
    const first = transport.request<string>('example/first')
    await expect(transport.request('example/overload')).rejects.toMatchObject({
      code: 'overloaded',
    })
    await waitForFrames(stdin, 1)
    expect(readFrames(stdin).map(frame => frame.id)).toEqual([1])

    child.stdout.write('{"id":1,"result":"first"}\n')
    expect(await first).toBe('first')

    const second = transport.request<string>('example/second')
    await waitForFrames(stdin, 2)
    expect(readFrames(stdin)[1]?.id).toBe(2)
    child.stdout.write('{"id":2,"result":"second"}\n')
    expect(await second).toBe('second')
  })

  test('waits for drain before writing the next frame under backpressure', async () => {
    const { child, stdin, transport } = createHarness({ blockWrites: true })
    const first = transport.request<string>('example/first')
    const second = transport.request<string>('example/second')

    await waitForFrames(stdin, 1)
    await nextTurn()
    expect(stdin.frames).toHaveLength(1)

    stdin.releaseNextWrite()
    await waitForFrames(stdin, 2)
    stdin.releaseNextWrite()
    await nextTurn()

    child.stdout.write(
      '{"id":1,"result":"first"}\n{"id":2,"result":"second"}\n',
    )
    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
  })

  test('turns stdin write failures into a terminal transport error', async () => {
    const { stdin, transport } = createHarness()
    stdin.failNextWrite(new Error('secret-write-value'))
    const pending = transport.request('example/write')
    const rejection = await captureRejection(pending)

    expect(rejection).toMatchObject({
      code: 'stdin_error',
      message: 'App-server stdin failed',
    })
    expect(rejection.message).not.toContain('secret-write-value')
  })

  test('disposes idempotently, rejects queued work, and prevents later writes', async () => {
    const { child, stdin, transport } = createHarness({ blockWrites: true })
    const pending = transport.request('example/pending')
    const queuedResponse = transport.sendServerResponse('server-pending', {
      ok: true,
    })
    const requestRejection = captureRejection(pending)
    const writeRejection = captureRejection(queuedResponse)

    await waitForFrames(stdin, 1)
    transport.dispose()
    transport.dispose()

    const errors = await Promise.all([requestRejection, writeRejection])
    expect(errors.map(error => error.code)).toEqual(['disposed', 'disposed'])
    expect(child.killCalls).toBe(1)
    expect(stdin.frames).toHaveLength(1)
    await expect(transport.request('example/after-dispose')).rejects.toMatchObject({
      code: 'disposed',
    })
  })
})

interface HarnessOptions extends Omit<
  AppServerTransportOptions,
  'process' | 'processFactory'
> {
  blockWrites?: boolean
}

function createHarness(options: HarnessOptions = {}): {
  child: FakeChildProcess
  stdin: RecordingWritable
  transport: AppServerTransport
} {
  const { blockWrites = false, ...transportOptions } = options
  const child = new FakeChildProcess(blockWrites)
  const transport = new AppServerTransport({
    ...transportOptions,
    processFactory: () => child.asChildProcess(),
  })
  activeTransports.push(transport)
  return { child, stdin: child.stdin, transport }
}

function respondToServerRequest(
  request: AppServerRequest,
  responder: AppServerRequestResponder,
): Promise<void> {
  if (request.method === 'approval/request') {
    return responder.result({ decision: 'accept' })
  }
  return responder.error({ code: -32001, message: 'Request rejected' })
}

function readFrames(stdin: RecordingWritable): Array<Record<string, unknown>> {
  return stdin.frames.map(frame => JSON.parse(frame) as Record<string, unknown>)
}

async function waitForFrames(
  stdin: RecordingWritable,
  expected: number,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (stdin.frames.length >= expected) return
    await nextTurn()
  }
  throw new Error(`Expected ${expected} frames, received ${stdin.frames.length}`)
}

function nextTurn(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function captureRejection(promise: Promise<unknown>): Promise<Error & {
  code?: string | number
}> {
  return promise.then(
    () => {
      throw new Error('Expected promise to reject')
    },
    (error: unknown) => {
      if (error instanceof Error) return error
      throw new Error('Promise rejected without an Error')
    },
  )
}

class RecordingWritable extends Writable {
  readonly frames: string[] = []
  private readonly blockWrites: boolean
  private readonly blockedCallbacks: Array<(error?: Error | null) => void> = []
  private nextWriteError?: Error

  constructor(blockWrites: boolean) {
    super({ highWaterMark: blockWrites ? 1 : 1024 * 1024 })
    this.blockWrites = blockWrites
  }

  failNextWrite(error: Error): void {
    this.nextWriteError = error
  }

  releaseNextWrite(): void {
    const callback = this.blockedCallbacks.shift()
    if (!callback) throw new Error('No blocked write to release')
    callback()
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.frames.push(chunk.toString('utf8'))
    if (this.nextWriteError) {
      const error = this.nextWriteError
      this.nextWriteError = undefined
      callback(error)
      return
    }
    if (this.blockWrites) {
      this.blockedCallbacks.push(callback)
      return
    }
    callback()
  }
}

class FakeChildProcess extends EventEmitter {
  readonly stdin: RecordingWritable
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  killCalls = 0

  constructor(blockWrites: boolean) {
    super()
    this.stdin = new RecordingWritable(blockWrites)
  }

  kill(): boolean {
    this.killCalls += 1
    this.killed = true
    return true
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams
  }
}
