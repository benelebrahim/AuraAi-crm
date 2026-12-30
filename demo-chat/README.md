# Raddlik Local WhatsApp Demo Chat

Zero-dependency, zero-ban-risk WhatsApp-style chat simulator running on `http://localhost:3333` for testing and demos in Morocco.

Tagline: **Kayradd lik 3la WhatsApp 24/7** — AI auto-reply & automation pour les entreprises marocaines.

Every message goes directly to your live **Raddlik** endpoint (`POST /api/v1/bridge/inbound`), saves the contact & thread in **Boîte de réception**, and replies using your real **Gemini** config & handoff rules — **without touching WhatsApp.**

## Quick Start

1. In Raddlik → **Paramètres → Clés API**, create an API key with the **`messages:send`** scope (`wacrm_live_...`).
2. Start the demo server:
   ```powershell
   cd <path-to-raddlik-crm>\demo-chat
   npm start
   ```
3. Open **http://localhost:3333** in your browser.
4. Click **⚙️** to paste your `wacrm_live_...` key (or copy `.env.example` to `.env` and put it in `RADDLIK_API_KEY`).
5. Click one of the quick-test chips or type any message as a patient!
