import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type {
  InitializeParams,
  InitializeResponse,
} from './protocol/0.139.0'

export const DEFAULT_APP_SERVER_MAX_LINE_BYTES = 8 * 1024 * 1024
export const DEFAULT_APP_SERVER_MAX_PENDING_REQUESTS = 256
export const DEFAULT_APP_SERVER_REQUEST_TIMEOUT_MS = 30_000

export type AppServerRequestId = string | number

export type AppServerNotification = Readonly<Record<string, unknown>> & {
  readonly method: string
}

export type AppServerRequest = Readonly<Record<string, unknown>> & {
  readonly id: AppServerRequestId
  readonly method: string
}

export interface AppServerError {
  code: number
  message: string
  data?: unknown
}

export interface AppServerRequestResponder {
  result(value?: unknown): Promise<void>
  error(error: AppServerError): Promise<void>
}

export type AppServerNotificationHandler = (
  notification: AppServerNotification,
) => void | Promise<void>

export type AppServerRequestHandler = (
  request: AppServerRequest,
  responder: AppServerRequestResponder,
) => void | Promise<void>

export type AppServerStderrHandler = (chunk: string) => void | Promise<void>
export type AppServerProcessFactory = () => ChildProcessWithoutNullStreams

export interface AppServerRequestOptions {
  timeoutMs?: number
}

export interface AppServerTransportOptions {
  process?: ChildProcessWithoutNullStreams
  processFactory?: AppServerProcessFactory
  maxLineBytes?: number
  maxPendingRequests?: number
  requestTimeoutMs?: number
  onNotification?: AppServerNotificationHandler
  onServerRequest?: AppServerRequestHandler
  onStderr?: AppServerStderrHandler
}

export type AppServerTransportErrorCode =
  | 'child_error'
  | 'child_exit'
  | 'disposed'
  | 'handler_error'
  | 'id_exhausted'
  | 'invalid_argument'
  | 'invalid_json'
  | 'line_too_large'
  | 'malformed_envelope'
  | 'overloaded'
  | 'request_timeout'
  | 'serialization_error'
  | 'stderr_error'
  | 'stdin_closed'
  | 'stdin_error'
  | 'stdout_eof'
  | 'stdout_error'

export class AppServerTransportError extends Error {
  constructor(
    readonly code: AppServerTransportErrorCode,
    message: string,
    readonly requestId?: number,
  ) {
    super(message)
    this.name = 'AppServerTransportError'
  }
}

export class AppServerResponseError extends Error {
  constructor(
    readonly requestId: AppServerRequestId,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'AppServerResponseError'
  }
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timeout: ReturnType<typeof setTimeout>
}

interface QueuedWrite {
  line: string
  requestId?: number
  resolve(): void
  reject(error: Error): void
}

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isRequestId = (value: unknown): value is AppServerRequestId =>
  typeof value === 'string'
  || (typeof value === 'number' && Number.isSafeInteger(value))

const isPositiveInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0

export class AppServerTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly maxLineBytes: number
  private readonly maxPendingRequests: number
  private readonly requestTimeoutMs: number
  private readonly pending = new Map<AppServerRequestId, PendingRequest>()
  private readonly writeQueue: QueuedWrite[] = []
  private readonly stderrDecoder = new StringDecoder('utf8')

  private notificationHandler?: AppServerNotificationHandler
  private readonly notificationSubscribers = new Set<AppServerNotificationHandler>()
  private serverRequestHandler?: AppServerRequestHandler
  private stderrHandler?: AppServerStderrHandler
  private stdoutBuffer = Buffer.alloc(0)
  private nextRequestId = 1
  private writeInProgress = false
  private activeWriteAbort?: (error: AppServerTransportError) => void
  private terminalError?: AppServerTransportError
  private processStopped = false
  private disposed = false

  constructor(options: AppServerTransportOptions) {
    if ((options.process === undefined) === (options.processFactory === undefined)) {
      throw new TypeError('Provide exactly one app-server process or process factory')
    }

    this.maxLineBytes = options.maxLineBytes
      ?? DEFAULT_APP_SERVER_MAX_LINE_BYTES
    this.maxPendingRequests = options.maxPendingRequests
      ?? DEFAULT_APP_SERVER_MAX_PENDING_REQUESTS
    this.requestTimeoutMs = options.requestTimeoutMs
      ?? DEFAULT_APP_SERVER_REQUEST_TIMEOUT_MS

    if (!isPositiveInteger(this.maxLineBytes)) {
      throw new TypeError('maxLineBytes must be a positive safe integer')
    }
    if (!isPositiveInteger(this.maxPendingRequests)) {
      throw new TypeError('maxPendingRequests must be a positive safe integer')
    }
    if (!isPositiveInteger(this.requestTimeoutMs)) {
      throw new TypeError('requestTimeoutMs must be a positive safe integer')
    }

    this.child = options.process ?? options.processFactory!()
    this.notificationHandler = options.onNotification
    this.serverRequestHandler = options.onServerRequest
    this.stderrHandler = options.onStderr
    this.attachProcessListeners()
  }

  setNotificationHandler(handler?: AppServerNotificationHandler): void {
    this.notificationHandler = handler
  }

  subscribeNotifications(handler: AppServerNotificationHandler): () => void {
    if (typeof handler !== 'function') throw new TypeError('Notification subscriber must be a function')
    if (this.terminalError) return () => undefined
    this.notificationSubscribers.add(handler)
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      this.notificationSubscribers.delete(handler)
    }
  }

  setServerRequestHandler(handler?: AppServerRequestHandler): void {
    this.serverRequestHandler = handler
  }

  setStderrHandler(handler?: AppServerStderrHandler): void {
    this.stderrHandler = handler
  }

  initialize(
    params: InitializeParams,
    options?: AppServerRequestOptions,
  ): Promise<InitializeResponse> {
    return this.request<InitializeResponse>('initialize', params, options)
  }

  request<TResult = unknown>(
    method: string,
    params?: unknown,
    options: AppServerRequestOptions = {},
  ): Promise<TResult> {
    if (this.terminalError) return Promise.reject(this.terminalError)
    if (typeof method !== 'string' || method.length === 0) {
      return Promise.reject(new AppServerTransportError(
        'invalid_argument',
        'App-server request method must be a non-empty string',
      ))
    }
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(new AppServerTransportError(
        'overloaded',
        'App-server pending request limit reached',
      ))
    }

    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    if (!isPositiveInteger(timeoutMs)) {
      return Promise.reject(new AppServerTransportError(
        'invalid_argument',
        'App-server request timeout must be a positive safe integer',
      ))
    }
    if (!Number.isSafeInteger(this.nextRequestId)) {
      return Promise.reject(new AppServerTransportError(
        'id_exhausted',
        'App-server request id space exhausted',
      ))
    }

    const id = this.nextRequestId
    this.nextRequestId += 1

    const response = new Promise<TResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        pending.reject(new AppServerTransportError(
          'request_timeout',
          'App-server request timed out',
          id,
        ))
      }, timeoutMs)

      this.pending.set(id, {
        resolve: value => resolve(value as TResult),
        reject,
        timeout,
      })
    })

    void this.enqueue({ method, id, params }, id).catch((error: Error) => {
      this.rejectPending(id, error)
    })
    return response
  }

  notify(method: string, params?: unknown): Promise<void> {
    if (typeof method !== 'string' || method.length === 0) {
      return Promise.reject(new AppServerTransportError(
        'invalid_argument',
        'App-server notification method must be a non-empty string',
      ))
    }
    return this.enqueue({ method, params })
  }

  sendServerResponse(id: AppServerRequestId, result?: unknown): Promise<void> {
    if (!isRequestId(id)) {
      return Promise.reject(new AppServerTransportError(
        'invalid_argument',
        'App-server response id must be a string or safe integer',
      ))
    }
    return this.enqueue({ id, result: result === undefined ? null : result })
  }

  sendServerError(id: AppServerRequestId, error: AppServerError): Promise<void> {
    if (!isRequestId(id)
      || !Number.isSafeInteger(error.code)
      || typeof error.message !== 'string') {
      return Promise.reject(new AppServerTransportError(
        'invalid_argument',
        'App-server error response is invalid',
      ))
    }

    const payload = error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data }
    return this.enqueue({ id, error: payload })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (!this.terminalError) {
      this.stop(new AppServerTransportError(
        'disposed',
        'App-server transport disposed',
      ), true)
      return
    }
    this.stopProcess(true)
  }

  private readonly handleStdoutData = (chunk: Buffer | string): void => {
    if (this.terminalError) return
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const combined = this.stdoutBuffer.length === 0
      ? incoming
      : Buffer.concat([this.stdoutBuffer, incoming])
    let offset = 0

    while (!this.terminalError) {
      const newline = combined.indexOf(0x0a, offset)
      if (newline === -1) break

      const line = combined.subarray(offset, newline)
      if (line.length > this.maxLineBytes) {
        this.stop(new AppServerTransportError(
          'line_too_large',
          'App-server stdout line exceeded the byte limit',
        ), true)
        return
      }
      this.handleLine(line)
      offset = newline + 1
    }

    if (this.terminalError) return
    const remainder = combined.subarray(offset)
    if (remainder.length > this.maxLineBytes) {
      this.stop(new AppServerTransportError(
        'line_too_large',
        'App-server stdout line exceeded the byte limit',
      ), true)
      return
    }
    this.stdoutBuffer = Buffer.from(remainder)
  }

  private readonly handleStdoutEnd = (): void => {
    this.stop(new AppServerTransportError(
      'stdout_eof',
      'App-server stdout closed',
    ), true)
  }

  private readonly handleStdoutError = (): void => {
    this.stop(new AppServerTransportError(
      'stdout_error',
      'App-server stdout failed',
    ), true)
  }

  private readonly handleStderrData = (chunk: Buffer | string): void => {
    const decoded = this.stderrDecoder.write(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
    )
    if (decoded.length > 0) this.dispatchHandler(this.stderrHandler, decoded)
  }

  private readonly handleStderrEnd = (): void => {
    const decoded = this.stderrDecoder.end()
    if (decoded.length > 0) this.dispatchHandler(this.stderrHandler, decoded)
  }

  private readonly handleStderrError = (): void => {
    this.stop(new AppServerTransportError(
      'stderr_error',
      'App-server stderr failed',
    ), true)
  }

  private readonly handleStdinError = (): void => {
    this.stop(new AppServerTransportError(
      'stdin_error',
      'App-server stdin failed',
    ), true)
  }

  private readonly handleStdinClose = (): void => {
    this.stop(new AppServerTransportError(
      'stdin_closed',
      'App-server stdin closed',
    ), true)
  }

  private readonly handleChildError = (): void => {
    this.stop(new AppServerTransportError(
      'child_error',
      'App-server child process failed',
    ), true)
  }

  private readonly handleChildExit = (): void => {
    this.stop(new AppServerTransportError(
      'child_exit',
      'App-server child process exited',
    ), false)
  }

  private handleLine(rawLine: Buffer): void {
    const line = rawLine.at(-1) === 0x0d
      ? rawLine.subarray(0, rawLine.length - 1)
      : rawLine
    let value: unknown
    try {
      value = JSON.parse(line.toString('utf8'))
    } catch {
      this.stop(new AppServerTransportError(
        'invalid_json',
        'App-server stdout contained invalid JSON',
      ), true)
      return
    }

    if (!isRecord(value) || !this.hasValidJsonRpcVersion(value)) {
      this.failMalformedEnvelope()
      return
    }

    const hasMethod = hasOwn(value, 'method')
    const hasId = hasOwn(value, 'id')
    const hasResult = hasOwn(value, 'result')
    const hasError = hasOwn(value, 'error')

    if (hasMethod) {
      if (typeof value.method !== 'string'
        || value.method.length === 0
        || hasResult
        || hasError) {
        this.failMalformedEnvelope()
        return
      }

      if (!hasId) {
        this.dispatchNotification(value as AppServerNotification)
        return
      }
      if (!isRequestId(value.id)) {
        this.failMalformedEnvelope()
        return
      }

      const request = value as AppServerRequest
      const responder = this.createResponder(request.id)
      if (!this.serverRequestHandler) {
        void responder.error({
          code: -32601,
          message: 'App-server request is not supported',
        }).catch(() => {
          this.stop(new AppServerTransportError(
            'handler_error',
            'App-server transport could not reject an unhandled request',
          ), true)
        })
        return
      }
      this.dispatchHandler(this.serverRequestHandler, request, responder)
      return
    }

    if (!hasId
      || !isRequestId(value.id)
      || hasOwn(value, 'params')
      || hasResult === hasError) {
      this.failMalformedEnvelope()
      return
    }

    if (hasError && !this.isAppServerError(value.error)) {
      this.failMalformedEnvelope()
      return
    }
    this.resolveResponse(value.id, value)
  }

  private hasValidJsonRpcVersion(value: Record<string, unknown>): boolean {
    return !hasOwn(value, 'jsonrpc') || value.jsonrpc === '2.0'
  }

  private isAppServerError(value: unknown): value is AppServerError {
    return isRecord(value)
      && Number.isSafeInteger(value.code)
      && typeof value.message === 'string'
  }

  private resolveResponse(
    id: AppServerRequestId,
    envelope: Record<string, unknown>,
  ): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timeout)

    if (hasOwn(envelope, 'error')) {
      const error = envelope.error as AppServerError
      pending.reject(new AppServerResponseError(
        id,
        error.code,
        error.message,
        error.data,
      ))
      return
    }
    pending.resolve(envelope.result)
  }

  private createResponder(id: AppServerRequestId): AppServerRequestResponder {
    let responded = false
    const claim = (): AppServerTransportError | undefined => {
      if (responded) {
        return new AppServerTransportError(
          'invalid_argument',
          'App-server request already has a response',
        )
      }
      responded = true
      return undefined
    }

    return Object.freeze({
      result: (value?: unknown) => {
        const error = claim()
        return error
          ? Promise.reject(error)
          : this.sendServerResponse(id, value)
      },
      error: (value: AppServerError) => {
        const error = claim()
        return error
          ? Promise.reject(error)
          : this.sendServerError(id, value)
      },
    })
  }

  private dispatchHandler<TArgs extends unknown[]>(
    handler: ((...args: TArgs) => void | Promise<void>) | undefined,
    ...args: TArgs
  ): void {
    if (!handler || this.terminalError) return
    try {
      void Promise.resolve(handler(...args)).catch(() => {
        this.stop(new AppServerTransportError(
          'handler_error',
          'App-server transport handler failed',
        ), true)
      })
    } catch {
      this.stop(new AppServerTransportError(
        'handler_error',
        'App-server transport handler failed',
      ), true)
    }
  }

  private dispatchNotification(notification: AppServerNotification): void {
    this.dispatchHandler(this.notificationHandler, notification)
    for (const subscriber of [...this.notificationSubscribers]) {
      this.dispatchHandler(subscriber, notification)
    }
  }

  private failMalformedEnvelope(): void {
    this.stop(new AppServerTransportError(
      'malformed_envelope',
      'App-server stdout contained a malformed envelope',
    ), true)
  }

  private rejectPending(id: number, error: Error): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timeout)
    pending.reject(error)
  }

  private enqueue(
    envelope: Record<string, unknown>,
    requestId?: number,
  ): Promise<void> {
    if (this.terminalError) return Promise.reject(this.terminalError)

    let json: string
    try {
      json = JSON.stringify(envelope)
    } catch {
      return Promise.reject(new AppServerTransportError(
        'serialization_error',
        'App-server envelope could not be serialized',
        requestId,
      ))
    }

    if (Buffer.byteLength(json, 'utf8') > this.maxLineBytes) {
      return Promise.reject(new AppServerTransportError(
        'line_too_large',
        'App-server outbound line exceeded the byte limit',
        requestId,
      ))
    }

    return new Promise<void>((resolve, reject) => {
      this.writeQueue.push({
        line: `${json}\n`,
        requestId,
        resolve,
        reject,
      })
      this.pumpWrites()
    })
  }

  private pumpWrites(): void {
    if (this.writeInProgress || this.terminalError) return
    this.writeInProgress = true
    void this.runWritePump()
  }

  private async runWritePump(): Promise<void> {
    try {
      while (!this.terminalError) {
        const queued = this.writeQueue.shift()
        if (!queued) return
        if (queued.requestId !== undefined
          && !this.pending.has(queued.requestId)) {
          queued.resolve()
          continue
        }

        try {
          await this.writeLine(queued.line)
          queued.resolve()
        } catch (error) {
          const transportError = error instanceof AppServerTransportError
            ? error
            : new AppServerTransportError(
              'stdin_error',
              'App-server stdin failed',
              queued.requestId,
            )
          queued.reject(transportError)
          this.stop(transportError, true)
          return
        }
      }
    } finally {
      this.writeInProgress = false
      if (!this.terminalError && this.writeQueue.length > 0) this.pumpWrites()
    }
  }

  private writeLine(line: string): Promise<void> {
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return Promise.reject(new AppServerTransportError(
        'stdin_closed',
        'App-server stdin closed',
      ))
    }

    return new Promise<void>((resolve, reject) => {
      let writeReturned = false
      let callbackDone = false
      let needsDrain = false
      let drainDone = false
      let settled = false

      const cleanup = (): void => {
        this.child.stdin.off('drain', onDrain)
        this.activeWriteAbort = undefined
      }
      const settleError = (error: AppServerTransportError): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const maybeResolve = (): void => {
        if (settled
          || !writeReturned
          || !callbackDone
          || (needsDrain && !drainDone)) return
        settled = true
        cleanup()
        resolve()
      }
      const onDrain = (): void => {
        drainDone = true
        maybeResolve()
      }

      this.activeWriteAbort = settleError
      try {
        const accepted = this.child.stdin.write(line, 'utf8', (error) => {
          if (error) {
            settleError(new AppServerTransportError(
              'stdin_error',
              'App-server stdin failed',
            ))
            return
          }
          callbackDone = true
          maybeResolve()
        })
        needsDrain = !accepted
        drainDone = accepted
        writeReturned = true
        if (needsDrain) this.child.stdin.once('drain', onDrain)
        maybeResolve()
      } catch {
        settleError(new AppServerTransportError(
          'stdin_error',
          'App-server stdin failed',
        ))
      }
    })
  }

  private stop(error: AppServerTransportError, terminateProcess: boolean): void {
    if (this.terminalError) return
    this.terminalError = error
    this.detachProcessListeners()
    this.notificationSubscribers.clear()

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(error)
    }
    this.pending.clear()

    const queuedWrites = this.writeQueue.splice(0)
    for (const queued of queuedWrites) queued.reject(error)
    this.activeWriteAbort?.(error)
    this.stopProcess(terminateProcess)
  }

  private stopProcess(terminateProcess: boolean): void {
    if (this.processStopped) return
    this.processStopped = true
    try {
      if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
        this.child.stdin.end()
      }
    } catch {
      // 终止路径不能覆盖原始 transport 错误。
    }

    if (!terminateProcess || this.child.killed) return
    try {
      this.child.kill()
    } catch {
      // supervisor 只需要看到 transport 的首个终止原因。
    }
  }

  private attachProcessListeners(): void {
    this.child.stdout.on('data', this.handleStdoutData)
    this.child.stdout.on('end', this.handleStdoutEnd)
    this.child.stdout.on('error', this.handleStdoutError)
    this.child.stderr.on('data', this.handleStderrData)
    this.child.stderr.on('end', this.handleStderrEnd)
    this.child.stderr.on('error', this.handleStderrError)
    this.child.stdin.on('error', this.handleStdinError)
    this.child.stdin.on('close', this.handleStdinClose)
    this.child.on('error', this.handleChildError)
    this.child.on('exit', this.handleChildExit)
  }

  private detachProcessListeners(): void {
    this.child.stdout.off('data', this.handleStdoutData)
    this.child.stdout.off('end', this.handleStdoutEnd)
    this.child.stdout.off('error', this.handleStdoutError)
    this.child.stderr.off('data', this.handleStderrData)
    this.child.stderr.off('end', this.handleStderrEnd)
    this.child.stderr.off('error', this.handleStderrError)
    this.child.stdin.off('error', this.handleStdinError)
    this.child.stdin.off('close', this.handleStdinClose)
    this.child.off('error', this.handleChildError)
    this.child.off('exit', this.handleChildExit)
  }
}
