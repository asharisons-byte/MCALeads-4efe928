import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  claimSmsConversationForAnalysis,
  CollectedSmsConversation,
  collectSmsConversationsForAnalysis,
  getStoredAnalysisByKeyMap,
  isStoredAnalysisUpToDate,
  markSmsConversationAnalysisFailed,
  saveSmsConversationAnalysisResult,
  SaveSmsAnalysisPayload,
} from '../db/smsAnalysisRepository.js';
import {
  SophiaSmsAnalyzerRunReport,
  SophiaSmsCategory,
} from '../types.js';

export interface RawSophiaSmsAnalysisResult {
  category: string;
  leadPotentialScore: number;
  buyingIntent: string;
  sentiment: string;
  identifiedServiceOpportunity: string;
  reasonSummary: string;
  evidenceMessages: string[];
  recommendedNextAction: string;
  suggestedFollowUpMessage: string;
}

export type SophiaSmsAiInvoker = (
  conv: CollectedSmsConversation
) => Promise<RawSophiaSmsAnalysisResult>;

export interface RunSmsAnalysisOptions {
  user?: { id: number; role: string; organizationId?: number | null };
  mode?: 'new' | 'historical' | 'selected';
  conversationKeys?: string[];
  force?: boolean;
  batchSize?: number;
  concurrency?: number;
  maxConversations?: number;
  aiInvoker?: SophiaSmsAiInvoker;
}

const VALID_CATEGORIES = new Set<SophiaSmsCategory>([
  'Potential Lead',
  'Interested – Follow Up',
  'Ready to Buy',
  'Not Interested',
  'Wrong Number',
  'Opted Out',
  'Uncertain',
]);

const OPT_OUT_PATTERNS = [
  /^(stop|stopall|unsubscribe|cancel|quit|end)$/i,
  /\b(stop texting|stop messaging|do not text|don't text|dont text|remove me|take me off|opt out|opt-out|unsubscribe)\b/i,
];

function hasExplicitOptOutMessage(conv: CollectedSmsConversation): boolean {
  if (conv.doNotContact) return true;
  for (const m of conv.messages) {
    if (m.direction !== 'INBOUND') continue;
    if (String(m.status || '').toUpperCase() === 'OPTED_OUT') return true;
    const text = String(m.content || '').trim();
    if (!text) continue;
    if (OPT_OUT_PATTERNS.some((rx) => rx.test(text))) {
      return true;
    }
  }
  return false;
}

function normalizeCategory(raw: string): SophiaSmsCategory {
  const s = String(raw || '').trim();
  if (VALID_CATEGORIES.has(s as SophiaSmsCategory)) {
    return s as SophiaSmsCategory;
  }
  const lower = s.toLowerCase();
  if (lower.includes('opt')) return 'Opted Out';
  if (lower.includes('wrong')) return 'Wrong Number';
  if (lower.includes('not interested') || lower.includes('reject') || lower.includes('decline')) {
    return 'Not Interested';
  }
  if (lower.includes('ready')) return 'Ready to Buy';
  if (lower.includes('follow')) return 'Interested – Follow Up';
  if (lower.includes('potential')) return 'Potential Lead';
  return 'Uncertain';
}

function sanitizeAnalysisOutput(
  conv: CollectedSmsConversation,
  raw: RawSophiaSmsAnalysisResult
): SaveSmsAnalysisPayload {
  let category = normalizeCategory(raw.category);
  let score = Number(raw.leadPotentialScore);
  if (!Number.isFinite(score)) score = 0;
  score = Math.max(0, Math.min(100, Math.round(score)));

  let buyingIntent = String(raw.buyingIntent || '').trim() || 'Unclear';
  let sentiment = String(raw.sentiment || 'Neutral').trim();
  if (!['Positive', 'Neutral', 'Negative', 'Mixed'].includes(sentiment)) {
    sentiment = 'Neutral';
  }
  let identifiedServiceOpportunity =
    String(raw.identifiedServiceOpportunity || '').trim() ||
    conv.recommendedService ||
    'General Digital Growth';
  let reasonSummary = String(raw.reasonSummary || '').trim() || 'Evaluated conversation transcript.';
  let recommendedNextAction =
    String(raw.recommendedNextAction || '').trim() || 'Review conversation history.';
  let suggestedFollowUpMessage = String(raw.suggestedFollowUpMessage || '').trim();

  const evidenceMessages = Array.isArray(raw.evidenceMessages)
    ? raw.evidenceMessages
        .map((e) => String(e || '').trim())
        .filter(Boolean)
        .slice(0, 6)
    : [];

  // Hard compliance & quality guardrails:
  if (hasExplicitOptOutMessage(conv) || category === 'Opted Out') {
    category = 'Opted Out';
    score = 0;
    buyingIntent = 'Opted Out';
    sentiment = 'Negative';
    identifiedServiceOpportunity = 'None (Opted Out)';
    recommendedNextAction = 'Suppress all future SMS outreach immediately (Opt-Out honored).';
    suggestedFollowUpMessage = '';
  } else if (category === 'Wrong Number') {
    score = Math.min(score, 15);
    buyingIntent = 'None (Wrong Number)';
    identifiedServiceOpportunity = 'None (Wrong Number)';
    suggestedFollowUpMessage = '';
  } else if (category === 'Not Interested') {
    score = Math.min(score, 24);
    buyingIntent = 'Not Interested';
    suggestedFollowUpMessage = '';
  } else if (category === 'Uncertain') {
    score = Math.min(score, 49);
  } else if (category === 'Interested – Follow Up') {
    score = Math.max(50, Math.min(score, 89));
  } else if (category === 'Potential Lead') {
    score = Math.max(55, score);
  } else if (category === 'Ready to Buy') {
    score = Math.max(85, score);
  }

  return {
    category,
    leadPotentialScore: score,
    buyingIntent,
    sentiment,
    identifiedServiceOpportunity,
    reasonSummary,
    evidenceMessages:
      evidenceMessages.length > 0
        ? evidenceMessages
        : conv.latestIncomingMessage
        ? [conv.latestIncomingMessage]
        : [],
    recommendedNextAction,
    suggestedFollowUpMessage,
    lastAnalyzedMessageId: conv.lastMessageIdSeen,
    messageCountAnalyzed: conv.totalMessageCount,
    conversationHash: conv.conversationHash,
  };
}

let cachedGeminiClient: GoogleGenAI | null = null;
function getAnalyzerGeminiClient(): GoogleGenAI | null {
  if (!cachedGeminiClient && process.env.GEMINI_API_KEY) {
    cachedGeminiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

const SOPHIA_SMS_ANALYSIS_SYSTEM_INSTRUCTION = `You are Sophia, Senior Revenue Intelligence Analyst for Marketing Charm Agency (an agency providing Website Development, Local SEO, Google Business Profile optimization, Google Ads, Meta Ads, and Lead Generation Systems to contractors and local service businesses).

Analyze the COMPLETE chronological SMS conversation (both OUTBOUND agency messages and INBOUND prospect messages) and classify the contact accurately.

CRITICAL CLASSIFICATION RULES:
1. Categories (pick EXACTLY ONE string):
   - "Potential Lead": Prospect shows genuine interest in website development, SEO, Google Business Profile, marketing, or lead generation; asks about services or pricing; requests examples, portfolio, or a website demo; or expresses a business growth/lead problem.
   - "Interested – Follow Up": Prospect says they are busy now but interested later; asks for info/link to review; requests a callback; or wants to discuss with a partner/co-owner.
   - "Ready to Buy": Prospect asks about payment/invoice/contract details, agrees to a demo/proposal, requests a start date, or explicitly expresses purchasing intent.
   - "Not Interested": Prospect clearly declines, rejects the offer, or says they already have a provider and do not need help.
   - "Wrong Number": Recipient states it is the wrong number or does not belong to the intended business/person.
   - "Opted Out": Contact sends STOP, UNSUBSCRIBE, CANCEL, QUIT, END, REMOVE, or any instruction asking for no further messages.
   - "Uncertain": Polite acknowledgments ("Thanks", "Okay", "Got it", "Cool"), ambiguous replies, or insufficient evidence to establish buying intent.

2. STRICT ANTI-INFLATION RULES:
   - Do NOT confuse polite replies ("Thanks", "Okay", "Sounds good" to a non-offer check-in) with genuine buying intent.
   - Opted Out MUST have score 0.
   - Wrong Number and Not Interested MUST have score 0-24 and NEVER be marked as Potential Lead.
   - Ground every score and summary strictly in exact quotes from the conversation messages. Never invent facts.

3. SCORING RUBRIC (0-100):
   - 90-100: Very High — Strong explicit buying signals (ready to buy, wants proposal/demo/start date/payment link).
   - 75-89: High — Clear interest and concrete opportunity (asks pricing, wants examples, describes growth pain).
   - 50-74: Medium — Possible interest requiring follow-up (busy now call later, send info, talk to partner).
   - 25-49: Low — Weak, vague, or polite-only signals.
   - 0-24: Not a qualified opportunity (Not Interested, Wrong Number, Opted Out, pure rejection).

4. OUTPUT REQUIREMENTS:
   - evidenceMessages: Array of 1-4 verbatim short quotes from the actual SMS messages supporting your classification.
   - suggestedFollowUpMessage: Concise, natural 1-3 sentence SMS reply Sophia can send next (leave EMPTY "" for Opted Out, Wrong Number, or Not Interested).`;

export async function invokeGeminiSmsConversationAnalysis(
  conv: CollectedSmsConversation
): Promise<RawSophiaSmsAnalysisResult> {
  const ai = getAnalyzerGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const transcript = conv.messages
    .map((m) => `[${m.direction} @ ${m.timestamp}]: ${m.content}`)
    .join('\n');

  const prompt = [
    `Business Name: ${conv.businessName || 'Unknown'}`,
    conv.contactName ? `Contact Name: ${conv.contactName}` : null,
    conv.niche ? `Industry/Niche: ${conv.niche}` : null,
    conv.city ? `City: ${conv.city}` : null,
    conv.websiteStatus ? `Website Status: ${conv.websiteStatus}` : null,
    conv.gmbStatus ? `Google Business Profile Status: ${conv.gmbStatus}` : null,
    conv.recommendedService ? `CRM Recommended Service: ${conv.recommendedService}` : null,
    `Phone: ${conv.phone}`,
    `Total Messages: ${conv.totalMessageCount} (Inbound replies: ${conv.inboundCount})`,
    '',
    'COMPLETE CHRONOLOGICAL SMS CONVERSATION:',
    transcript,
  ]
    .filter((line) => line !== null)
    .join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: prompt,
    config: {
      systemInstruction: SOPHIA_SMS_ANALYSIS_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            enum: [
              'Potential Lead',
              'Interested – Follow Up',
              'Ready to Buy',
              'Not Interested',
              'Wrong Number',
              'Opted Out',
              'Uncertain',
            ],
          },
          leadPotentialScore: { type: Type.INTEGER },
          buyingIntent: { type: Type.STRING },
          sentiment: {
            type: Type.STRING,
            enum: ['Positive', 'Neutral', 'Negative', 'Mixed'],
          },
          identifiedServiceOpportunity: { type: Type.STRING },
          reasonSummary: { type: Type.STRING },
          evidenceMessages: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          recommendedNextAction: { type: Type.STRING },
          suggestedFollowUpMessage: { type: Type.STRING },
        },
        required: [
          'category',
          'leadPotentialScore',
          'buyingIntent',
          'sentiment',
          'identifiedServiceOpportunity',
          'reasonSummary',
          'evidenceMessages',
          'recommendedNextAction',
          'suggestedFollowUpMessage',
        ],
      },
    },
  });

  const text = (response.text || '').trim();
  if (!text) {
    throw new Error('Gemini returned an empty response for SMS conversation analysis.');
  }

  return JSON.parse(text) as RawSophiaSmsAnalysisResult;
}

/**
 * Runs controlled-batch incremental or historical Sophia SMS conversation analysis.
 * Guarantees:
 * - Unchanged COMPLETED conversations are NEVER re-sent to Gemini (0 AI calls).
 * - When a conversation has new messages, the COMPLETE conversation history is analyzed.
 * - Concurrent worker runs on the same conversation are prevented via DB/memory claim lock.
 */
export async function runSmsConversationAnalysis(
  options: RunSmsAnalysisOptions = {}
): Promise<SophiaSmsAnalyzerRunReport> {
  const mode = options.mode || 'new';
  const force = options.force === true || mode === 'selected';
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 5));
  const batchLimit = Math.max(1, Math.min(options.maxConversations ?? 250, 500));
  const aiInvoker: SophiaSmsAiInvoker = options.aiInvoker || invokeGeminiSmsConversationAnalysis;

  const [conversations, storedMap] = await Promise.all([
    collectSmsConversationsForAnalysis({
      user: options.user,
      conversationKeys: mode === 'selected' ? options.conversationKeys : undefined,
    }),
    getStoredAnalysisByKeyMap(),
  ]);

  let skippedUnchangedCount = 0;
  let skippedLockedCount = 0;
  let processedCount = 0;
  let failedCount = 0;
  let aiCallsMade = 0;
  const conversationKeysProcessed: string[] = [];

  const queue: CollectedSmsConversation[] = [];

  for (const conv of conversations) {
    const stored = storedMap.get(conv.conversationKey);
    const upToDate = isStoredAnalysisUpToDate(stored, conv);

    if (!force && upToDate) {
      skippedUnchangedCount += 1;
      continue;
    }
    queue.push(conv);
  }

  const boundedQueue = queue.slice(0, batchLimit);

  // Controlled worker pool
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= boundedQueue.length) break;
      const conv = boundedQueue[idx];

      const claim = await claimSmsConversationForAnalysis(conv);
      if (!claim.claimed) {
        skippedLockedCount += 1;
        continue;
      }

      try {
        let payload: SaveSmsAnalysisPayload;

        // Deterministic fast-path for explicit Opt-Out or zero-inbound outbound-only conversations (zero wasted Gemini tokens)
        if (hasExplicitOptOutMessage(conv)) {
          payload = sanitizeAnalysisOutput(conv, {
            category: 'Opted Out',
            leadPotentialScore: 0,
            buyingIntent: 'Opted Out',
            sentiment: 'Negative',
            identifiedServiceOpportunity: 'None (Opted Out)',
            reasonSummary: 'Contact requested opt-out or is marked Do Not Contact.',
            evidenceMessages: conv.messages
              .filter((m) => m.direction === 'INBOUND')
              .map((m) => m.content)
              .slice(-2),
            recommendedNextAction: 'Suppress all future SMS outreach immediately (Opt-Out honored).',
            suggestedFollowUpMessage: '',
          });
        } else if (conv.inboundCount === 0) {
          payload = sanitizeAnalysisOutput(conv, {
            category: 'Uncertain',
            leadPotentialScore: 0,
            buyingIntent: 'Awaiting Reply',
            sentiment: 'Neutral',
            identifiedServiceOpportunity: conv.recommendedService || 'Pending Prospect Reply',
            reasonSummary: 'Outbound SMS sent; no inbound prospect reply received yet.',
            evidenceMessages: conv.messages.slice(-1).map((m) => m.content),
            recommendedNextAction: 'Wait for reply or schedule polite follow-up.',
            suggestedFollowUpMessage: '',
          });
        } else {
          aiCallsMade += 1;
          const rawAi = await aiInvoker(conv);
          payload = sanitizeAnalysisOutput(conv, rawAi);
        }

        await saveSmsConversationAnalysisResult(conv, payload);
        processedCount += 1;
        conversationKeysProcessed.push(conv.conversationKey);
      } catch (err: any) {
        failedCount += 1;
        await markSmsConversationAnalysisFailed(conv, err?.message || 'Analysis failed');
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(1, boundedQueue.length)) },
    () => worker()
  );
  await Promise.all(workers);

  return {
    mode,
    processedCount,
    skippedUnchangedCount,
    skippedLockedCount,
    failedCount,
    aiCallsMade,
    conversationKeysProcessed,
  };
}
