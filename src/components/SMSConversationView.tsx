import React, { useState, useEffect, useRef } from 'react';
import { Lead, SMSMessage, SMSType, SophiaReplyAnalysis } from '../types';
import {
  getLeadSMSHistory,
  messageMatchesLead,
  receiveInboundSMS,
  sendOutboundSMS,
  markLeadSMSAsRead,
  checkSMSEligibility,
  validateAndNormalizePhone,
  subscribeSharedSmsPoller,
  generateSmsIdempotencyKey,
  isSmsFailureStatus,
} from '../services/messagingService';
import { generateSMSReply } from '../services/geminiService';
import { SMSHistoryModal } from './SMSHistoryModal';
import { QueueStatusChip } from './a11y';
import { describeQueueStatus } from '../lib/queueStatus.js';
import { SMSMediaAttachments } from './SMSMediaAttachments';
import { formatMmsPreviewText } from '../utils/smsMedia';
import {
  MessageSquare,
  Send,
  Sparkles,
  ShieldAlert,
  AlertCircle,
  History,
  CheckCheck,
  Check,
  Phone,
  RefreshCw,
  Edit3,
  Bot,
  User,
  FlaskConical,
  Copy,
} from 'lucide-react';

const CONFIRMATION_PATTERNS = [
  /^yes\b/i,
  /^yes[,]?\s*please\b/i,
  /^yep\b/i,
  /^yeah\b/i,
  /^yup\b/i,
  /^correct\b/i,
  /^sure\b/i,
  /^sure\s+thing\b/i,
  /^it is\b/i,
  /^that'?s\s+(me|us|correct|right)\b/i,
  /^this is\b/i,
  /^speaking\b/i,
  /^(i am|we are)\b/i,
  /^sounds\s+(good|great)\b/i,
  /^sounds\s+like\s+a\s+plan\b/i,
  /^that\s+works\b/i,
  /^works\s+for\s+me\b/i,
  /^of\s+course\b/i,
  /^absolutely\b/i,
  /^definitely\b/i,
  /^for\s+sure\b/i,
  /^you\s+got\s+it\b/i,
  /^go\s+ahead\b/i,
  /^(ok|okay)\b/i,
  /^(alright|all\s+right)\b/i,
  /^(hi|hey|hello)\b.{0,12}\b(yes|yes please|yeah|yep|yup|speaking|this is|sounds good|sounds like a plan|that works|sure thing|sure)\b/i,
];

function isConfirmationReply(text: string): boolean {
  const normalized = text.trim().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!normalized) return false;
  return CONFIRMATION_PATTERNS.some((p) => p.test(normalized));
}

interface SMSConversationViewProps {
  lead: Lead;
  messages?: SMSMessage[];
  unreadSmsCount?: number;
  onOpenComposer: (prefillContent?: string, stepType?: SMSType) => void;
  onMessageChange?: () => void;
}

export const SMSConversationView: React.FC<SMSConversationViewProps> = ({
  lead,
  messages: propMessages,
  unreadSmsCount = 0,
  onOpenComposer,
  onMessageChange,
}) => {
  const [messages, setMessages] = useState<SMSMessage[]>([]);
  const unreadSmsCountRef = useRef<number>(unreadSmsCount);
  unreadSmsCountRef.current = unreadSmsCount;

  useEffect(() => {
    let cancelled = false;
    async function fetchMessagesAndClearUnread() {
      const loaded = await getLeadSMSHistory(lead, true);
      if (cancelled) return;
      setMessages(loaded);

      const hasUnread = loaded.some((m) => m.direction === 'INBOUND' && m.is_read === false);

      if (hasUnread || unreadSmsCountRef.current > 0) {
        const res = await markLeadSMSAsRead(
          lead.lead_id,
          undefined,
          lead.phone_e164 || lead.phone
        );
        if (!cancelled && res.success) {
          unreadSmsCountRef.current = 0;
          const nowIso = new Date().toISOString();
          setMessages((prev) =>
            prev.map((m) =>
              m.direction === 'INBOUND'
                ? { ...m, is_read: true, read_at: m.read_at || nowIso }
                : m
            )
          );
          onMessageChange?.();
        }
      }
    }
    fetchMessagesAndClearUnread();
    const unsubscribe = subscribeSharedSmsPoller(
      () => {
        void fetchMessagesAndClearUnread();
      },
      { syncMessages: true, immediate: false }
    );
    const onExternalUpdate = () => {
      void fetchMessagesAndClearUnread();
    };
    window.addEventListener('sms-messages-updated', onExternalUpdate);
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('sms-messages-updated', onExternalUpdate);
    };
  }, [lead.lead_id, lead.phone_e164, lead.phone]);

  // If a new unread SMS arrives for the currently open conversation, mark it read immediately
  useEffect(() => {
    if (unreadSmsCount > 0) {
      markLeadSMSAsRead(lead.lead_id, undefined, lead.phone_e164 || lead.phone).catch(() => {});
    }
  }, [unreadSmsCount, lead.lead_id, lead.phone_e164, lead.phone]);
  const [replyInput, setReplyInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isSimulating, setIsSimulating] = useState(false);
  const [showSimulateDrawer, setShowSimulateDrawer] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [simText, setSimText] = useState('');
  const [aiReplyTarget, setAiReplyTarget] = useState<SMSMessage | null>(null);
  const [aiReplyContent, setAiReplyContent] = useState('');
  const [aiReplyLoading, setAiReplyLoading] = useState(false);
  const [aiReplyError, setAiReplyError] = useState<string | null>(null);
  const [aiReplyCopied, setAiReplyCopied] = useState(false);
  const aiReplyRequestIdRef = useRef(0);
  const inlineIdempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    aiReplyRequestIdRef.current += 1;
    inlineIdempotencyKeyRef.current = null;
    setAiReplyTarget(null);
    setAiReplyContent('');
    setAiReplyError(null);
    setAiReplyLoading(false);
    setAiReplyCopied(false);
    setShowHistoryModal(false);
    setSendError(null);
  }, [lead.lead_id]);

  useEffect(() => {
    inlineIdempotencyKeyRef.current = null;
  }, [replyInput]);

  const phoneVal = validateAndNormalizePhone(lead.phone);
  const eligibility = checkSMSEligibility(lead, phoneVal);
  const isUnlinked = Boolean(!lead.id && String(lead.lead_id || '').startsWith('unlinked:'));

  async function generateAIReply(inboundMsg: SMSMessage) {
    const requestId = ++aiReplyRequestIdRef.current;
    setAiReplyTarget(inboundMsg);
    setAiReplyContent('');
    setAiReplyError(null);
    setAiReplyLoading(true);

    try {
      // Ensure we have full server + local history even if user clicked before initial sync completed
      const freshHistory =
        messages.length <= 1 ? await getLeadSMSHistory(lead, true).catch(() => messages) : messages;
      if (aiReplyRequestIdRef.current !== requestId) return;

      const combinedByKey = new Map<string, SMSMessage>();
      const contentKeyToPrimary = new Map<string, string>();
      const getMsgTimestamp = (m: SMSMessage) =>
        new Date(m.sent_at || m.received_at || m.created_at || 0).getTime();

      const addMessages = (list?: SMSMessage[]) => {
        if (!Array.isArray(list)) return;
        for (const m of list) {
          if (!messageMatchesLead(m, lead)) continue;
          const ts = getMsgTimestamp(m);
          const trimmed = String(m.content || '').trim();
          const primaryKey =
            typeof m.db_id === 'number'
              ? `db:${m.db_id}`
              : m.provider_message_id
              ? `pid:${m.provider_message_id}`
              : m.sms_id
              ? `sid:${m.sms_id}`
              : `txt:${m.direction}:${ts}:${trimmed}`;
          const contentBucket =
            trimmed && Number.isFinite(ts) && ts > 0
              ? `${m.direction}:${Math.floor(ts / 120000)}:${trimmed}`
              : null;

          const matchedKey = combinedByKey.has(primaryKey)
            ? primaryKey
            : contentBucket && contentKeyToPrimary.has(contentBucket)
            ? contentKeyToPrimary.get(contentBucket)!
            : primaryKey;

          const existing = combinedByKey.get(matchedKey);
          combinedByKey.set(matchedKey, existing ? { ...existing, ...m } : m);
          if (contentBucket) contentKeyToPrimary.set(contentBucket, matchedKey);
        }
      };

      addMessages(propMessages);
      addMessages(freshHistory);
      addMessages([inboundMsg]);

      const sortedThread = Array.from(combinedByKey.values()).sort((a, b) => {
        const diff = getMsgTimestamp(a) - getMsgTimestamp(b);
        if (diff !== 0) return diff;
        return (Number(a.db_id) || 0) - (Number(b.db_id) || 0);
      });

      const targetIndex = sortedThread.findIndex((m) => {
        if (typeof inboundMsg.db_id === 'number' && m.db_id === inboundMsg.db_id) return true;
        if (inboundMsg.provider_message_id && m.provider_message_id === inboundMsg.provider_message_id) return true;
        if (inboundMsg.sms_id && m.sms_id === inboundMsg.sms_id) return true;
        return (
          m.direction === inboundMsg.direction &&
          getMsgTimestamp(m) === getMsgTimestamp(inboundMsg) &&
          String(m.content || '').trim() === String(inboundMsg.content || '').trim()
        );
      });

      const threadUpToTarget =
        targetIndex >= 0 ? sortedThread.slice(0, targetIndex + 1) : sortedThread;

      const formatMessageForPrompt = (m: SMSMessage): string => {
        const text = String(m.content || '').trim();
        const mediaPreview =
          m.media_urls && m.media_urls.length > 0
            ? formatMmsPreviewText('', m.media_urls)
            : '';
        if (text && mediaPreview) return `${text} (${mediaPreview})`;
        return text || mediaPreview;
      };

      const structuredHistory = threadUpToTarget
        .filter((m) => !(m.direction === 'OUTBOUND' && isSmsFailureStatus(m.status)))
        .map((m) => ({
          direction: m.direction,
          content: formatMessageForPrompt(m),
          created_at: m.sent_at || m.received_at || m.created_at,
          status: m.status,
        }))
        .filter((m) => Boolean(m.content));

      const targetInboundContent = formatMessageForPrompt(inboundMsg);
      const targetTsIso = inboundMsg.received_at || inboundMsg.sent_at || inboundMsg.created_at;

      const reply = await generateSMSReply({
        businessName: lead.business_name,
        city: lead.city,
        niche: lead.niche,
        recommendedService: lead.recommended_service,
        leadId: lead.lead_id,
        phone: lead.phone_e164 || lead.phone,
        targetTimestamp: targetTsIso,
        conversationHistory: structuredHistory,
        inboundMessage: targetInboundContent,
      });
      if (aiReplyRequestIdRef.current !== requestId) return;
      setAiReplyContent(reply);
    } catch (err: any) {
      if (aiReplyRequestIdRef.current !== requestId) return;
      console.error('AI reply error:', err);
      const errMsg = err?.message ? String(err.message) : '';
      setAiReplyError(
        errMsg && errMsg !== 'Failed to generate reply.'
          ? errMsg
          : 'Failed to generate reply. Try again.'
      );
    } finally {
      if (aiReplyRequestIdRef.current === requestId) {
        setAiReplyLoading(false);
      }
    }
  }

  async function refresh() {
    setMessages(await getLeadSMSHistory(lead, true));
    if (onMessageChange) onMessageChange();
  }

  async function handleSendInline() {
    if (!replyInput.trim() || !eligibility.canSend || isSending) return;

    setIsSending(true);
    setSendError(null);
    if (!inlineIdempotencyKeyRef.current) {
      inlineIdempotencyKeyRef.current = generateSmsIdempotencyKey(`thread_${lead.lead_id}`);
    }
    try {
      await sendOutboundSMS({
        lead,
        content: replyInput.trim(),
        smsType: 'Follow-Up',
        personalizationLevel: 'High',
        idempotencyKey: inlineIdempotencyKeyRef.current,
        allowResend: true,
      });
      inlineIdempotencyKeyRef.current = null;
      setReplyInput('');
      await refresh();
    } catch (e: any) {
      console.error('Inline SMS send error', e);
      if (e?.httpStatus && e.httpStatus >= 400 && e.httpStatus < 500 && e.httpStatus !== 429) {
        inlineIdempotencyKeyRef.current = null;
      }
      setSendError(e?.message || 'Failed to send SMS');
      await refresh().catch(() => {});
    } finally {
      setIsSending(false);
    }
  }

  async function handleSendSuggested(suggestedText: string) {
    if (!eligibility.canSend || isSending) return;
    setIsSending(true);
    setSendError(null);
    try {
      await sendOutboundSMS({
        lead,
        content: suggestedText,
        smsType: 'Follow-Up',
        personalizationLevel: 'High',
        idempotencyKey: generateSmsIdempotencyKey(`suggest_${lead.lead_id}`),
        allowResend: true,
      });
      await refresh();
    } catch (e: any) {
      console.error('Failed to send suggested reply', e);
      setSendError(e?.message || 'Failed to send SMS');
      await refresh().catch(() => {});
    } finally {
      setIsSending(false);
    }
  }

  async function handleSimulateReply(customContent?: string) {
    const textToSimulate = customContent || simText;
    if (!textToSimulate.trim()) return;

    setIsSimulating(true);
    try {
      await receiveInboundSMS({
        leadId: lead.lead_id,
        content: textToSimulate.trim(),
        fromNumber: phoneVal.e164 || phoneVal.display,
      });
      setSimText('');
      setShowSimulateDrawer(false);
      refresh();
    } catch (e) {
      console.error('Simulation error', e);
    } finally {
      setIsSimulating(false);
    }
  }

  const getIntentColor = (intent?: string) => {
    switch (intent) {
      case 'Interested':
        return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
      case 'Pricing':
        return 'bg-purple-500/20 text-purple-300 border-purple-500/40';
      case 'Meeting Request':
        return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
      case 'Opt-Out':
        return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
      case 'Not Interested':
        return 'bg-slate-700/50 text-slate-300 border-slate-600';
      case 'Question':
      case 'Information Request':
        return 'bg-sky-500/20 text-sky-300 border-sky-500/40';
      default:
        return 'bg-blue-500/20 text-blue-300 border-blue-500/40';
    }
  };

  return (
    <section aria-label="SMS conversation" className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden flex flex-col h-[72dvh] sm:h-[560px]">
      {/* Thread Header */}
      <div className="p-3.5 border-b border-slate-800 bg-slate-950/70 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-sky-500/20 border border-sky-500/30 flex items-center justify-center shrink-0">
            <MessageSquare className="w-4 h-4 text-sky-400" />
          </div>
          <div className="truncate">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-bold text-xs text-white truncate">
                {lead.business_name}
              </span>
              {isUnlinked && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  Unknown Number
                </span>
              )}
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                  eligibility.status === 'ALLOWED'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : eligibility.canSend
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'bg-rose-500/20 text-rose-300'
                }`}
              >
                {eligibility.status}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <Phone className="w-3 h-3 text-slate-500" />
              <span>{phoneVal.valid ? phoneVal.display : 'No verified phone'}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* SMS History Modal Trigger */}
          <button
            id="open-sms-history-btn"
            type="button"
            onClick={() => setShowHistoryModal(true)}
            className="min-h-[44px] sm:min-h-0 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1.5 transition-colors border border-slate-700/80"
            title="View full chronological SMS history for this lead"
          >
            <History className="w-3.5 h-3.5 text-sky-400" />
            <span>SMS History</span>
            {messages.length > 0 && (
              <span className="px-1.5 py-0.2 rounded bg-slate-900 text-sky-300 text-[10px] font-mono">
                {messages.length}
              </span>
            )}
          </button>

          {/* Quick Simulate Reply Trigger */}
          <button
            id="toggle-simulate-reply-btn"
            onClick={() => setShowSimulateDrawer(!showSimulateDrawer)}
            className="min-h-[44px] sm:min-h-0 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-medium flex items-center gap-1.5 transition-colors border border-slate-700/60"
            title="Simulate an inbound reply from the prospect for testing"
          >
            <FlaskConical className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden sm:inline">Simulate Reply</span>
          </button>

          <button
            id="open-sms-composer-from-thread"
            onClick={() => onOpenComposer()}
            disabled={!eligibility.canSend}
            className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Compose SMS</span>
          </button>
        </div>
      </div>

      {/* Interactive Simulation Drawer */}
      {showSimulateDrawer && (
        <div className="p-3 bg-slate-950 border-b border-slate-800 animate-fadeIn space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="font-semibold text-slate-200 flex items-center gap-1.5">
              <FlaskConical className="w-3.5 h-3.5 text-amber-400" />
              Simulate Inbound SMS from {lead.business_name}:
            </span>
            <span className="text-[10px] text-slate-500">
              Tests intent classification & opt-out rules
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              onClick={() => handleSimulateReply('Sure, what did you guys find? Send it over.')}
              disabled={isSimulating}
              className="px-2 py-1 rounded bg-emerald-950/40 hover:bg-emerald-900/60 border border-emerald-500/30 text-emerald-300 text-[11px] transition-colors"
            >
              "Sure, send it over" (Interested)
            </button>
            <button
              onClick={() => handleSimulateReply('How much does this typically cost per month?')}
              disabled={isSimulating}
              className="px-2 py-1 rounded bg-purple-950/40 hover:bg-purple-900/60 border border-purple-500/30 text-purple-300 text-[11px] transition-colors"
            >
              "How much does this cost?" (Pricing)
            </button>
            <button
              onClick={() => handleSimulateReply('Can you call me tomorrow morning at 10am?')}
              disabled={isSimulating}
              className="px-2 py-1 rounded bg-amber-950/40 hover:bg-amber-900/60 border border-amber-500/30 text-amber-300 text-[11px] transition-colors"
            >
              "Call me tomorrow" (Meeting)
            </button>
            <button
              onClick={() => handleSimulateReply('STOP')}
              disabled={isSimulating}
              className="px-2 py-1 rounded bg-rose-950/40 hover:bg-rose-900/60 border border-rose-500/30 text-rose-300 text-[11px] font-bold transition-colors"
            >
              "STOP" (Opt-Out)
            </button>
            <button
              onClick={() => handleSimulateReply('Not interested at this time, thank you.')}
              disabled={isSimulating}
              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 text-[11px] transition-colors"
            >
              "Not interested" (Decline)
            </button>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <input
              type="text"
              placeholder="Or type a custom prospect reply..."
              value={simText}
              onChange={(e) => setSimText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSimulateReply();
              }}
              className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-amber-400"
             aria-label="Or type a custom prospect reply"/>
            <button
              onClick={() => handleSimulateReply()}
              disabled={!simText.trim() || isSimulating}
              className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1 transition-colors disabled:opacity-50"
            >
              {isSimulating ? <RefreshCw className="w-3 h-3 animate-spin" /> : 'Receive'}
            </button>
          </div>
        </div>
      )}

      {/* Messages List Area */}
      <div role="log" aria-label="Messages" aria-live="polite" className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-4">
        {messages.length === 0 ? (
          <div role="status" className="h-full flex flex-col items-center justify-center text-center p-6 text-slate-400">
            <div className="w-12 h-12 rounded-full bg-slate-800/80 flex items-center justify-center mb-3">
              <MessageSquare className="w-6 h-6 text-slate-400" />
            </div>
            <p className="text-sm font-semibold text-slate-300">No SMS conversation yet</p>
            <p className="text-xs text-slate-400 max-w-sm mt-1 mb-4">
              Send an AI-crafted outreach message from Sophia or prepare a follow-up.
            </p>
            {eligibility.canSend ? (
              <button
                onClick={() => onOpenComposer()}
                className="px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Compose First SMS with Sophia</span>
              </button>
            ) : (
              <span className="text-xs text-rose-400 font-medium">
                {eligibility.reason}
              </span>
            )}
          </div>
        ) : (
          messages.map((msg) => {
            const isOutbound = msg.direction === 'OUTBOUND';
            const analysis = msg.reply_analysis;

            return (
              <div
                key={msg.sms_id}
                className={`flex flex-col ${isOutbound ? 'items-end' : 'items-start'}`}
              >
                {/* Sender & Timestamp label */}
                <div className="flex items-center gap-1.5 text-[11px] text-slate-400 mb-1 px-1">
                  {isOutbound ? (
                    <>
                      <Bot className="w-3 h-3 text-sky-400" />
                      <span className="font-semibold text-slate-300">Sophia (MCA)</span>
                    </>
                  ) : (
                    <>
                      <User className="w-3 h-3 text-emerald-400" />
                      <span className="font-semibold text-slate-300">
                        {lead.contact_name || lead.business_name}
                      </span>
                    </>
                  )}
                  <span>•</span>
                  <span>{new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                </div>

                {/* Bubble */}
                <div
                  className={`max-w-[92%] sm:max-w-[85%] rounded-2xl px-4 py-2.5 text-sm sm:text-xs leading-relaxed shadow-md ${
                    isOutbound
                      ? isSmsFailureStatus(msg.status)
                        ? 'bg-rose-950/70 border border-rose-500/50 text-rose-100 rounded-tr-none'
                        : 'bg-sky-600 text-white rounded-tr-none'
                      : msg.opt_out_status
                      ? 'bg-rose-950/60 border border-rose-500/40 text-rose-200 rounded-tl-none'
                      : 'bg-slate-800 text-slate-100 border border-slate-700/60 rounded-tl-none'
                  }`}
                >
                  {msg.media_urls && msg.media_urls.length > 0 && (
                    <SMSMediaAttachments
                      media={msg.media_urls}
                      smsDbId={msg.db_id}
                      variant="bubble"
                      isOutbound={isOutbound}
                    />
                  )}
                  {msg.content && msg.content.trim() ? (
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  ) : (!msg.media_urls || msg.media_urls.length === 0) ? (
                    <p className="italic opacity-65">(Empty message)</p>
                  ) : null}

                  <div className="flex items-center justify-end gap-2 mt-1.5 pt-1 text-[10px] opacity-80">
                    {msg.media_urls && msg.media_urls.length > 0 ? (
                      <span>
                        MMS • {msg.media_urls.length} {msg.media_urls.length === 1 ? 'file' : 'files'}
                      </span>
                    ) : typeof msg.segments_count === 'number' && msg.segments_count > 0 ? (
                      <span>
                        {msg.segments_count} {msg.segments_count === 1 ? 'segment' : 'segments'}
                      </span>
                    ) : null}
                    {isOutbound && (
                      <span className="flex items-center gap-1">
                        {isSmsFailureStatus(msg.status) ? (
                          <>
                            <AlertCircle className="w-3 h-3 text-rose-300" />
                            <span className="text-rose-300 font-semibold">
                              {String(msg.status || '').toUpperCase() === 'TIMEOUT' ? 'Timed Out' : 'Failed'}
                              {msg.error_code ? ` (${msg.error_code})` : ''}
                            </span>
                          </>
                        ) : describeQueueStatus(msg.status).claimsSent ? (
                          <>
                            {String(msg.status || '').toUpperCase() === 'DELIVERED' ? (
                              <CheckCheck className="w-3 h-3 text-sky-200" aria-hidden="true" />
                            ) : (
                              <Check className="w-3 h-3 text-sky-200" aria-hidden="true" />
                            )}
                            <span>{describeQueueStatus(msg.status).label}</span>
                          </>
                        ) : (
                          /* MCA-056: queued / processing / unknown is
                             labelled honestly, never as "Sent". */
                          <QueueStatusChip status={msg.status} />
                        )}
                      </span>
                    )}
                  </div>
                </div>

                {msg.direction === 'INBOUND' && (
                  <div className="mt-1.5 flex justify-start">
                    <button
                      onClick={() => generateAIReply(msg)}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-600/20 hover:bg-purple-600/40 border border-purple-500/40 text-purple-300 text-[11px] font-semibold transition-colors"
                    >
                      <Sparkles className="w-3 h-3" />
                      <span>AI Reply</span>
                    </button>
                  </div>
                )}

                {!isUnlinked && msg.direction === 'INBOUND' && isConfirmationReply(msg.content) && (
                  <div className="mt-1.5 flex justify-start">
                    <button
                      onClick={() => onOpenComposer(undefined, 'Website Hook')}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600/20 hover:bg-sky-600/40 border border-sky-500/40 text-sky-300 text-[11px] font-semibold transition-colors"
                    >
                      <span>⚡</span>
                      <span>They confirmed — Send Step 2 Hook</span>
                    </button>
                  </div>
                )}

                {/* Sophia Reply Analysis Card (for Inbound messages) */}
                {!isOutbound && analysis && (
                  <div className="mt-2.5 max-w-[90%] bg-slate-950/90 border border-slate-800 rounded-xl p-3 shadow-lg space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-sky-400" />
                        <span className="text-[11px] font-bold text-slate-200">
                          Sophia Reply Analysis
                        </span>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${getIntentColor(
                          analysis.intent
                        )}`}
                      >
                        Intent: {analysis.intent}
                      </span>
                    </div>

                    <p className="text-[11px] text-slate-300 italic">
                      "{analysis.summary}"
                    </p>

                    {analysis.recommended_next_action && (
                      <div className="text-[11px] text-slate-400 bg-slate-900/80 p-2 rounded-lg border border-slate-800">
                        <strong className="text-slate-200">Next Step: </strong>
                        {analysis.recommended_next_action}
                      </div>
                    )}

                    {analysis.suggested_response && !msg.opt_out_status && eligibility.canSend && (
                      <div className="pt-1">
                        <div className="text-[11px] font-semibold text-sky-300 mb-1">
                          Suggested Reply from Sophia:
                        </div>
                        <div className="text-xs bg-slate-900 p-2 rounded-lg border border-slate-800 text-slate-200">
                          {analysis.suggested_response}
                        </div>

                        <div className="flex items-center gap-2 mt-2">
                          <button
                            onClick={() => handleSendSuggested(analysis.suggested_response)}
                            disabled={isSending}
                            className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-bold flex items-center gap-1 transition-colors disabled:opacity-50"
                          >
                            <Send className="w-3 h-3" />
                            <span>Quick Send</span>
                          </button>
                          <button
                            onClick={() => onOpenComposer(analysis.suggested_response)}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-semibold flex items-center gap-1 transition-colors"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit in Composer</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* AI Reply Panel */}
      {aiReplyTarget && (
        <div className="mx-3 mb-2 border border-purple-500/30 rounded-xl bg-purple-950/20 p-3 space-y-2">
          {/* Header */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-purple-400" />
              <span className="text-[11px] font-bold text-purple-300 uppercase tracking-wider">
                Sophia AI — Smart Reply
              </span>
            </div>
            <button
              onClick={() => {
                aiReplyRequestIdRef.current += 1;
                setAiReplyTarget(null);
                setAiReplyContent('');
                setAiReplyError(null);
                setAiReplyLoading(false);
              }}
              className="text-slate-500 hover:text-white text-xs"
             aria-label="Close">
              ✕
            </button>
          </div>

          {/* Replying to preview */}
          <div className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-400 italic">
            Replying to: "{aiReplyTarget.content || formatMmsPreviewText('', aiReplyTarget.media_urls)}"
          </div>

          {/* Generated content */}
          {aiReplyLoading ? (
            <div className="flex items-center gap-2 text-xs text-purple-300 py-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>Sophia is drafting a reply...</span>
            </div>
          ) : aiReplyError ? (
            <div className="flex items-center justify-between gap-3 py-1">
              <div className="text-xs text-rose-400">{aiReplyError}</div>
              <button
                onClick={() => generateAIReply(aiReplyTarget)}
                className="shrink-0 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1 transition-colors"
              >
                <RefreshCw className="w-3 h-3" />
                Try Again
              </button>
            </div>
          ) : aiReplyContent ? (
            <>
              <textarea
                rows={3}
                value={aiReplyContent}
                onChange={(e) => setAiReplyContent(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2.5 text-xs text-white focus:outline-none focus:border-purple-500 resize-none leading-relaxed"
               aria-label="Ai reply content"/>
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-[11px] font-mono ${
                    aiReplyContent.length > 320
                      ? 'text-rose-400'
                      : aiReplyContent.length > 160
                      ? 'text-amber-400'
                      : 'text-emerald-400'
                  }`}
                >
                  {aiReplyContent.length} chars
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => generateAIReply(aiReplyTarget)}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-semibold flex items-center gap-1 transition-colors"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Regenerate
                  </button>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(aiReplyContent);
                      setAiReplyCopied(true);
                      setTimeout(() => setAiReplyCopied(false), 2000);
                    }}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] font-semibold flex items-center gap-1 transition-colors"
                  >
                    {aiReplyCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    {aiReplyCopied ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    onClick={() => {
                      onOpenComposer(aiReplyContent);
                      setAiReplyTarget(null);
                      setAiReplyContent('');
                    }}
                    className="px-3 py-1 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-[11px] font-bold flex items-center gap-1.5 transition-colors"
                  >
                    <Send className="w-3 h-3" />
                    Send This
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* Bottom Composer Bar */}
      <div className="mca-safe-bottom sticky bottom-0 p-3 border-t border-slate-800 bg-slate-950/95 space-y-2">
        {sendError && (
          <div role="alert" className="px-2.5 py-1.5 rounded-lg bg-rose-950/50 border border-rose-500/40 text-rose-300 text-[11px] flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{sendError}</span>
            </span>
            <button
              type="button"
              onClick={() => setSendError(null)}
              className="text-rose-300/80 hover:text-white text-xs"
             aria-label="Close">
              ✕
            </button>
          </div>
        )}
        {eligibility.canSend ? (
          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Type an SMS response..."
              value={replyInput}
              onChange={(e) => setReplyInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSendInline();
                }
              }}
              className="min-h-[44px] flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-base sm:text-xs text-white focus:outline-none focus:border-sky-500 transition-colors"
             aria-label="Type an SMS response"/>
            <button
              type="button"
              onClick={handleSendInline}
              disabled={!replyInput.trim() || isSending}
              aria-label={isSending ? 'Sending message' : 'Send message'}
              className="mca-touch flex items-center justify-center rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold transition-colors disabled:opacity-40 disabled:pointer-events-none"
            >
              {isSending ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
            </button>
          </div>
        ) : (
          <div role="status" className="p-2 bg-rose-950/30 border border-rose-500/30 rounded-lg text-rose-300 text-xs flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{eligibility.reason}</span>
          </div>
        )}
      </div>

      {/* Full Lead SMS History Modal (stays inside current conversation) */}
      <SMSHistoryModal
        lead={lead}
        isOpen={showHistoryModal}
        onClose={() => setShowHistoryModal(false)}
      />
    </section>
  );
};
