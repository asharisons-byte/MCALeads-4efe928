import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  addDbLeadSms,
  createDbLead,
  getDbLeadById,
  getDbLeads,
  recordDbInboundSms,
} from '../src/db/repository.js';
import {
  claimSmsConversationForAnalysis,
  CollectedSmsConversation,
  collectSmsConversationsForAnalysis,
  getCanonicalSmsConversationKey,
  getSmsConversationAnalysisDetail,
  getSmsConversationAnalyzerOverview,
  markSmsConversationAnalysisFailed,
} from '../src/db/smsAnalysisRepository.js';
import {
  RawSophiaSmsAnalysisResult,
  runSmsConversationAnalysis,
} from '../src/services/smsConversationAnalyzer.js';
import { app } from '../server.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function buildDeterministicMockAi(callsLog: { key: string; messageCount: number; text: string }[]) {
  return async (conv: CollectedSmsConversation): Promise<RawSophiaSmsAnalysisResult> => {
    const transcript = conv.messages.map((m) => m.content).join(' | ');
    callsLog.push({
      key: conv.conversationKey,
      messageCount: conv.messages.length,
      text: transcript,
    });

    const latestIn = (conv.latestIncomingMessage || '').toLowerCase();
    const allLower = transcript.toLowerCase();

    if (allLower.includes('send invoice') || allLower.includes('ready to start')) {
      return {
        category: 'Ready to Buy',
        leadPotentialScore: 95,
        buyingIntent: 'Immediate Purchase Intent',
        sentiment: 'Positive',
        identifiedServiceOpportunity: 'Website Development & SEO',
        reasonSummary: 'Prospect asked for invoice and wants to start immediately.',
        evidenceMessages: [conv.latestIncomingMessage || 'Send invoice'],
        recommendedNextAction: 'Send payment link & onboarding agreement.',
        suggestedFollowUpMessage: 'Awesome! Sending over your onboarding agreement and invoice link now.',
      };
    }

    if (latestIn.includes('how much') || latestIn.includes('portfolio') || latestIn.includes('examples')) {
      return {
        category: 'Potential Lead',
        leadPotentialScore: 84,
        buyingIntent: 'High Pricing & Portfolio Interest',
        sentiment: 'Positive',
        identifiedServiceOpportunity: 'Website Redesign',
        reasonSummary: 'Prospect asked for pricing and website portfolio examples.',
        evidenceMessages: [conv.latestIncomingMessage || 'How much?'],
        recommendedNextAction: 'Send 2 contractor portfolio links and pricing range.',
        suggestedFollowUpMessage: 'Happy to share! Here are 2 contractor sites we built recently — projects start at $1,500.',
      };
    }

    if (latestIn.includes('busy') || latestIn.includes('call me next week') || latestIn.includes('partner')) {
      return {
        category: 'Interested – Follow Up',
        leadPotentialScore: 66,
        buyingIntent: 'Medium Follow-Up Requested',
        sentiment: 'Positive',
        identifiedServiceOpportunity: 'Google Business Profile Optimization',
        reasonSummary: 'Prospect is busy on a job site and asked for a callback next week.',
        evidenceMessages: [conv.latestIncomingMessage || 'Busy right now'],
        recommendedNextAction: 'Schedule callback for next week.',
        suggestedFollowUpMessage: 'No problem at all! I will reach back out Tuesday morning.',
      };
    }

    if (latestIn.includes('wrong number')) {
      return {
        category: 'Wrong Number',
        leadPotentialScore: 45, // intentionally inflated to test sanitizer ceiling
        buyingIntent: 'None',
        sentiment: 'Neutral',
        identifiedServiceOpportunity: 'None',
        reasonSummary: 'Recipient confirmed this phone number is a wrong number.',
        evidenceMessages: [conv.latestIncomingMessage || 'Wrong number'],
        recommendedNextAction: 'Do not contact this phone number again.',
        suggestedFollowUpMessage: 'Should be stripped by sanitizer',
      };
    }

    if (latestIn.includes('already have') || latestIn.includes('not interested')) {
      return {
        category: 'Not Interested',
        leadPotentialScore: 30, // intentionally inflated to test sanitizer ceiling
        buyingIntent: 'Rejected',
        sentiment: 'Negative',
        identifiedServiceOpportunity: 'None',
        reasonSummary: 'Prospect explicitly stated they already have an agency and are not interested.',
        evidenceMessages: [conv.latestIncomingMessage || 'Not interested'],
        recommendedNextAction: 'Close outreach thread.',
        suggestedFollowUpMessage: 'Should be stripped',
      };
    }

    // Polite reply ("Thanks!", "Okay")
    return {
      category: 'Uncertain',
      leadPotentialScore: 32,
      buyingIntent: 'Polite / Unclear',
      sentiment: 'Neutral',
      identifiedServiceOpportunity: 'General Digital Growth',
      reasonSummary: 'Polite acknowledgment only; no clear buying signal yet.',
      evidenceMessages: [conv.latestIncomingMessage || 'Thanks'],
      recommendedNextAction: 'Wait or send concise value question.',
      suggestedFollowUpMessage: 'You bet! Would you be open to seeing a quick 2-minute mockup?',
    };
  };
}

test('Sophia AI SMS Conversation Analyzer — Permanent Incremental Intelligence', async (t) => {
  __resetInMemorySmsTestState();

  const adminUser = __upsertInMemoryUserForTest({
    id: 1,
    uid: 'uid-admin-sms-ai',
    email: 'admin@marketingcharm.com',
    displayName: 'Admin',
    role: 'ADMIN',
  });

  const sdrUser = __upsertInMemoryUserForTest({
    id: 2,
    uid: 'uid-sdr-sms-ai',
    email: 'sdr@marketingcharm.com',
    displayName: 'SDR Rep',
    role: 'SDR',
  });

  const leadReady = await createDbLead({
    lead_id: 'L-READY',
    business_name: 'Apex Roofing Co',
    phone: '+15035551001',
    phone_e164: '+15035551001',
    assignedUserId: sdrUser.id,
  });
  const leadPotential = await createDbLead({
    lead_id: 'L-POTENTIAL',
    business_name: 'Cascade Plumbing',
    phone: '+15035551002',
    phone_e164: '+15035551002',
  });
  const leadFollowUp = await createDbLead({
    lead_id: 'L-FOLLOW',
    business_name: 'Summit Electric',
    phone: '+15035551003',
    phone_e164: '+15035551003',
  });
  const leadPolite = await createDbLead({
    lead_id: 'L-POLITE',
    business_name: 'Polite Builders',
    phone: '+15035551004',
    phone_e164: '+15035551004',
  });
  const leadNotInterested = await createDbLead({
    lead_id: 'L-REJECT',
    business_name: 'Busy HVAC',
    phone: '+15035551005',
    phone_e164: '+15035551005',
  });
  const leadOptOut = await createDbLead({
    lead_id: 'L-OPTOUT',
    business_name: 'Opted Out Fencing',
    phone: '+15035551006',
    phone_e164: '+15035551006',
  });
  const leadOutboundOnly = await createDbLead({
    lead_id: 'L-OUTBOUND',
    business_name: 'Silent Landscaping',
    phone: '+15035551007',
    phone_e164: '+15035551007',
  });

  assert.ok('id' in leadReady && leadReady.id);
  assert.ok('id' in leadPotential && leadPotential.id);

  // Seed historical messages across all leads + 1 unlinked prospect
  await addDbLeadSms('L-READY', { phone: '+15035551001', message: 'Hi Apex Roofing, want a new site demo?', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551001', message: 'Yes, ready to start! Send invoice please.', externalMessageId: 'ext-ready-1' });

  await addDbLeadSms('L-POTENTIAL', { phone: '+15035551002', message: 'Hi Cascade Plumbing, noticed website gaps.', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551002', message: 'How much does a website redesign cost? Any portfolio examples?', externalMessageId: 'ext-pot-1' });

  await addDbLeadSms('L-FOLLOW', { phone: '+15035551003', message: 'Hi Summit Electric, quick GMB question.', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551003', message: 'Busy on a job right now, call me next week to discuss with my partner.', externalMessageId: 'ext-fol-1' });

  await addDbLeadSms('L-POLITE', { phone: '+15035551004', message: 'Hi Polite Builders, hope your week is great.', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551004', message: 'Thanks!', externalMessageId: 'ext-pol-1' });

  await addDbLeadSms('L-REJECT', { phone: '+15035551005', message: 'Hi Busy HVAC, want more Google leads?', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551005', message: 'Not interested, we already have a marketing team.', externalMessageId: 'ext-rej-1' });

  await addDbLeadSms('L-OPTOUT', { phone: '+15035551006', message: 'Hi Opted Out Fencing, quick outreach.', direction: 'Outbound', status: 'SENT' });
  await recordDbInboundSms({ phone: '+15035551006', message: 'STOP', externalMessageId: 'ext-opt-1' });

  await addDbLeadSms('L-OUTBOUND', { phone: '+15035551007', message: 'Hi Silent Landscaping, following up.', direction: 'Outbound', status: 'SENT' });

  // Unlinked prospect (no matching CRM lead)
  await recordDbInboundSms({ phone: '+15035559876', message: 'Wrong number buddy', externalMessageId: 'ext-unlinked-wrong-1' });

  const aiCalls: { key: string; messageCount: number; text: string }[] = [];
  const mockAi = buildDeterministicMockAi(aiCalls);

  await t.test('1. Historical batch analysis scans all conversations, enforces rules & never creates duplicate leads', async () => {
    const initialLeadCount = (await getDbLeads({})).length;

    // Overview before running shows awaiting count and 0 AI calls
    const beforeOverview = await getSmsConversationAnalyzerOverview({ user: adminUser });
    assert.equal(beforeOverview.metrics.totalConversations, 8);
    assert.equal(beforeOverview.metrics.awaitingAnalysisCount, 8);
    assert.equal(beforeOverview.metrics.totalAnalyzed, 0);
    assert.equal(aiCalls.length, 0);

    const report = await runSmsConversationAnalysis({
      user: adminUser,
      mode: 'historical',
      aiInvoker: mockAi,
    });

    assert.equal(report.processedCount, 8);
    assert.equal(report.failedCount, 0);
    // Outbound-only (L-OUTBOUND) and explicit STOP (L-OPTOUT) are deterministically handled without wasting AI calls
    assert.equal(report.aiCallsMade, 6);
    assert.equal(aiCalls.length, 6);

    // Must never create fake CRM leads for unlinked prospect
    assert.equal((await getDbLeads({})).length, initialLeadCount);

    const overview = await getSmsConversationAnalyzerOverview({ user: adminUser });
    assert.equal(overview.metrics.totalAnalyzed, 8);
    assert.equal(overview.metrics.awaitingAnalysisCount, 0);
    assert.equal(overview.metrics.readyToBuyCount, 1);
    assert.equal(overview.metrics.interestedCount, 1);
    assert.equal(overview.metrics.followUpCount, 1);
    assert.equal(overview.metrics.potentialLeadsCount, 3);
    assert.equal(overview.metrics.highPotentialCount, 2); // 95 (Ready) + 84 (Potential)
    assert.equal(overview.metrics.notInterestedCount, 1);
    assert.equal(overview.metrics.wrongNumberCount, 1);
    assert.equal(overview.metrics.optedOutCount, 1);
    assert.equal(overview.metrics.unclassifiedCount, 2); // Polite (Uncertain) + Outbound-only (Uncertain)

    // Top-sorted ordering check: Ready to Buy (95) -> Potential Lead (84) -> Follow-Up (66)
    assert.equal(overview.conversations[0].businessName, 'Apex Roofing Co');
    assert.equal(overview.conversations[0].leadPotentialScore, 95);
    assert.equal(overview.conversations[1].businessName, 'Cascade Plumbing');
    assert.equal(overview.conversations[1].leadPotentialScore, 84);
    assert.equal(overview.conversations[2].businessName, 'Summit Electric');
    assert.equal(overview.conversations[2].leadPotentialScore, 66);

    // Check guardrail enforcement on Wrong Number, Not Interested, Opted Out, Polite
    const wrong = overview.conversations.find((c) => c.conversationKey === 'phone:5035559876');
    assert.ok(wrong);
    assert.equal(wrong.isLinkedToLead, false);
    assert.equal(wrong.category, 'Wrong Number');
    assert.ok(wrong.leadPotentialScore <= 15);
    assert.equal(wrong.suggestedFollowUpMessage, '');

    const rej = overview.conversations.find((c) => c.publicLeadId === 'L-REJECT');
    assert.ok(rej);
    assert.equal(rej.category, 'Not Interested');
    assert.ok(rej.leadPotentialScore <= 24);

    const opt = overview.conversations.find((c) => c.publicLeadId === 'L-OPTOUT');
    assert.ok(opt);
    assert.equal(opt.category, 'Opted Out');
    assert.equal(opt.leadPotentialScore, 0);
    assert.equal(opt.suggestedFollowUpMessage, '');
    const refreshedOptLead = await getDbLeadById('L-OPTOUT');
    assert.equal(refreshedOptLead?.doNotContact, true);

    const polite = overview.conversations.find((c) => c.publicLeadId === 'L-POLITE');
    assert.ok(polite);
    assert.equal(polite.category, 'Uncertain');
    assert.ok(polite.leadPotentialScore < 50);
  });

  await t.test('2. Page reload / overview query & re-runs make ZERO Gemini calls for unchanged conversations', async () => {
    const callsBefore = aiCalls.length;
    await getSmsConversationAnalyzerOverview({ user: adminUser });
    await getSmsConversationAnalyzerOverview({ user: adminUser });

    const newRun = await runSmsConversationAnalysis({ user: adminUser, mode: 'new', aiInvoker: mockAi });
    assert.equal(newRun.processedCount, 0);
    assert.equal(newRun.skippedUnchangedCount, 8);
    assert.equal(newRun.aiCallsMade, 0);

    const histRun = await runSmsConversationAnalysis({ user: adminUser, mode: 'historical', aiInvoker: mockAi });
    assert.equal(histRun.processedCount, 0);
    assert.equal(histRun.skippedUnchangedCount, 8);
    assert.equal(histRun.aiCallsMade, 0);
    assert.equal(aiCalls.length, callsBefore);
  });

  await t.test('3. New inbound message marks ONLY that conversation dirty and re-analyzes using COMPLETE history', async () => {
    const callsBefore = aiCalls.length;

    // Polite Builders suddenly sends a real buying-intent message!
    await recordDbInboundSms({
      phone: '+15035551004',
      message: 'Actually, how much do you charge for a new contractor website?',
      externalMessageId: 'ext-pol-2',
    });

    const overviewBefore = await getSmsConversationAnalyzerOverview({ user: adminUser });
    assert.equal(overviewBefore.metrics.awaitingAnalysisCount, 1);
    const dirtyPolite = overviewBefore.conversations.find((c) => c.publicLeadId === 'L-POLITE');
    assert.equal(dirtyPolite?.needsReanalysis, true);
    assert.equal(dirtyPolite?.processingStatus, 'PENDING');

    const incReport = await runSmsConversationAnalysis({
      user: adminUser,
      mode: 'new',
      aiInvoker: mockAi,
    });

    assert.equal(incReport.processedCount, 1);
    assert.equal(incReport.skippedUnchangedCount, 7);
    assert.equal(incReport.aiCallsMade, 1);
    assert.equal(aiCalls.length, callsBefore + 1);

    // Must pass COMPLETE conversation (initial outbound + "Thanks!" + new question = 3 msgs)
    const lastCall = aiCalls[aiCalls.length - 1];
    assert.equal(lastCall.messageCount, 3);
    assert.ok(lastCall.text.includes('hope your week is great'));
    assert.ok(lastCall.text.includes('Thanks!'));
    assert.ok(lastCall.text.includes('how much do you charge'));

    const overviewAfter = await getSmsConversationAnalyzerOverview({ user: adminUser });
    assert.equal(overviewAfter.metrics.awaitingAnalysisCount, 0);
    const updatedPolite = overviewAfter.conversations.find((c) => c.publicLeadId === 'L-POLITE');
    assert.equal(updatedPolite?.category, 'Potential Lead');
    assert.equal(updatedPolite?.leadPotentialScore, 84);
    assert.equal(updatedPolite?.analysisVersion, 2);
    assert.equal(updatedPolite?.needsReanalysis, false);
  });

  await t.test('4. Concurrency lock prevents duplicate AI calls & failed job retries safely', async () => {
    // Simulate failed job on L-FOLLOW after a new message arrives
    await recordDbInboundSms({
      phone: '+15035551003',
      message: 'We want to move forward — please send invoice!',
      externalMessageId: 'ext-fol-2',
    });

    const followKey = getCanonicalSmsConversationKey(
      (await getDbLeadById('L-FOLLOW'))!.id,
      '+15035551003'
    );

    const failReport = await runSmsConversationAnalysis({
      user: adminUser,
      mode: 'new',
      aiInvoker: async () => {
        throw new Error('Transient Gemini 503');
      },
    });
    assert.equal(failReport.failedCount, 1);

    const afterFail = await getSmsConversationAnalyzerOverview({ user: adminUser });
    assert.equal(afterFail.metrics.failedCount, 1);
    const failedItem = afterFail.conversations.find((c) => c.conversationKey === followKey);
    assert.equal(failedItem?.processingStatus, 'FAILED');
    assert.equal(failedItem?.retryCount, 1);
    assert.ok(failedItem?.lastError?.includes('Transient Gemini 503'));

    // Concurrency test: claim manually -> concurrent run skips locked conversation
    const detail = await getSmsConversationAnalysisDetail({ user: adminUser, conversationKey: followKey });
    assert.equal(detail.status, 'ok');
    const claim1 = await claimSmsConversationForAnalysis({
      conversationKey: followKey,
      leadId: detail.analysis!.leadId,
      publicLeadId: detail.analysis!.publicLeadId,
      isLinkedToLead: true,
      organizationId: 1,
      phone: detail.analysis!.phone,
      phoneLast10: detail.analysis!.phoneLast10,
      businessName: detail.analysis!.businessName,
      contactName: null,
      niche: null,
      city: null,
      recommendedService: null,
      estimatedRetainer: null,
      websiteStatus: null,
      gmbStatus: null,
      leadScore: null,
      pipelineStage: null,
      doNotContact: false,
      assignedUserId: null,
      messages: detail.analysis!.messages || [],
      lastMessageIdSeen: detail.analysis!.lastMessageIdSeen,
      totalMessageCount: detail.analysis!.totalMessageCount,
      inboundCount: 2,
      latestIncomingMessage: detail.analysis!.latestIncomingMessage,
      latestIncomingAt: detail.analysis!.latestIncomingAt,
      latestMessageAt: detail.analysis!.latestMessageAt,
      conversationHash: 'tmp',
    });
    assert.equal(claim1.claimed, true);

    const lockedRun = await runSmsConversationAnalysis({
      user: adminUser,
      mode: 'new',
      aiInvoker: mockAi,
    });
    assert.equal(lockedRun.skippedLockedCount, 1);
    assert.equal(lockedRun.processedCount, 0);

    // Release lock via failure state, then verify retry recovers cleanly to COMPLETED
    const [followConv] = await collectSmsConversationsForAnalysis({
      user: adminUser,
      conversationKeys: [followKey],
    });
    assert.ok(followConv);
    await markSmsConversationAnalysisFailed(followConv, 'Released lock for retry verification');
    const retryReport = await runSmsConversationAnalysis({
      user: adminUser,
      mode: 'selected',
      conversationKeys: [followKey],
      aiInvoker: mockAi,
    });
    assert.equal(retryReport.processedCount, 1);
    assert.equal(retryReport.failedCount, 0);

    const recoveredDetail = await getSmsConversationAnalysisDetail({ user: adminUser, conversationKey: followKey });
    assert.equal(recoveredDetail.analysis?.processingStatus, 'COMPLETED');
    assert.equal(recoveredDetail.analysis?.category, 'Ready to Buy');
    assert.equal(recoveredDetail.analysis?.leadPotentialScore, 95);
    assert.equal(recoveredDetail.analysis?.retryCount, 0);
  });

  await t.test('5. HTTP endpoints enforce auth & SDR role scoping', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const unauthSummary = await fetch(`${baseUrl}/api/sms/analyzer/summary`);
      assert.equal(unauthSummary.status, 401);

      const unauthRun = await fetch(`${baseUrl}/api/sms/analyzer/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'new' }),
      });
      assert.equal(unauthRun.status, 401);

      // SDR can only see L-READY (assigned to sdrUser), not Admin-only leads or unlinked numbers
      const sdrOverview = await getSmsConversationAnalyzerOverview({ user: sdrUser });
      assert.equal(sdrOverview.metrics.totalConversations, 1);
      assert.equal(sdrOverview.conversations[0].publicLeadId, 'L-READY');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
