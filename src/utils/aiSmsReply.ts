import { GoogleGenAI, ThinkingLevel, type GenerateContentParameters } from '@google/genai';

export interface SmsConversationMessageInput {
  direction?: string;
  content?: string;
}

export interface SmsReplyLeadInput {
  business_name?: string;
  city?: string;
  niche?: string;
  recommended_service?: string;
}

export interface GenerateAiSmsReplyParams {
  replyText: string;
  lead?: SmsReplyLeadInput;
  conversationHistory?: SmsConversationMessageInput[];
}

export interface GenerateAiSmsReplyResult {
  suggested_response: string;
  model: string;
}

export class AiSmsReplyError extends Error {
  statusCode: number;
  details?: string;

  constructor(message: string, statusCode = 500, details?: string) {
    super(message);
    this.name = 'AiSmsReplyError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface CandidateModelSpec {
  model: string;
  thinkingLevel?: ThinkingLevel;
  timeoutMs: number;
}

export const SMS_REPLY_CANDIDATE_MODELS: CandidateModelSpec[] = [
  { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 9000 },
  { model: 'gemini-3.1-flash-lite', timeoutMs: 7000 },
  { model: 'gemini-2.5-flash', timeoutMs: 7000 },
];

export type GenerateContentInvoker = (params: GenerateContentParameters) => Promise<{
  text?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
  promptFeedback?: { blockReason?: string };
}>;

let cachedGeminiClient: GoogleGenAI | null = null;
let cachedGeminiApiKey: string | null = null;

export function getConfiguredGeminiApiKey(): string | undefined {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API,
    process.env.GOOGLE_API_KEY,
    process.env.GOOGLE_GENERATIVE_AI_KEY,
    process.env.AI_STUDIO_API_KEY,
    process.env.GEMINI_KEY,
  ];
  for (const val of candidates) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function getSharedGeminiClient(): GoogleGenAI | null {
  const apiKey = getConfiguredGeminiApiKey();
  if (!apiKey) return null;

  if (!cachedGeminiClient || cachedGeminiApiKey !== apiKey) {
    cachedGeminiApiKey = apiKey;
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

export function buildSmsReplyPrompts(params: GenerateAiSmsReplyParams): {
  systemInstruction: string;
  contents: string;
} {
  const businessName = String(params.lead?.business_name || 'Unknown').trim() || 'Unknown';
  const city = String(params.lead?.city || 'Unknown').trim() || 'Unknown';
  const niche = String(params.lead?.niche || 'General Contractor').trim() || 'General Contractor';
  const recommendedService =
    String(params.lead?.recommended_service || 'Website Development').trim() || 'Website Development';

  const recentHistory = Array.isArray(params.conversationHistory)
    ? params.conversationHistory
        .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
        .slice(-12)
    : [];

  const thread =
    recentHistory.length > 0
      ? recentHistory
          .map((m) => {
            const speaker =
              String(m.direction || '').toUpperCase() === 'OUTBOUND' ? 'Sophia (us)' : businessName;
            const cleanedContent = String(m.content || '').trim().slice(0, 600);
            return `${speaker}: ${cleanedContent}`;
          })
          .join('\n')
      : 'No prior messages.';

  const latestReply = String(params.replyText || '').trim().slice(0, 1200);

  const systemInstruction = [
    'You are Sophia, a professional B2B SMS outreach agent for Marketing Charm Agency. You help local service businesses get websites and improve their online presence.',
    'Write a single short, natural, conversational SMS reply (ideally under 160 characters, strictly max 320 characters).',
    'Rules:',
    '- Sound human, warm, respectful, and not salesy.',
    '- If they confirmed identity -> ask about their website or how customers request a quote.',
    '- If skeptical or think it is a scam -> briefly reassure them you are Sophia from Marketing Charm Agency doing local business outreach, and pivot naturally.',
    '- If they already have a website -> acknowledge it and pivot to improving visibility or getting more leads.',
    '- If interested -> suggest a quick call or sharing the demo site you built for them.',
    '- If they want to handle it via text -> continue naturally via text and ask about their quote process.',
    '- If they say they have no website -> treat as a positive opening and pivot cleanly to the value of a quick demo.',
    '- If hostile, blunt, angry, or not interested (even if rude) -> stay calm and polite, thank them briefly for their time, and respectfully close the conversation without arguing or pushing.',
    '- Never mention that you are an AI.',
    '- Introduce yourself as Sophia from Marketing Charm Agency only if you have not already done so in the thread.',
    '- No hashtags; no emojis unless the prospect used one.',
    '- Output ONLY the SMS reply text itself — no labels, no preamble, and no surrounding quotation marks.',
  ].join('\n');

  const contents = [
    'BUSINESS WE ARE CONTACTING:',
    `- Name: ${businessName}`,
    `- City: ${city}`,
    `- Trade: ${niche}`,
    `- Service we offer them: ${recommendedService}`,
    '',
    'CONVERSATION SO FAR:',
    thread,
    '',
    'THEIR LATEST INBOUND SMS (respond professionally as Sophia):',
    latestReply,
  ].join('\n');

  return { systemInstruction, contents };
}

function cleanSmsReplyText(raw: string): string {
  let cleaned = raw.trim();
  // Remove optional markdown code fences or common label prefixes if model included them
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:text|sms)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  cleaned = cleaned.replace(/^(?:Sophia(?:\s*\(us\))?:|Reply:|SMS Reply:)\s*/i, '').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith('“') && cleaned.endsWith('”') && cleaned.length >= 2)
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function extractTextFromResponse(response: any): string {
  try {
    const direct = typeof response?.text === 'string' ? response.text : '';
    if (direct && direct.trim()) {
      return cleanSmsReplyText(direct);
    }
  } catch {
    // Ignore getter errors and inspect candidate parts directly
  }

  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const joined = parts
      .filter((p: any) => p && !p.thought && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('');
    if (joined && joined.trim()) {
      return cleanSmsReplyText(joined);
    }
  }
  return '';
}

function classifyGeminiError(err: any): {
  kind: 'auth' | 'not_found' | 'rate_limit' | 'transient' | 'other';
  status?: number;
  message: string;
} {
  const status = Number(err?.status ?? err?.code ?? err?.statusCode ?? 0) || undefined;
  const message = String(err?.message || err || 'Unknown Gemini API error');
  const upper = message.toUpperCase();

  if (
    status === 401 ||
    status === 403 ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('API_KEY_INVALID') ||
    upper.includes('API KEY NOT VALID') ||
    upper.includes('INVALID API KEY')
  ) {
    return { kind: 'auth', status: status || 403, message };
  }

  if (
    status === 404 ||
    upper.includes('NOT_FOUND') ||
    upper.includes('NOT FOUND') ||
    upper.includes('NO LONGER AVAILABLE') ||
    upper.includes('IS NOT SUPPORTED FOR GENERATECONTENT')
  ) {
    return { kind: 'not_found', status: 404, message };
  }

  if (
    status === 429 ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA') ||
    upper.includes('RATE LIMIT') ||
    upper.includes('TOO MANY REQUESTS')
  ) {
    return { kind: 'rate_limit', status: 429, message };
  }

  if (
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    upper.includes('UNAVAILABLE') ||
    upper.includes('OVERLOADED') ||
    upper.includes('TIMEOUT') ||
    upper.includes('TIMED OUT') ||
    upper.includes('ECONNRESET') ||
    upper.includes('ETIMEDOUT') ||
    upper.includes('FETCH FAILED') ||
    upper.includes('NETWORK')
  ) {
    return { kind: 'transient', status: status || 503, message };
  }

  return { kind: 'other', status, message };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timeout after ${timeoutMs}ms (${label})`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function generateAiSmsReply(
  params: GenerateAiSmsReplyParams,
  options?: {
    invoker?: GenerateContentInvoker;
    candidateModels?: CandidateModelSpec[];
    retryDelayMs?: number;
    overallBudgetMs?: number;
  }
): Promise<GenerateAiSmsReplyResult> {
  if (!params.replyText || !String(params.replyText).trim()) {
    throw new AiSmsReplyError('replyText is required', 400);
  }

  let invoker = options?.invoker;
  if (!invoker) {
    const ai = getSharedGeminiClient();
    if (!ai) {
      throw new AiSmsReplyError(
        'Gemini API key is not configured on the server. Please check GEMINI_API_KEY / GEMINI_API in Settings > Secrets or deployment environment variables.',
        500
      );
    }
    invoker = (reqParams) => ai.models.generateContent(reqParams) as Promise<any>;
  }

  const candidateModels = options?.candidateModels ?? SMS_REPLY_CANDIDATE_MODELS;
  const baseRetryDelayMs = options?.retryDelayMs ?? 450;
  const overallBudgetMs = options?.overallBudgetMs ?? 24000;
  const startedAt = Date.now();

  const { systemInstruction, contents } = buildSmsReplyPrompts(params);

  let lastClassified: ReturnType<typeof classifyGeminiError> | null = null;
  let lastFinishReason: string | undefined;

  for (const spec of candidateModels) {
    const maxAttemptsForModel = 2;

    for (let attempt = 1; attempt <= maxAttemptsForModel; attempt++) {
      const elapsed = Date.now() - startedAt;
      const remainingBudget = overallBudgetMs - elapsed;
      if (remainingBudget <= 1200) {
        break;
      }

      const callTimeoutMs = Math.min(spec.timeoutMs, remainingBudget - 250);
      const config: GenerateContentParameters['config'] = {
        systemInstruction,
        ...(spec.thinkingLevel ? { thinkingConfig: { thinkingLevel: spec.thinkingLevel } } : {}),
      };

      try {
        const response = await withTimeout(
          invoker({
            model: spec.model,
            contents,
            config,
          }),
          callTimeoutMs,
          spec.model
        );

        const text = extractTextFromResponse(response);
        if (text) {
          return {
            suggested_response: text,
            model: spec.model,
          };
        }

        lastFinishReason =
          response?.candidates?.[0]?.finishReason ||
          response?.promptFeedback?.blockReason ||
          'EMPTY_TEXT';
        console.warn(
          `[AI SMS Reply] Model ${spec.model} returned empty text (attempt ${attempt}, reason=${lastFinishReason}).`
        );

        // Retry once on empty output if this model supports a retry, otherwise move to next model
        if (attempt < maxAttemptsForModel && Date.now() - startedAt + baseRetryDelayMs < overallBudgetMs - 1500) {
          await sleep(baseRetryDelayMs);
          continue;
        }
        break;
      } catch (err: any) {
        const classified = classifyGeminiError(err);
        lastClassified = classified;

        if (classified.kind === 'auth') {
          console.error(`[AI SMS Reply] Auth/API key error on ${spec.model}:`, classified.message);
          throw new AiSmsReplyError(
            'Gemini API key is invalid or lacks permission. Please check your API key in Settings > Secrets.',
            classified.status || 403,
            classified.message
          );
        }

        if (classified.kind === 'not_found') {
          console.warn(`[AI SMS Reply] Model ${spec.model} unavailable (404), falling back to next model.`);
          break; // Immediately move to next model
        }

        console.warn(
          `[AI SMS Reply] Model ${spec.model} failed (attempt ${attempt}, kind=${classified.kind}): ${classified.message}`
        );

        const canRetrySameModel =
          attempt < maxAttemptsForModel &&
          (classified.kind === 'rate_limit' || classified.kind === 'transient') &&
          Date.now() - startedAt + baseRetryDelayMs < overallBudgetMs - 2000;

        if (canRetrySameModel) {
          const jitter = Math.floor(Math.random() * 150);
          await sleep(baseRetryDelayMs * attempt + jitter);
          continue;
        }

        // Fall through to try next candidate model
        break;
      }
    }

    if (Date.now() - startedAt >= overallBudgetMs - 1200) {
      break;
    }
  }

  if (lastClassified?.kind === 'rate_limit') {
    throw new AiSmsReplyError(
      'AI rate limit reached (429). Please wait a few seconds and try again, or check your Gemini API quota in Settings > Secrets.',
      429,
      lastClassified.message
    );
  }

  if (lastClassified?.kind === 'not_found') {
    throw new AiSmsReplyError(
      'Configured AI models were unavailable for this API key. Please check Settings > Secrets.',
      502,
      lastClassified.message
    );
  }

  if (lastClassified) {
    throw new AiSmsReplyError(
      'Gemini AI service failed to generate a reply. Please try again.',
      502,
      lastClassified.message
    );
  }

  throw new AiSmsReplyError(
    `AI returned an empty response (${lastFinishReason || 'no text'}). Please try again.`,
    502
  );
}
