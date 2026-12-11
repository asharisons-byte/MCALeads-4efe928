import express, { Request, Response } from 'express';
import { getDbWebhookEvents, getDbAutomationRuns } from '../db/repository.js';

const router = express.Router();

router.get('/integrations/webhooks/history', async (req: Request, res: Response) => {
  try {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 250;
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
    const provider = typeof req.query.provider === 'string' ? req.query.provider.trim() : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 200) : undefined;
    const events = await getDbWebhookEvents({ limit, status, provider, search });
    return res.json({ events, totalReturned: events.length, limit });
  } catch (err: any) {
    console.error('Failed to fetch webhook events:', err);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/integrations/n8n/runs', async (req: Request, res: Response) => {
  try {
    const runs = await getDbAutomationRuns();
    return res.json({ runs });
  } catch (err: any) {
    console.error('Failed to fetch automation runs:', err);
    return res.status(500).json({ error: err.message });
  }
});

export { router as integrationRoutes };
