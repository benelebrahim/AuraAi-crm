import { NextResponse } from 'next/server'
import { requireApiKey } from '@/lib/auth/api-context'
import { toApiErrorResponse } from '@/lib/api/v1/respond'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils'
import { resolveAuditUserId } from '@/lib/api/v1/contacts'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateReply } from '@/lib/ai/generate'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { buildHandoffSummary } from '@/lib/ai/handoff'
import { logAiUsage } from '@/lib/ai/usage'
import { latestUserMessage } from '@/lib/ai/query'
import {
  formatBookingTimestamp,
  recordBookingNotification,
} from '@/lib/ai/booking'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * POST /api/v1/bridge/inbound
 *
 * Companion endpoint for unofficial WhatsApp Web bridges (e.g. Baileys
 * in `wa-bridge/`) when testing or running AuraAI without an official
 * Meta WABA. Keeps `/api/whatsapp/*` and the Meta settings page intact.
 *
 * Auth: existing AuraAI public API key (`Authorization: Bearer wacrm_live_...`)
 *       with the `messages:send` scope (create in Paramètres → Clés API).
 *
 * Body: { from: string, text: string, name?: string, message_id?: string }
 * Returns: { ok: true, conversation_id, contact_id, reply: string | null, handoff: boolean, skipped_reason?: string }
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send')
    const { supabase: db, accountId } = ctx

    const body = (await request.json().catch(() => null)) as {
      from?: unknown
      text?: unknown
      name?: unknown
      message_id?: unknown
    } | null

    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const rawFrom = typeof body.from === 'string' ? body.from.trim() : ''
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    const name =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : null
    const externalMessageId =
      typeof body.message_id === 'string' && body.message_id.trim()
        ? body.message_id.trim()
        : `bridge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    if (!rawFrom || !text) {
      return NextResponse.json(
        { error: "'from' and 'text' are required strings" },
        { status: 400 },
      )
    }

    const normalizedFrom = rawFrom.startsWith('+')
      ? rawFrom
      : `+${rawFrom.replace(/^\+/, '')}`
    const phone = parseInternationalPhone(normalizedFrom)
    if (!phone) {
      return NextResponse.json(
        {
          error:
            "'from' must be a valid international phone number (e.g. +212612345678)",
        },
        { status: 400 },
      )
    }

    const ownerUserId = await resolveAuditUserId(db, accountId)

    // 1. Find or create contact (same dedupe logic as official webhook)
    let contactId: string
    const existingContact = await findExistingContact(db, accountId, phone)
    if (existingContact) {
      contactId = existingContact.id
    } else {
      const { data: created, error: createErr } = await db
        .from('contacts')
        .insert({
          account_id: accountId,
          user_id: ownerUserId,
          phone,
          name: name || phone,
        })
        .select('id')
        .single()

      if (createErr || !created) {
        if (isUniqueViolation(createErr)) {
          const raced = await findExistingContact(db, accountId, phone)
          if (!raced) {
            return NextResponse.json(
              { error: 'Failed to resolve contact' },
              { status: 500 },
            )
          }
          contactId = raced.id
        } else {
          console.error('[bridge/inbound] contact create error:', createErr)
          return NextResponse.json(
            { error: 'Failed to create contact' },
            { status: 500 },
          )
        }
      } else {
        contactId = created.id
      }
    }

    // 2. Find or create conversation for (accountId, contactId)
    let conversationId: string
    const { data: existingConvs, error: convFindErr } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: true })
      .limit(1)

    if (convFindErr) {
      console.error('[bridge/inbound] conversation lookup error:', convFindErr)
      return NextResponse.json(
        { error: 'Failed to resolve conversation' },
        { status: 500 },
      )
    }

    if (existingConvs && existingConvs.length > 0) {
      conversationId = existingConvs[0].id
    } else {
      const { data: newConv, error: convErr } = await db
        .from('conversations')
        .insert({
          account_id: accountId,
          user_id: ownerUserId,
          contact_id: contactId,
        })
        .select('id')
        .single()

      if (convErr || !newConv) {
        if (isUniqueViolation(convErr)) {
          const { data: raced } = await db
            .from('conversations')
            .select('id')
            .eq('account_id', accountId)
            .eq('contact_id', contactId)
            .order('created_at', { ascending: true })
            .limit(1)
          if (!raced || raced.length === 0) {
            return NextResponse.json(
              { error: 'Failed to resolve conversation' },
              { status: 500 },
            )
          }
          conversationId = raced[0].id
        } else {
          console.error('[bridge/inbound] conversation create error:', convErr)
          return NextResponse.json(
            { error: 'Failed to create conversation' },
            { status: 500 },
          )
        }
      } else {
        conversationId = newConv.id
      }
    }

    // 3. Persist inbound customer message (idempotent on external message_id)
    const { data: duplicateMsg } = await db
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('message_id', externalMessageId)
      .maybeSingle()

    if (duplicateMsg) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'duplicate_message',
      })
    }

    const nowIso = new Date().toISOString()
    const { error: msgErr } = await db.from('messages').insert({
      conversation_id: conversationId,
      message_id: externalMessageId,
      sender_type: 'customer',
      content_type: 'text',
      content_text: text,
      status: 'delivered',
      created_at: nowIso,
    })

    if (msgErr) {
      console.error('[bridge/inbound] inbound message insert error:', msgErr)
      return NextResponse.json(
        { error: 'Failed to store inbound message' },
        { status: 500 },
      )
    }

    await db
      .from('conversations')
      .update({
        last_message_text: text,
        last_message_at: nowIso,
        status: 'open',
      })
      .eq('id', conversationId)

    // 4. Run AuraAI auto-reply pipeline (same gates as src/lib/ai/auto-reply.ts)
    const config = await loadAiConfig(accountId)
    if (!config || !config.autoReplyEnabled) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'autoreply_disabled',
      })
    }

    const { data: conv } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()

    if (!conv || conv.assigned_agent_id || conv.ai_autoreply_disabled) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'conversation_paused_or_assigned',
      })
    }

    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'reply_cap_reached',
      })
    }

    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'rate_limited',
      })
    }

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'empty_context',
      })
    }

    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
    })

    const {
      text: replyText,
      handoff,
      usage,
      booking,
    } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (handoff || !replyText) {
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      await db
        .from('conversations')
        .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
        .eq('id', conversationId)

      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .is('assigned_agent_id', null)
      }

      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: true,
      })
    }

    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      console.error('[bridge/inbound] claim_ai_reply_slot failed:', claimErr)
      return NextResponse.json(
        { error: 'Failed to claim AI reply slot' },
        { status: 500 },
      )
    }
    if (claimed !== true) {
      return NextResponse.json({
        ok: true,
        conversation_id: conversationId,
        contact_id: contactId,
        reply: null,
        handoff: false,
        skipped_reason: 'reply_cap_reached',
      })
    }

    // 5. Persist outbound AI reply so it shows up in AuraAI Inbox
    const replyIso = new Date().toISOString()
    const { error: replyInsertErr } = await db.from('messages').insert({
      conversation_id: conversationId,
      message_id: `bridge-reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sender_type: 'bot',
      content_type: 'text',
      content_text: replyText,
      status: 'sent',
      ai_generated: true,
      created_at: replyIso,
    })
    if (replyInsertErr) {
      console.error('[bridge/inbound] reply message insert error:', replyInsertErr)
    }

    await db
      .from('conversations')
      .update({
        last_message_text: replyText,
        last_message_at: replyIso,
      })
      .eq('id', conversationId)

    let savedBooking = null
    let bookedAtLabel: string | null = null
    if (booking) {
      savedBooking = await recordBookingNotification({
        db,
        accountId,
        ownerUserId,
        conversationId,
        contactId,
        phone,
        booking,
      })
      bookedAtLabel = formatBookingTimestamp(
        new Date(savedBooking.bookedAt ?? Date.now()),
      )
    }

    return NextResponse.json({
      ok: true,
      conversation_id: conversationId,
      contact_id: contactId,
      reply: replyText,
      handoff: false,
      ...(savedBooking ? { booking: savedBooking, booked_at_label: bookedAtLabel } : {}),
    })
  } catch (err) {
    return toApiErrorResponse(err)
  }
}
