import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT) || 3333
const DEFAULT_URL = (process.env.RADDLIK_URL || 'https://auraai-crm.netlify.app')
  .trim()
  .replace(/\/+$/, '')
const DEFAULT_KEY = (process.env.RADDLIK_API_KEY || '').trim()

const htmlPath = path.join(__dirname, 'index.html')

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    const html = fs.readFileSync(htmlPath, 'utf8')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  if (req.method === 'GET' && req.url === '/raddlik-logo.jpg') {
    const logoPath = path.join(__dirname, 'raddlik-logo.jpg')
    if (fs.existsSync(logoPath)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' })
      res.end(fs.readFileSync(logoPath))
      return
    }
  }

  if (req.method === 'GET' && req.url === '/api/config') {
    sendJson(res, 200, {
      url: DEFAULT_URL,
      hasEnvKey: Boolean(DEFAULT_KEY),
    })
    return
  }

  if (req.method === 'POST' && req.url === '/api/send') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body
    try {
      body = JSON.parse(raw || '{}')
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' })
      return
    }

    let baseUrl = String(body.url || DEFAULT_URL).trim().replace(/\/+$/, '')
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      baseUrl = `https://${baseUrl}`
    }
    const apiKey = String(body.apiKey || DEFAULT_KEY).replace(/\s+/g, '')
    const from = String(body.from || '').trim()
    const name = String(body.name || '').trim()
    const text = String(body.text || '').trim()

    if (!apiKey) {
      sendJson(res, 400, {
        error:
          'Aucune clé API configurée. Créez-en une dans Raddlik → Paramètres → Clés API (scope messages:send) et collez-la dans ⚙️ ou dans demo-chat/.env.',
      })
      return
    }
    if (!from || !text) {
      sendJson(res, 400, { error: 'Le numéro et le message sont requis.' })
      return
    }

    try {
      const upstream = await fetch(`${baseUrl}/api/v1/bridge/inbound`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          name: name || undefined,
          text,
          message_id: `demo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      })
      const data = await upstream.json().catch(() => ({}))
      sendJson(res, upstream.status, data)
    } catch (err) {
      const cause =
        err && typeof err === 'object' && 'cause' in err && err.cause
          ? err.cause.message || err.cause.code || String(err.cause)
          : ''
      const msg = err instanceof Error ? err.message : String(err)
      sendJson(res, 502, {
        error: `Impossible de joindre ${baseUrl} (${cause ? `${msg}: ${cause}` : msg})`,
      })
    }
    return
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('Not found')
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Raddlik WhatsApp Demo Chat running at: http://localhost:${PORT}`)
  console.log(`  Target Raddlik URL: ${DEFAULT_URL}`)
  console.log(
    `  API key from .env: ${DEFAULT_KEY ? 'loaded' : 'not set (paste in the ⚙️ drawer)'}\n`,
  )
})
