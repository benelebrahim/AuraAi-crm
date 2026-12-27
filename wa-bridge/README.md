# AuraAI Baileys WhatsApp Bridge (Testing Alternative)

Unofficial WhatsApp Web bridge using **Baileys** so you can test **AuraAI** live on WhatsApp without a Meta WABA.

> **Warning (ToS & Ban Risk):** Baileys is an unofficial WhatsApp Web client. Using automated replies via unofficial libraries violates WhatsApp's Terms of Service and can result in temporary or permanent bans. **Use a secondary/test phone number** for testing, keep `ALLOWED_NUMBERS` set to your test contact, and migrate to the official Meta WhatsApp Cloud API (`Paramètres → WhatsApp`) for production clinics.

## Quick Start (Local PC)

1. In AuraAI → **Paramètres → Clés API**, create a new API key with the **`messages:send`** scope and copy it (`wacrm_live_...`).
2. Inside `wa-bridge/`:
   ```bash
   npm install
   cp .env.example .env
   ```
3. Edit `.env` with your `AURAAI_URL` (`https://auraai-crm.netlify.app`), `AURAAI_API_KEY`, and optionally `ALLOWED_NUMBERS=2126XXXXXXXX` (your personal number so it only replies to you during testing).
4. Start the bridge:
   ```bash
   npm start
   ```
5. Scan the QR code shown in your terminal with **WhatsApp → Linked Devices** (using a dedicated/test phone number).
6. Send a message from your other phone to that linked number! Messages and AI replies appear live inside **AuraAI → Boîte de réception**.

## Hosting 24/7
Netlify is serverless and cannot hold a persistent WhatsApp Web WebSocket connection. To keep this bridge online 24/7, deploy only the `wa-bridge/` folder to a persistent Node.js host with a volume for `./auth/`:
- **Railway** (attach a persistent volume mounted at `/app/auth`)
- **Render** (Background Worker with persistent disk)
- **Fly.io** (small VM with persistent volume)
- **VPS** (Docker / PM2)
