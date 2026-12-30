import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingInfo } from './types'

const MOROCCO_TZ = 'Africa/Casablanca'

/**
 * Format when the patient confirmed the appointment in French (Morocco time).
 * Example: "dimanche 27 décembre 2026 à 15:35"
 */
export function formatBookingTimestamp(
  date: Date = new Date(),
  timeZone: string = MOROCCO_TZ,
): string {
  const dayPart = new Intl.DateTimeFormat('fr-FR', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date)
  const timePart = new Intl.DateTimeFormat('fr-FR', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
  return `${dayPart} à ${timePart}`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Record a confirmed RDV in Raddlik's in-app `notifications` table and,
 * when `RESEND_API_KEY` + `CLINIC_NOTIFICATION_EMAIL` are configured,
 * send a formatted French email alert to the clinic via Resend.
 *
 * Best-effort: never throws so a notification/email issue cannot break
 * the patient's WhatsApp reply.
 */
export async function recordBookingNotification(args: {
  db: SupabaseClient
  accountId: string
  ownerUserId: string
  conversationId: string
  contactId: string
  phone: string | null
  booking: BookingInfo
}): Promise<BookingInfo> {
  const {
    db,
    accountId,
    ownerUserId,
    conversationId,
    contactId,
    phone,
    booking,
  } = args

  const now = new Date()
  const bookedAt = now.toISOString()
  const bookedAtLabel = formatBookingTimestamp(now)
  const enriched: BookingInfo = { ...booking, bookedAt }

  const slotLabel = [booking.date, booking.time].filter(Boolean).join(' à ')
  const title = `Nouveau RDV — ${booking.patient}`
  const bodyParts = [
    `Service : ${booking.service}`,
    slotLabel ? `Créneau : ${slotLabel}` : null,
    phone ? `Tél : ${phone}` : null,
    `Pris le : ${bookedAtLabel}`,
    booking.notes ? `Notes : ${booking.notes}` : null,
  ].filter(Boolean)
  const body = bodyParts.join(' · ')

  try {
    const { error } = await db.from('notifications').insert({
      account_id: accountId,
      user_id: ownerUserId,
      type: 'conversation_assigned',
      conversation_id: conversationId,
      contact_id: contactId,
      actor_user_id: null,
      title,
      body,
    })
    if (error) {
      console.error('[ai booking] notification insert failed:', error)
    }
  } catch (err) {
    console.error('[ai booking] notification insert threw:', err)
  }

  await sendBookingEmail({
    booking: enriched,
    bookedAtLabel,
    phone,
    slotLabel,
  })

  return enriched
}

async function sendBookingEmail(args: {
  booking: BookingInfo
  bookedAtLabel: string
  phone: string | null
  slotLabel: string
}): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const toRaw = process.env.CLINIC_NOTIFICATION_EMAIL?.trim()
  if (!apiKey || !toRaw) return

  const to = toRaw
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean)
  if (to.length === 0) return

  const from =
    process.env.RESEND_FROM_EMAIL?.trim() || 'Raddlik <onboarding@resend.dev>'
  const siteUrl = (
    process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://auraai-crm.netlify.app'
  ).replace(/\/+$/, '')

  const { booking, bookedAtLabel, phone, slotLabel } = args
  const subject = `Nouveau RDV : ${booking.patient} — ${slotLabel || booking.service}`

  const rows = [
    ['Patient', booking.patient],
    ['Téléphone', phone || 'Non renseigné'],
    ['Service / Motif', booking.service],
    ['Date & heure du RDV', slotLabel || 'À confirmer'],
    ['Pris le', bookedAtLabel],
    ...(booking.notes ? [['Notes', booking.notes]] : []),
  ]

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#111827;">Nouveau rendez-vous confirmé</h2>
      <p style="margin:0 0 20px;color:#6b7280;font-size:14px;">
        L'assistant Raddlik vient de confirmer un nouveau rendez-vous sur WhatsApp.
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        ${rows
          .map(
            ([label, value]) => `
          <tr>
            <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;color:#6b7280;width:42%;">${escapeHtml(label)}</td>
            <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;color:#111827;font-weight:600;">${escapeHtml(value)}</td>
          </tr>`,
          )
          .join('')}
      </table>
      <div style="margin-top:24px;">
        <a href="${escapeHtml(siteUrl)}/inbox" style="display:inline-block;padding:10px 18px;background:#7c3aed;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">
          Ouvrir dans Boîte de réception
        </a>
      </div>
    </div>
  `.trim()

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to, subject, html }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.error(`[ai booking] Resend failed (${res.status}):`, errText)
    }
  } catch (err) {
    console.error('[ai booking] Resend email error:', err)
  }
}
