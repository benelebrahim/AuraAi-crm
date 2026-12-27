import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

const AURAAI_URL = (process.env.AURAAI_URL || '').trim().replace(/\/+$/, '')
const AURAAI_API_KEY = (process.env.AURAAI_API_KEY || '').trim()
const ALLOWED_NUMBERS = new Set(
  (process.env.ALLOWED_NUMBERS || '')
    .split(',')
    .map((n) => n.replace(/\D/g, ''))
    .filter(Boolean),
)

if (!AURAAI_URL || !AURAAI_API_KEY) {
  console.error(
    'Missing AURAAI_URL or AURAAI_API_KEY. Copy .env.example to .env and fill both values.',
  )
  process.exit(1)
}

function extractText(message) {
  if (!message) return ''
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ''
  ).trim()
}

async function startBridge() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth')
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr) {
      console.log('\nScan this QR code in WhatsApp -> Linked Devices:\n')
      qrcode.generate(qr, { small: true })
    }
    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut
      console.log(
        `Connection closed (status ${statusCode}). Reconnecting: ${shouldReconnect}`,
      )
      if (shouldReconnect) {
        setTimeout(() => void startBridge(), 3000)
      } else {
        console.log('Logged out. Delete wa-bridge/auth/ and restart to re-scan QR.')
      }
    } else if (connection === 'open') {
      console.log('WhatsApp bridge connected! Forwarding to:', AURAAI_URL)
      if (ALLOWED_NUMBERS.size > 0) {
        console.log('Test filter active — only replying to:', [...ALLOWED_NUMBERS].join(', '))
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue
      const jid = msg.key.remoteJid || ''
      // Ignore groups, newsletters, and status broadcasts
      if (!jid.endsWith('@s.whatsapp.net')) continue

      const digits = jid.split('@')[0].replace(/\D/g, '')
      if (!digits) continue
      if (ALLOWED_NUMBERS.size > 0 && !ALLOWED_NUMBERS.has(digits)) continue

      const text = extractText(msg.message)
      if (!text) continue

      const from = `+${digits}`
      console.log(`[in] ${from}: ${text}`)

      try {
        await sock.sendPresenceUpdate('composing', jid)

        const res = await fetch(`${AURAAI_URL}/api/v1/bridge/inbound`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${AURAAI_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            name: msg.pushName || undefined,
            text,
            message_id: msg.key.id || undefined,
          }),
        })

        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          console.error(`[bridge error] ${res.status}:`, data)
          continue
        }

        if (data.reply) {
          await sock.sendMessage(jid, { text: data.reply })
          console.log(`[out] ${from}: ${data.reply}`)
        } else if (data.handoff) {
          console.log(`[handoff] ${from}: paused AI for human review`)
        } else if (data.skipped_reason) {
          console.log(`[skip] ${from}: ${data.skipped_reason}`)
        }
      } catch (err) {
        console.error('[bridge error]', err)
      } finally {
        await sock.sendPresenceUpdate('paused', jid).catch(() => {})
      }
    }
  })
}

void startBridge()
