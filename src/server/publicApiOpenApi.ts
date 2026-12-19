/**
 * OpenAPI 3.1 spec for the public API (Sprint 6 batch B, MCA-049),
 * served at GET /api/v1/openapi.json (no auth: it describes shapes
 * only, no tenant data). Keep in sync with publicApiRoutes.ts.
 */
import { API_SCOPES, WEBHOOK_EVENTS } from './publicApiService.js';

const scopeList = API_SCOPES.join(', ');
const errorResponse = {
  description: 'Error (success=false, error, code)',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: { type: 'string' },
          code: { type: 'string', example: 'API_SCOPE_DENIED' },
        },
      },
    },
  },
};
const ok = (description: string) => ({
  description,
  content: { 'application/json': { schema: { type: 'object' } } },
});
const idParam = {
  name: 'id', in: 'path', required: true,
  schema: { type: 'integer' }, description: 'Resource id (cross-org ids return 404)',
};
const pageParams = [
  { name: 'limit', in: 'query', schema: { type: 'integer', default: 100, maximum: 500 } },
  { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
];

export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'MCA Leads Suite Public API',
      version: '1.0.0',
      description: [
        'Versioned REST API for leads, segments, campaigns and conversations.',
        `Authenticate with an API key (X-Api-Key: mca_live_... or Authorization: Bearer mca_live_...) or an OAuth client-credentials token. Scopes: ${scopeList}.`,
        'Tenant isolation is absolute: a credential sees exactly one organisation; cross-org ids return 404.',
        'Campaign creation creates a draft and sends nothing; launch and conversation replies pass the same consent/compliance/plan gates as the UI.',
        `Webhook events: ${WEBHOOK_EVENTS.join(', ')}. Deliveries are signed X-MCA-Signature: sha256=<HMAC_SHA256(secret, "<X-MCA-Timestamp>.<raw body>")>; dedupe on X-MCA-Event-Id.`,
      ].join('\n'),
    },
    servers: [{ url: '/api/v1' }],
    security: [{ apiKey: [] }, { oauth: [] }],
    components: {
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
        oauth: {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: '/api/v1/oauth/token',
              scopes: Object.fromEntries(API_SCOPES.map((s) => [s, s])),
            },
          },
        },
      },
      schemas: {
        Lead: {
          type: 'object',
          properties: {
            id: { type: 'integer' }, leadId: { type: ['string', 'null'] },
            businessName: { type: ['string', 'null'] },
            contactName: { type: ['string', 'null'] },
            phone: { type: ['string', 'null'] },
            phoneE164: { type: ['string', 'null'] },
            email: { type: ['string', 'null'] },
            website: { type: ['string', 'null'] },
            niche: { type: ['string', 'null'] },
            industry: { type: ['string', 'null'] },
            city: { type: ['string', 'null'] },
            state: { type: ['string', 'null'] },
            postalCode: { type: ['string', 'null'] },
            country: { type: ['string', 'null'] },
            address: { type: ['string', 'null'] },
            leadSource: { type: ['string', 'null'] },
            pipelineStage: { type: ['string', 'null'] },
            leadScore: { type: ['number', 'null'] },
            estimatedValue: { type: ['number', 'null'] },
            estimatedRetainer: { type: ['number', 'null'] },
            isHotTarget: { type: 'boolean' },
            doNotContact: { type: 'boolean' },
            assignedUserId: { type: ['integer', 'null'] },
            assignedTo: { type: ['string', 'null'] },
            createdAt: { type: ['string', 'null'], format: 'date-time' },
            updatedAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
        LeadWrite: {
          type: 'object',
          properties: {
            businessName: { type: 'string' }, contactName: { type: 'string' },
            phone: { type: 'string' }, email: { type: 'string', format: 'email' },
            website: { type: 'string' }, niche: { type: 'string' },
            industry: { type: 'string' }, city: { type: 'string' },
            state: { type: 'string' }, postalCode: { type: 'string' },
            address: { type: 'string' }, leadSource: { type: 'string' },
            pipelineStage: { type: 'string' }, leadScore: { type: 'number' },
            estimatedRetainer: { type: 'number' }, isHotTarget: { type: 'boolean' },
          },
        },
      },
    },
    paths: {
      '/openapi.json': {
        get: { summary: 'This OpenAPI spec', security: [], responses: { 200: ok('OpenAPI document') } },
      },
      '/oauth/token': {
        post: {
          summary: 'OAuth client-credentials token exchange',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['grant_type'],
                  properties: {
                    grant_type: { type: 'string', example: 'client_credentials' },
                    client_id: { type: 'string' },
                    client_secret: { type: 'string' },
                    scope: { type: 'string', description: 'Space-separated subset of granted scopes' },
                  },
                },
              },
              'application/json': { schema: { type: 'object' } },
            },
          },
          responses: {
            200: ok('{ access_token, token_type: "Bearer", expires_in, scope }'),
            401: errorResponse, 403: errorResponse, 503: errorResponse,
          },
        },
      },
      '/leads': {
        get: {
          summary: 'List leads (leads:read)',
          parameters: [
            { name: 'search', in: 'query', schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { type: 'string' }, description: 'Pipeline stage' },
            { name: 'city', in: 'query', schema: { type: 'string' } },
            { name: 'niche', in: 'query', schema: { type: 'string' } },
            ...pageParams,
          ],
          responses: { 200: ok('{ leads: Lead[], total, limit, offset }'), 401: errorResponse, 403: errorResponse, 429: errorResponse },
        },
        post: {
          summary: 'Create lead (leads:write); duplicate in org -> 409 LEAD_DUPLICATE',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LeadWrite' } } } },
          responses: { 201: ok('{ lead }'), 400: errorResponse, 401: errorResponse, 403: errorResponse, 409: errorResponse },
        },
      },
      '/leads/{id}': {
        get: {
          summary: 'Get lead (leads:read); cross-org -> 404',
          parameters: [idParam],
          responses: { 200: ok('{ lead }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
        patch: {
          summary: 'Update lead (leads:write); cross-org -> 404',
          parameters: [idParam],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LeadWrite' } } } },
          responses: { 200: ok('{ lead }'), 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse },
        },
      },
      '/segments': {
        get: {
          summary: 'List segments with counts (segments:read)',
          responses: { 200: ok('{ segments, storeAvailable }'), 401: errorResponse, 403: errorResponse },
        },
        post: {
          summary: 'Create segment (segments:write)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object', required: ['name'],
                  properties: {
                    name: { type: 'string' }, description: { type: 'string' },
                    matchType: { type: 'string', enum: ['all', 'any'] },
                    rules: { type: 'array', items: { type: 'object' } },
                  },
                },
              },
            },
          },
          responses: { 201: ok('{ segment }'), 400: errorResponse, 401: errorResponse, 403: errorResponse },
        },
      },
      '/segments/{id}': {
        patch: {
          summary: 'Update/archive segment (segments:write); cross-org -> 404',
          parameters: [idParam],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { 200: ok('{ segment }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
        delete: {
          summary: 'Archive segment (segments:write); cross-org -> 404',
          parameters: [idParam],
          responses: { 200: ok('{ segment, archived }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
      '/segments/{id}/evaluate': {
        get: {
          summary: 'Evaluate segment audience (segments:read)',
          parameters: [idParam, ...pageParams],
          responses: { 200: ok('{ segment, count, leads }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
      '/campaigns': {
        get: {
          summary: 'List campaigns (campaigns:read)',
          responses: { 200: ok('{ campaigns }'), 401: errorResponse, 403: errorResponse },
        },
        post: {
          summary: 'Create campaign DRAFT (campaigns:write). Sends nothing; launch is a separate gated action.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object', required: ['name', 'channel', 'messageTemplate'],
                  properties: {
                    name: { type: 'string' },
                    channel: { type: 'string', enum: ['sms', 'email'] },
                    messageTemplate: { type: 'string' },
                    segmentId: { type: 'integer' },
                    leadIds: { type: 'array', items: { type: 'integer' } },
                    subject: { type: 'string' }, fromEmail: { type: 'string' },
                    scheduledAt: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: { 201: ok('{ campaign }'), 400: errorResponse, 401: errorResponse, 403: errorResponse },
        },
      },
      '/campaigns/{id}': {
        get: {
          summary: 'Get campaign + recipient counts (campaigns:read); cross-org -> 404',
          parameters: [idParam],
          responses: { 200: ok('{ campaign, recipients, queueProgress }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
      '/campaigns/{id}/launch': {
        post: {
          summary: 'Launch campaign (campaigns:write). Every recipient re-checked against consent/compliance/plan gates; blocked recipients are recorded, never sent.',
          parameters: [idParam],
          responses: { 200: ok('{ campaign, queued, blockedCount, blockedReasons }'), 401: errorResponse, 403: errorResponse, 404: errorResponse, 409: errorResponse },
        },
      },
      '/campaigns/{id}/pause': {
        post: { summary: 'Pause campaign queue (campaigns:write)', parameters: [idParam], responses: { 200: ok('{ campaign }'), 404: errorResponse } },
      },
      '/campaigns/{id}/resume': {
        post: { summary: 'Resume campaign queue (campaigns:write)', parameters: [idParam], responses: { 200: ok('{ campaign }'), 404: errorResponse } },
      },
      '/campaigns/{id}/cancel': {
        post: { summary: 'Cancel campaign queue (campaigns:write)', parameters: [idParam], responses: { 200: ok('{ campaign }'), 404: errorResponse } },
      },
      '/conversations': {
        get: {
          summary: 'List unified-inbox conversations (conversations:read)',
          responses: { 200: ok('{ conversations, totalUnread, storeAvailable }'), 401: errorResponse, 403: errorResponse },
        },
      },
      '/conversations/{id}': {
        get: {
          summary: 'Conversation thread (conversations:read); cross-org -> 404',
          parameters: [idParam],
          responses: { 200: ok('{ conversation, lead, items }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
        patch: {
          summary: 'Assign / open / close conversation (conversations:write)',
          parameters: [idParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    assignedUserId: { type: ['integer', 'null'] },
                    status: { type: 'string', enum: ['open', 'closed'] },
                  },
                },
              },
            },
          },
          responses: { 200: ok('{ conversation }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
      '/conversations/{id}/read': {
        post: {
          summary: 'Mark conversation read (conversations:write)',
          parameters: [idParam],
          responses: { 200: ok('{ marked, unreadCount }'), 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
      '/conversations/{id}/reply': {
        post: {
          summary: 'Reply via gated SMS/email (conversations:write). Consent/compliance/domain gates apply exactly as in the UI; a blocked reply returns 403 with the gate code.',
          parameters: [idParam],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object', required: ['content'],
                  properties: {
                    channel: { type: 'string', enum: ['sms', 'email'], default: 'sms' },
                    content: { type: 'string' },
                    subject: { type: 'string' }, fromEmail: { type: 'string' },
                    toEmail: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: ok('{ queued, channel, jobId }'), 400: errorResponse, 401: errorResponse, 403: errorResponse, 404: errorResponse },
        },
      },
    },
  };
}
