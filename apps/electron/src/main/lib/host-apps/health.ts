import http from 'node:http'
import https from 'node:https'

export interface HostAppHttpHealthResult {
  ok: boolean
  statusCode?: number
  error?: string
}

export async function checkHttpHealth(url: string, timeoutMs: number): Promise<HostAppHttpHealthResult> {
  return await new Promise((resolve) => {
    const parsedUrl = new URL(url)
    const client = parsedUrl.protocol === 'https:' ? https : http
    const request = client.get(parsedUrl, { timeout: timeoutMs }, (response) => {
      response.resume()
      resolve({
        ok: response.statusCode != null && response.statusCode >= 200 && response.statusCode < 400,
        statusCode: response.statusCode,
      })
    })

    request.on('timeout', () => {
      request.destroy()
      resolve({ ok: false, error: '健康检查超时' })
    })

    request.on('error', (error) => {
      resolve({ ok: false, error: error.message })
    })
  })
}
