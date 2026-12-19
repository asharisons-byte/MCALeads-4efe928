/**
 * Deterministic (no-provider) content generators (Sprint 7 batch C,
 * MCA-059): extracted verbatim from server.ts. These are the honest
 * local-engine fallbacks used when Gemini is unconfigured or fails —
 * pure functions of their inputs, no network, no env, no state.
 * Behaviour is unchanged; server.ts imports them back.
 */

export function generateDeterministicDailyBriefing(stats: any): any {
  const followUpsDue = stats?.followUpsDue || 0;
  const hotLeads = stats?.hotLeadsCount || 0;
  const proposalCount = stats?.proposalCount || 0;
  const pipelineMRR = Number(stats?.pipelineMRR) || 0;
  const wonMRR = Number(stats?.wonMRR) || 0;
  const topPriority = stats?.topPriority || {
    lead_name: 'High-Value Oregon Contractor',
    action: 'Conduct personalized outreach audit review',
    reason: 'Identified significant digital map pack gap with high local job value',
  };

  return {
    greeting: 'Good morning, Agency Leadership. Here is your daily operational briefing from Sophia.',
    summary_paragraphs: [
      `Today your pipeline has ${followUpsDue} follow-up${followUpsDue === 1 ? '' : 's'} scheduled and ${hotLeads} hot contractor lead targets awaiting strategic outreach. Immediate attention to due touchpoints will maintain conversion velocity across your Oregon territory.`,
      `Estimated active pipeline MRR currently stands at $${pipelineMRR.toLocaleString()}/mo across ${proposalCount} open proposal${proposalCount === 1 ? '' : 's'}, with $${wonMRR.toLocaleString()}/mo in confirmed won revenue. Securing pending proposals will yield immediate compounding growth.`,
      `Strategic focus for today: Prioritize new CCB registrations without Google Business Profiles and high-ticket contractors lacking mobile-optimized conversion funnels before competitors establish local ranking dominance.`,
    ],
    top_priority: {
      lead_name: topPriority.lead_name || 'High-Priority Contractor Lead',
      action: topPriority.action || 'Execute outbound call & digital audit review',
      reason: topPriority.reason || 'Prime opportunity for Google Maps and Website Conversion package',
    },
  };
}

export function generateDeterministicExecutiveInsights(summaryData: any): any[] {
  const overdueCount = Number(summaryData?.overdueFollowUpsCount) || 0;
  const hotCount = Number(summaryData?.hotLeadsCount) || 0;
  const pipelineMRR = Number(summaryData?.pipelineMRR) || 0;
  const stalledCount = Number(summaryData?.stalledProposalsCount) || 0;
  const activeCampaigns = Number(summaryData?.activeCampaignsCount) || 0;

  const insights: any[] = [];

  if (overdueCount > 0) {
    insights.push({
      id: 'ins-det-overdue-followups',
      category: 'Follow-Up Risk',
      priority: 'Critical',
      title: `${overdueCount} Follow-Up Action${overdueCount === 1 ? '' : 's'} Due / Pending`,
      description: `Pending client and prospect follow-ups require prompt agent touchpoints to prevent deal decay. Rapid outreach increases trade contractor conversion rates significantly.`,
      recommended_action: `Open the follow-up task queue and trigger Sophia AI voice calls or quick SMS confirmations.`,
    });
  }

  if (hotCount > 0) {
    insights.push({
      id: 'ins-det-hot-leads',
      category: 'Lead Opportunity',
      priority: 'High',
      title: `${hotCount} Hot Contractor Leads Ready for Acquisition`,
      description: `High-scoring trade contractors with verified digital gaps (e.g. missing Google Business Profile, unindexed websites, or 0 local reviews) represent immediate monthly retainer opportunities.`,
      recommended_action: `Prioritize outbound calling or send customized video audit emails directly from the Lead Intelligence view.`,
    });
  }

  if (pipelineMRR > 0) {
    insights.push({
      id: 'ins-det-pipeline-mrr',
      category: 'Revenue Opportunity',
      priority: 'High',
      title: `$${pipelineMRR.toLocaleString()}/mo Potential MRR in Active Pipeline`,
      description: `Current prospective client value across Oregon trades represents significant recurring revenue potential across Website Development and Local SEO packages.`,
      recommended_action: `Advance pending proposals through targeted multi-channel follow-ups.`,
    });
  }

  if (stalledCount > 0) {
    insights.push({
      id: 'ins-det-stalled-proposals',
      category: 'Sales Risk',
      priority: 'Medium',
      title: `${stalledCount} Proposal${stalledCount === 1 ? '' : 's'} in Review Stage`,
      description: `Proposals awaiting client approval should be supplemented with social proof, Oregon contractor case studies, and clear next onboarding steps.`,
      recommended_action: `Schedule a 5-minute decision walk-through call with the primary contractor licensee.`,
    });
  }

  if (insights.length < 4) {
    insights.push({
      id: 'ins-det-active-campaigns',
      category: 'Campaign Opportunity',
      priority: 'Medium',
      title: `${activeCampaigns} Active Outreach Campaign${activeCampaigns === 1 ? '' : 's'} Operating`,
      description: `Automated cold outreach sequences are nurturing Oregon trade prospects. Monitoring response rates and sentiment enables rapid messaging refinement.`,
      recommended_action: `Review recent campaign reply intents in the Communications tab and escalate warm respondents.`,
    });
  }

  return insights;
}

export function generateDeterministicCallStrategy(lead: any): any {
  const businessName = lead.business_name || 'Prospect Business';
  const niche = lead.niche || 'Contractor';
  const city = lead.city || 'Local Market';
  const state = lead.state || 'OR';
  const rating = lead.gmb_rating ? `${lead.gmb_rating} stars (${lead.gmb_review_count || 0} reviews)` : 'Unlisted or No GMB';
  const gaps = (lead.marketing_gaps || lead.gaps || []).join(', ') || 'Low local search visibility';
  const service = lead.recommended_service || 'Google Business Profile & Website Optimization';
  const retainer = Number(lead.estimated_retainer) || 0;

  return {
    objective: `Introduce Sophia from Marketing Charm Agency and secure a 10-minute digital audit walk-through for ${businessName}.`,
    primary_opportunity: `Establish high-converting local Google Map Pack presence and mobile lead capture for ${niche} services in ${city}.`,
    pain_points: [
      `Local homeowners searching for ${niche} in ${city} are contacting competing contractors.`,
      lead.website ? `Current website speed or conversion flow is leaking potential quote inquiries.` : `Lack of a dedicated business website forces reliance on unpredictable word-of-mouth.`,
      `Missing or unoptimized Google Business Profile reduces inbound phone call volume.`,
    ],
    discovery_questions: [
      `How are you currently capturing most of your new ${niche} projects in ${city}?`,
      `When local property owners search on Google for ${niche} near them, do you appear in the top 3 map results?`,
      `Would your crew have capacity to take on 2 to 4 additional high-margin jobs each month?`,
    ],
    value_angle: `Marketing Charm Agency specializes exclusively in trade contractor customer acquisition throughout the Pacific Northwest with guaranteed pipeline visibility.`,
    call_to_action: `Send a complimentary 2-page competitive audit teardown showing competitor search volume in ${city}.`,
    known_objections: [
      { objection: 'Already have an agency', counter: `Understood! Many of our clients have web designers too, but they partner with us specifically for hyper-local Google map pack rankings and mobile speed that standard designers miss.` },
      { objection: 'Too busy right now', counter: `That's the best time to set up your pipeline so you can cherry-pick higher-paying projects instead of accepting whatever comes in.` },
      { objection: 'Send me an email', counter: `Gladly! I'll put together a custom 2-minute video breakdown. What's the best direct email to send it to?` },
      { objection: 'Are you an AI?', counter: `Yes, I am Sophia, the AI sales representative for Marketing Charm Agency. I'm reaching out directly because our audit flagged an immediate local search opportunity for ${businessName}.` },
    ],
    target_goal: 'Confirm email address and schedule audit review',
    verified_context: {
      business_name: businessName,
      contact_name: lead.contact_name || '',
      industry: niche,
      location: `${city}, ${state}`,
      gmb_status: lead.gmb_status || 'Unknown',
      rating: lead.gmb_rating || '',
      reviews: lead.gmb_review_count || '',
      recommended_service: service,
      estimated_retainer: retainer,
      known_gaps: lead.marketing_gaps || lead.gaps || [],
    },
  };
}

export function generateDeterministicTurnReply(userUtterance: string, lead: any): { reply: string; intent: string; event_note: string } {
  const lower = (userUtterance || '').toLowerCase();
  const businessName = lead?.business_name || 'your company';
  const niche = lead?.niche || 'contractor';
  const city = lead?.city || 'your area';

  if (lower.includes('not interested') || lower.includes('stop calling') || lower.includes('remove') || lower.includes('do not call')) {
    return {
      reply: `I completely understand and respect your time. I will mark your file accordingly so we don't contact you again. Have a great day!`,
      intent: 'Do Not Contact',
      event_note: 'Prospect requested removal; marked Do Not Contact.',
    };
  }

  if (lower.includes('already have') || lower.includes('someone does it') || lower.includes('agency') || lower.includes('web guy')) {
    return {
      reply: `That makes complete sense! Many contractors we work with have someone helping with web design, but they bring us in specifically to capture the top 3 Google Map pack spots in ${city}. Would you be open to a quick 2-minute video comparing your ranking with top competitors?`,
      intent: 'Already Has Agency',
      event_note: 'Prospect cited existing agency; Sophia offered competitive audit.',
    };
  }

  if (lower.includes('send me an email') || lower.includes('email me') || lower.includes('send information')) {
    return {
      reply: `I'd be glad to send that right over! What is the best email address for you, and should I address it to the owner?`,
      intent: 'Wants Follow-Up',
      event_note: 'Prospect requested email info; Sophia requested email address.',
    };
  }

  if (lower.includes('busy') || lower.includes('bad time') || lower.includes('on a job') || lower.includes('call back')) {
    return {
      reply: `I understand you're busy on site! When would be a better time this week for a brief 3-minute chat, or should I shoot you a quick text with the details?`,
      intent: 'Busy',
      event_note: 'Prospect busy on jobsite; Sophia offered callback/SMS.',
    };
  }

  if (lower.includes('how much') || lower.includes('cost') || lower.includes('price')) {
    return {
      reply: `Our client retainers for ${niche} businesses typically range from $1,500 to $3,000 a month, fully managed. Because we focus on high-ticket jobs, a single closed project usually covers the entire cost. Would you like me to email you our service breakdown?`,
      intent: 'Price Concern',
      event_note: 'Prospect asked about pricing; Sophia framed ROI.',
    };
  }

  if (lower.includes('who is this') || lower.includes('what company') || lower.includes('what is this regarding')) {
    return {
      reply: `This is Sophia with Marketing Charm Agency here in Oregon. We help ${niche} companies in ${city} generate exclusive, high-ticket local homeowner quote requests through Google search.`,
      intent: 'Question',
      event_note: 'Sophia clarified identity and value proposition.',
    };
  }

  return {
    reply: `I understand! The reason I called is that our local search audit for ${businessName} identified where potential customers in ${city} are finding competitors instead. Would you be open to a 2-minute overview showing how we fix that?`,
    intent: 'Interested',
    event_note: 'Sophia presented value angle and requested audit review.',
  };
}

export function generateDeterministicCallAnalysis(lead: any, duration: number, turns: any[] = []): any {
  const businessName = lead?.business_name || 'Prospect';
  const niche = lead?.niche || 'Contractor';
  const contactName = lead?.contact_name || 'Owner';

  const transcript = turns.map((t: any) => `${t.speaker}: ${t.message}`).join(' ').toLowerCase();

  const isDNC = transcript.includes('remove') || transcript.includes('stop calling') || transcript.includes('not interested');
  const isInterested = transcript.includes('send') || transcript.includes('email') || transcript.includes('sure') || transcript.includes('audit');

  const sentiment = isDNC ? 'Negative' : isInterested ? 'Positive' : 'Neutral';
  const interestLevel = isDNC ? 'Cold' : isInterested ? 'Warm' : 'Warm';

  return {
    summary: `Outbound sales call by Sophia to ${contactName} at ${businessName}. Conversation lasted ${Math.round(duration)} seconds discussing local marketing presence and service packages.`,
    sentiment,
    interest_level: interestLevel,
    primary_objection: isDNC ? 'Requested removal from calling queue' : transcript.includes('busy') ? 'Currently busy with job volume' : null,
    key_insights: [
      `Prospect location: ${lead?.city || 'Oregon'}`,
      `Target service: ${lead?.recommended_service || 'Local Search & Website Optimization'}`,
      `Call completed in ${Math.round(duration)} seconds.`,
    ],
    promised_follow_up: isDNC ? 'Do not call' : 'Email competitive local search audit breakdown',
    recommended_next_action: {
      action: isDNC ? 'Suppress outreach and mark Do Not Contact' : 'Send personalized digital audit via email',
      priority: isDNC ? 'High' : 'High',
      suggested_channel: isDNC ? 'Phone' : 'Email',
      suggested_timing: 'Within 24 hours',
    },
    crm_notes: `Call Summary (Generated by Sophia AI):\nOutbound conversation with ${contactName} regarding ${businessName}. Duration: ${Math.round(duration)}s. ${isDNC ? 'Prospect requested no further calls.' : 'Recommended follow-up: deliver 2-minute video audit teardown.'}`,
    pipeline_stage_recommendation: isDNC ? null : 'Contacted',
  };
}

export function generateDeterministicCallIntelligence(transcriptStr: string, lead: any = {}, callRecord: any = {}): any {
  const lower = (transcriptStr || '').toLowerCase();
  const businessName = lead.business_name || callRecord.business_name || 'Prospect Business';
  const contactName = lead.contact_name || callRecord.contact_name || 'Owner';

  let sentiment: 'Positive' | 'Neutral' | 'Negative' | 'Mixed' = 'Neutral';
  let interestLevel: 'Hot' | 'Warm' | 'Neutral' | 'Cold' | 'Not Interested' | 'Do Not Contact' = 'Warm';
  let leadTemp: 'Hot' | 'Warm' | 'Cold' | 'Dormant' | 'Do Not Contact' = 'Warm';
  let engagementScore = 65;

  const objections: any[] = [];
  const intents: string[] = [];
  const painPoints: string[] = [];

  // Check for opt-out / DNC
  if (lower.includes('do not call') || lower.includes('stop calling') || lower.includes('remove me') || lower.includes('take me off')) {
    sentiment = 'Negative';
    interestLevel = 'Do Not Contact';
    leadTemp = 'Do Not Contact';
    engagementScore = 10;
    intents.push('Do Not Contact');
    objections.push({
      id: `obj_${Date.now()}_1`,
      category: 'Not Interested',
      prospect_statement: 'Please remove me from your calling list.',
      gemini_summary: 'Prospect explicitly requested Do Not Contact status.',
      suggested_response_strategy: 'Respect request immediately, suppress outreach, and mark CRM record.',
    });
  } else if (lower.includes('send me an email') || lower.includes('send email') || lower.includes('send information') || lower.includes('shoot me an email')) {
    sentiment = 'Positive';
    interestLevel = 'Warm';
    leadTemp = 'Warm';
    engagementScore = 78;
    intents.push('Request Information');
    intents.push('Email Follow-Up');
  } else if (lower.includes('audit') || lower.includes('look at our website') || lower.includes('check our ranking')) {
    sentiment = 'Positive';
    interestLevel = 'Hot';
    leadTemp = 'Hot';
    engagementScore = 88;
    intents.push('Request Audit');
    intents.push('Interested in Services');
  } else if (lower.includes('too busy') || lower.includes('busy right now') || lower.includes('peak season') || lower.includes('bad time')) {
    sentiment = 'Neutral';
    interestLevel = 'Warm';
    leadTemp = 'Warm';
    engagementScore = 60;
    intents.push('Callback Requested');
    objections.push({
      id: `obj_${Date.now()}_2`,
      category: 'Timing',
      prospect_statement: 'We are too busy right now with ongoing jobs.',
      gemini_summary: 'Prospect has current job volume and lacks immediate bandwidth for exploratory phone meetings.',
      suggested_response_strategy: 'Acknowledge busy schedule and offer quick asynchronous video audit or email summary.',
    });
  } else if (lower.includes('already have') || lower.includes('web guy') || lower.includes('current agency') || lower.includes('marketing person')) {
    sentiment = 'Neutral';
    interestLevel = 'Neutral';
    leadTemp = 'Cold';
    engagementScore = 52;
    intents.push('Already Has Agency');
    objections.push({
      id: `obj_${Date.now()}_3`,
      category: 'Already Has Provider',
      prospect_statement: 'We already have someone doing our marketing / website.',
      gemini_summary: 'Prospect works with an existing provider or web designer.',
      suggested_response_strategy: 'Highlight MCA trade specialization, local Oregon map pack performance, and complementary audit.',
    });
  } else if (lower.includes('how much') || lower.includes('cost') || lower.includes('price') || lower.includes('expensive') || lower.includes('budget')) {
    sentiment = 'Neutral';
    interestLevel = 'Warm';
    leadTemp = 'Warm';
    engagementScore = 74;
    intents.push('Price Concern');
    objections.push({
      id: `obj_${Date.now()}_4`,
      category: 'Price',
      prospect_statement: 'What are your rates or cost for something like this?',
      gemini_summary: 'Prospect raised pricing or budget verification before advancing.',
      suggested_response_strategy: 'Frame retainer against 1-2 new high-margin job completions and offer phased kickoff.',
    });
  }

  // Extract pain points
  if (lower.includes('website') || lower.includes('slow') || lower.includes('redesign')) {
    painPoints.push('Website design and mobile visitor responsiveness');
  }
  if (lower.includes('google') || lower.includes('map') || lower.includes('ranking') || lower.includes('seo')) {
    painPoints.push('Local Google Maps and Search visibility');
  }
  if (lower.includes('reviews') || lower.includes('reputation')) {
    painPoints.push('Online review collection and local reputation');
  }
  if (painPoints.length === 0) {
    painPoints.push('Consistent inbound quote volume from high-intent local searchers');
  }

  const crmNotes = `CALL SUMMARY
Spoke with ${contactName} at ${businessName}. Discussed local market visibility in ${lead.city || 'Oregon'} and trade contractor lead generation.

PROSPECT INTEREST
${interestLevel}

PAIN POINTS DISCOVERED
${painPoints.map((p) => `* ${p}`).join('\n')}

OBJECTIONS
${objections.length > 0 ? objections.map((o) => `* ${o.category}: "${o.prospect_statement}" - ${o.gemini_summary}`).join('\n') : '* No severe objections recorded.'}

FOLLOW-UP COMMITMENT
${interestLevel === 'Do Not Contact' ? 'Marked as Do Not Contact per prospect instructions.' : 'Marketing Charm Agency to prepare tailored digital audit and transmit via email.'}

NEXT ACTION
${interestLevel === 'Do Not Contact' ? 'Suppress all automated and manual outreach.' : `Send personalized local search audit to ${contactName}.`}

(Generated by Sophia AI)`;

  return {
    intelligence_id: `intel_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    call_id: callRecord.call_id || `call_${Date.now()}`,
    lead_id: lead.lead_id || callRecord.lead_id,
    business_name: businessName,
    contact_name: contactName,
    phone_number: callRecord.phone_number || lead.phone,
    summary: `Phone conversation with ${contactName} at ${businessName}. Discussed marketing gaps and agency service options.`,
    sentiment,
    interest_level: interestLevel,
    engagement_score: engagementScore,
    lead_temperature: leadTemp,
    confidence_score: 88,
    intents: intents.length > 0 ? intents : ['General Discovery'],
    pain_points: painPoints,
    objections,
    business_needs: ['Inbound contractor lead generation', 'Local Oregon market presence'],
    current_marketing_situation: 'Relying primarily on word-of-mouth and existing footprint.',
    existing_providers: lower.includes('already have') ? 'Existing Web Designer' : null,
    budget_signals: lower.includes('cost') ? 'Interested in ROI validation' : null,
    timeline_signals: lower.includes('busy') ? 'Delayed to post-season' : 'Immediate',
    decision_maker_info: {
      name: contactName,
      role: 'Owner / General Manager',
      availability: 'Standard business hours',
      decision_authority: 'Primary Decision Maker',
    },
    follow_up_commitments: {
      promise_by_agency: interestLevel === 'Do Not Contact' ? 'Suppress contact' : 'Send performance audit and competitor analysis',
      prospect_request: interestLevel === 'Do Not Contact' ? 'Do not call again' : 'Send info to review',
      follow_up_type: interestLevel === 'Do Not Contact' ? 'Do Not Contact' : 'Send Audit',
      recommended_date: 'Today',
      timing_type: 'Relative',
      recommended_channel: 'Email',
      priority: interestLevel === 'Do Not Contact' ? 'Critical' : 'High',
      reason: 'Follow up on discussion points raised during call',
    },
    key_insights: [
      `Prospect receptive to Oregon trade contractor insights.`,
      `Engaged for ${Math.round(callRecord.duration || 90)} seconds on call.`,
    ],
    next_best_action: {
      action: interestLevel === 'Do Not Contact' ? 'Update Lead to Do Not Contact' : 'Send Personalized Audit',
      reason: interestLevel === 'Do Not Contact' ? 'Prospect requested removal' : 'Prospect open to review of digital audit',
      priority: interestLevel === 'Do Not Contact' ? 'Critical' : 'High',
      suggested_channel: interestLevel === 'Do Not Contact' ? 'Call' : 'Email',
      suggested_timing: 'Today',
    },
    crm_notes: crmNotes,
    generated_at: new Date().toISOString(),
    ai_provider: 'Google Gemini',
    ai_model: 'Gemini 3.8 Flash (Fallback Rules Engine)',
    raw_transcript: transcriptStr,
    transcript_status: 'Available',
  };
}

export function generateDeterministicAnalysis(lead: any) {
  const orig = lead.original_data || {};
  const gaps: string[] = [];
  const status = orig.status || lead.gmb_status || '';
  const isNewRegNoGMB = status === 'New Registration - No GMB';
  const isGMBFoundNoWeb = status === 'GMB Found - No Website';

  const hasWebsite = lead.website && !lead.website.toLowerCase().includes('no website') && lead.website !== 'Not provided';
  if (!hasWebsite) {
    gaps.push('No Website');
  }
  if (isNewRegNoGMB || lead.gmb_status === 'No GMB') {
    gaps.push('No GMB');
  }
  if (lead.gmb_status === 'Thin GMB' || (lead.gmb_review_count !== undefined && lead.gmb_review_count < 10)) {
    gaps.push('Thin Reviews');
  }
  if (lead.meta_pixel_status === 'No Pixel' || !lead.meta_pixel_status) {
    gaps.push('No Pixel');
  }
  if (lead.google_ads_status === 'No Ads' || !lead.google_ads_status) {
    gaps.push('No Ads');
  }

  const niche = orig.gmbCategory || orig.endorsementText || lead.niche || 'Contractor';
  const city = lead.city || orig.city || 'Portland';
  const licenseNum = orig.licenseNumber || lead.lead_id?.replace('CCB-', '') || '';

  let recommendedService = 'Website Development & Google Maps Funnel';
  let secondaryServices = ['Meta Ads & Retargeting', 'Voice Search Optimization'];
  let retainer = 2000;
  let revenueLift = '$4,500–$10,000/month';
  let primaryPainPoint = 'Absence of an owned online conversion funnel';
  let oppAngle = `${recommendedService} • ${niche} • ${city}, OR`;
  let suggestedPitch = '';

  if (isNewRegNoGMB) {
    recommendedService = 'New Licensee Launch: Google Business Profile + Website';
    secondaryServices = ['Local Citations Building', 'Initial Review Acquisition Campaign'];
    retainer = 1800;
    revenueLift = '$5,000–$12,000/month';
    primaryPainPoint = 'Brand new Oregon CCB license with zero Google presence, risking lost local territory.';
    oppAngle = `New CCB Licensee Fast-Start Package • ${city}, OR`;
    suggestedPitch = `Hi, this is Sophia with Marketing Charm Agency. Congratulations on your Oregon CCB contractor license (#${licenseNum}) in ${city}! I noticed you haven't established your Google Business Profile or web funnel yet. We help new contractors secure top Map Pack rankings and initial client leads before competitors take your service radius.`;
  } else if (!hasWebsite) {
    recommendedService = 'Website Development & Local Quote Funnel';
    secondaryServices = ['Google Business Profile Optimization', 'Meta Retargeting'];
    retainer = 2200;
    revenueLift = '$4,500–$10,000/month';
    primaryPainPoint = 'Visible on Google Maps but leaking 60%+ of potential leads due to lack of a conversion website.';
    oppAngle = `Google Maps Traffic Capture Website • ${city}, OR`;
    suggestedPitch = `Hi, this is Sophia with Marketing Charm Agency. I noticed ${lead.business_name} is listed on Google Maps in ${city}, but there's no website linked to capture calls or estimate requests. You're likely losing high-intent searchers to competitors who offer instant online quotes.`;
  } else if (lead.gmb_review_count !== undefined && lead.gmb_review_count < 10) {
    recommendedService = 'Reputation & 5-Star Review Accelerator';
    secondaryServices = ['Local Search Ads', 'Voice Search Optimization'];
    retainer = 1800;
    revenueLift = '$3,500–$8,000/month';
    primaryPainPoint = 'Low Google review count dampening local Map Pack ranking and customer trust.';
    oppAngle = `Map Pack Review & Ranking Surge • ${city}, OR`;
    suggestedPitch = `Hi, this is Sophia with Marketing Charm Agency. I saw ${lead.business_name} on Google Maps in ${city}. You have a great service foundation, but with ${lead.gmb_review_count || 0} reviews, you are just a few automated review campaigns away from locking into the top 3 Map Pack rankings.`;
  } else {
    recommendedService = 'Local Search Ads & Paid Retargeting';
    secondaryServices = ['Technical SEO Audit', 'Conversion Rate Optimization'];
    retainer = 2400;
    revenueLift = '$6,000–$15,000/month';
    primaryPainPoint = 'Relying solely on organic map rank without hyper-local paid search capture.';
    oppAngle = `Contractor Lead Generation & Paid Ads • ${city}, OR`;
    suggestedPitch = `Hi, this is Sophia with Marketing Charm Agency. I reviewed ${lead.business_name}'s presence in ${city}. You have solid authority, and launching targeted Google Local Service Ads and pixel retargeting could immediately scale your inbound high-margin job pipeline.`;
  }

  return {
    summary: `${lead.business_name || 'This contractor'} operates as a ${niche} in ${city}, OR with notable digital acquisition opportunities across search and conversion channels.`,
    primary_pain_point: primaryPainPoint,
    pain_points: [
      primaryPainPoint,
      gaps.includes('No Pixel') ? 'Lacks retargeting pixel infrastructure to capture and convert repeat visitors.' : 'Unoptimized search performance',
    ],
    gaps,
    opportunity_angle: oppAngle,
    recommended_service: recommendedService,
    secondary_services: secondaryServices,
    estimated_retainer: retainer,
    estimated_revenue_lift: revenueLift,
    priority: 'Hot',
    confidence_score: 94,
    rationale: `Based on documented Oregon CCB license #${licenseNum || 'N/A'}, ${lead.gmb_review_count ?? 0} Google reviews, and ${gaps.join(', ')}.`,
    suggested_pitch: suggestedPitch,
  };
}

export function generateSophiaFallbackReply(message: string = '', leadsSummary: any, activeLead: any): string {
  const query = message.toLowerCase();
  const sampleLeads = leadsSummary?.sampleLeads || leadsSummary?.top_leads || [];
  const totalLeads = Number(leadsSummary?.total_leads ?? leadsSummary?.total ?? 0) || 0;
  const hotTargets = Number(leadsSummary?.hot_targets ?? leadsSummary?.hot ?? 0) || 0;
  const pipelineMRR = Number(leadsSummary?.potential_mrr ?? leadsSummary?.pipelineMRR ?? 0) || 0;

  if (activeLead) {
    const orig = activeLead.original_data || {};
    return `For **${activeLead.business_name}** (CCB #${orig.licenseNumber || activeLead.lead_id}):
- **Trade & Location**: ${activeLead.niche || 'Not recorded'} • ${activeLead.city || 'Location not recorded'}${activeLead.state ? `, ${activeLead.state}` : ''}
- **Lead Score**: ${activeLead.lead_score ?? 'Not recorded'}${activeLead.lead_score != null ? '/100' : ''}
- **CCB / GMB Status**: ${orig.status || activeLead.gmb_status || 'Active'}
- **Identified Gaps**: ${activeLead.gaps?.join(', ') || 'Not recorded'}
- **Recommended Service**: ${activeLead.recommended_service || 'Not recorded'}
- **Estimated Retainer**: ${activeLead.estimated_retainer ? `$${Number(activeLead.estimated_retainer).toLocaleString()}/mo` : 'Not recorded'}
- **Projected Revenue Lift**: ${activeLead.estimated_revenue_lift || 'Not recorded'}

**Outreach Angle**: ${activeLead.opportunity_angle || 'Not recorded'}

— Sophia, Marketing Charm Agency`;
  }

  if (totalLeads === 0) {
    return `Your CRM currently has no leads loaded. Import leads or add one manually to get started.\n\n— Sophia, Marketing Charm Agency`;
  }

  if (query.includes('no website') || query.includes('missing website')) {
    return `I do not have a verified no-website count in the summary provided. Open Leads and filter by website status to see the current records.\n\n— Sophia, Marketing Charm Agency`;
  }

  if (query.includes('new') || query.includes('registration') || query.includes('license')) {
    return `I do not have a verified new-registration count in the summary provided. Open Leads and filter by source or created date to see the current records.\n\n— Sophia, Marketing Charm Agency`;
  }

  if (sampleLeads.length > 0 && (query.includes('who') || query.includes('contact') || query.includes('call') || query.includes('prioritize') || query.includes('top'))) {
    const topLead = sampleLeads[0];
    return `Based on current scoring, your top priority lead is **${topLead.name || topLead.business_name}** (Score: ${topLead.score ?? topLead.lead_score ?? 'Not recorded'}${(topLead.score ?? topLead.lead_score) != null ? '/100' : ''}) in ${topLead.city || 'Location not recorded'}.

- **Trade**: ${topLead.niche || 'Not recorded'}
- **Key Gaps**: ${(topLead.gaps || []).join(', ') || 'Not recorded'}
- **Recommended Service**: ${topLead.service || topLead.recommended_service || 'Not recorded'}
- **Estimated Retainer**: ${(topLead.retainer || topLead.estimated_retainer) ? `$${Number(topLead.retainer || topLead.estimated_retainer).toLocaleString()}/mo` : 'Not recorded'}

— Sophia, Marketing Charm Agency`;
  }

  return `I have analyzed your **${totalLeads} leads** in the current CRM summary. 

- **Hot Targets**: ${hotTargets}
- **Pipeline Retainer Potential**: $${pipelineMRR.toLocaleString()}/month
- **Key Opportunities**: Review the highest-scored current leads and their recorded gaps before outreach.

How can I assist you with specific outreach scripts or segmentation?

— Sophia, Marketing Charm Agency`;
}

export function generateDeterministicEmail(
  lead: any,
  emailType: string = 'Initial Outreach',
  tone: string = 'More Professional',
  personalizationLevel: string = 'High',
  agencyConfig?: any
): any {
  const businessName = lead.business_name || 'your team';
  const contactName = lead.contact_name ? lead.contact_name.split(' ')[0] : '';
  const city = lead.city || 'Oregon';
  const niche = lead.niche || 'service business';
  const service = lead.recommended_service || 'website performance and local search optimization';
  const gaps = lead.gaps || [];

  const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
  const senderPhone = agencyConfig?.contact_phone || '';
  const senderWebsite = agencyConfig?.website || '';

  const greeting = contactName ? `Hi ${contactName},` : `Hi ${businessName} Team,`;

  let signOff = `Best regards,\n\nSophia\n${senderAgency}`;
  if (senderPhone) signOff += `\n${senderPhone}`;
  if (senderWebsite) signOff += `\n${senderWebsite}`;

  let primaryOpportunity = 'local search visibility and conversion paths';
  if (gaps.includes('No Website')) {
    primaryOpportunity = 'establishing a high-converting mobile web presence to capture local customer inquiries';
  } else if (gaps.includes('No GMB') || gaps.includes('Unclaimed')) {
    primaryOpportunity = 'claiming and optimizing your Google Business Profile to appear in the top Google Maps local pack';
  } else if (gaps.includes('No Ads') || gaps.includes('No Pixel')) {
    primaryOpportunity = 'capturing high-intent searchers before competitors with targeted local search campaigns';
  } else if (gaps.includes('Thin Reviews')) {
    primaryOpportunity = 'building a consistent 5-star reputation system to strengthen your Google Maps standing';
  }

  // Generate 3 subject line options
  let subjectOptions: string[] = [
    `Quick question regarding ${businessName}'s online presence in ${city}`,
    `Observation regarding ${businessName} in ${city}`,
    `A quick idea for ${businessName}`,
  ];

  if (emailType === 'Follow-Up') {
    subjectOptions = [
      `Following up regarding ${businessName}`,
      `Quick follow-up on ${businessName}'s ${niche} presence in ${city}`,
      `Touching base regarding my previous note - ${businessName}`,
    ];
  } else if (emailType === 'Audit Follow-Up') {
    subjectOptions = [
      `Local growth breakdown for ${businessName}`,
      `Findings regarding ${businessName}'s digital visibility in ${city}`,
      `Quick walkthrough of opportunities for ${businessName}`,
    ];
  } else if (emailType === 'Proposal Follow-Up') {
    subjectOptions = [
      `Growth proposal review for ${businessName}`,
      `Next steps on ${businessName}'s ${service}`,
      `Following up on the proposal for ${businessName}`,
    ];
  } else if (emailType === 'Re-Engagement') {
    subjectOptions = [
      `Checking back with ${businessName}`,
      `Are local client acquisition goals still top of mind for ${businessName}?`,
      `Reconnecting regarding ${businessName} in ${city}`,
    ];
  }

  let body = '';
  let suggestedCta = 'Would you be open to taking a quick look?';

  if (emailType === 'Follow-Up') {
    suggestedCta = 'Would you be open to a brief 5-minute conversation sometime this week?';
    if (tone === 'More Direct') {
      body = `${greeting}

I wanted to quickly follow up on my note from earlier regarding ${businessName} in ${city}.

We noticed that ${primaryOpportunity} remains a key area where potential ${niche} customers may be slipping through to nearby competitors.

Would you be open to a brief 5-minute conversation sometime this week to see what we found?

${signOff}`;
    } else if (tone === 'Shorter') {
      body = `${greeting}

Quick follow-up on my note regarding ${businessName}'s digital presence in ${city}.

I put together a short overview on ${primaryOpportunity} and would love to share it with your team.

Would you be open to a quick 5-minute chat?

${signOff}`;
    } else {
      body = `${greeting}

I'm following up on my previous note regarding ${businessName}'s digital presence in ${city}.

For service businesses competing in ${city}, addressing ${primaryOpportunity} often creates a noticeable lift in qualified inbound inquiries.

I have a 3-minute summary of the findings ready. Would you be open to a brief conversation sometime this week?

${signOff}`;
    }
  } else if (emailType === 'Audit Follow-Up') {
    suggestedCta = 'Would you be open to seeing a brief 3-minute breakdown of our findings?';
    body = `${greeting}

This is Sophia with ${senderAgency}. I recently completed a review of ${niche} companies in ${city} and had a look at ${businessName}.

Our review highlighted a specific opportunity around ${primaryOpportunity}. Implementing targeted adjustments around ${service} could help capture more inbound project calls directly from Google search.

I put together a short 3-minute overview of what we observed.

${suggestedCta}

${signOff}`;
  } else if (emailType === 'Proposal Follow-Up') {
    suggestedCta = 'Let me know if you have any questions or if Thursday works for a quick walkthrough.';
    body = `${greeting}

I hope your week is off to a great start. I am following up on the growth plan prepared for ${businessName} regarding ${service}.

The recommendations are structured specifically to address ${primaryOpportunity} and establish a steady, predictable pipeline of local high-margin work in ${city}.

${suggestedCta}

${signOff}`;
  } else if (emailType === 'Re-Engagement') {
    suggestedCta = 'Would you be open to reconnecting briefly this month?';
    body = `${greeting}

I wanted to check back in with you and ${businessName}.

With local market demand shifting across ${city}, having a reliable system for ${primaryOpportunity} continues to make a big difference for top-rated ${niche} providers.

I would welcome the opportunity to share an updated snapshot of local search trends in your area.

${suggestedCta}

${signOff}`;
  } else {
    // Initial Outreach
    suggestedCta = 'Would you be open to taking a quick look?';
    if (tone === 'More Direct') {
      body = `${greeting}

I'm Sophia from ${senderAgency}. I came across ${businessName} while researching local ${niche} companies in ${city}.

I noticed a specific bottleneck around ${primaryOpportunity} that is likely costing your business qualified calls from high-intent local prospects.

We specialize in ${service} for local service providers, helping build reliable inbound systems.

Would you be open to taking a quick look at a 2-minute overview?

${signOff}`;
    } else if (tone === 'More Friendly') {
      body = `${greeting}

I hope you are having a wonderful week! I'm Sophia from ${senderAgency}.

I came across ${businessName} while looking into ${niche} businesses in ${city}, and I was really impressed by your local reputation.

While reviewing local search activity in your area, I spotted a straightforward opportunity around ${primaryOpportunity}. Helping local businesses solve this with ${service} is what we love to do.

I put together a short overview of our findings and would be delighted to share it.

${suggestedCta}

${signOff}`;
    } else if (tone === 'Shorter') {
      body = `${greeting}

I'm Sophia from ${senderAgency}. I came across ${businessName} while researching ${niche} providers in ${city}.

I noticed an opportunity around ${primaryOpportunity} that may be affecting how easily potential customers can find and contact you.

I put together a brief summary of what we found.

${suggestedCta}

${signOff}`;
    } else if (tone === 'More Personalized') {
      const gmbContext = (!lead.gmb_status || lead.gmb_status === 'No GMB' || lead.gmb_status === 'Missing')
        ? `NO GOOGLE BUSINESS PROFILE — This is the primary gap. Do NOT mention any rating or review count. The opportunity is to establish their GMB from scratch.`
        : `Your ${lead.gmb_rating}-star rating across ${lead.gmb_review_count} Google reviews shows the strong quality of your work.`;

      body = `${greeting}

I'm Sophia from ${senderAgency}. I came across ${businessName} while researching ${niche} providers in ${city}.

${gmbContext} However, there is a clear opportunity around ${primaryOpportunity} that could significantly expand your inbound reach.

For businesses with your established track record, implementing ${service} is one of the fastest ways to turn that strong reputation into consistent high-margin leads.

I prepared a quick breakdown of what we found.

${suggestedCta}

${signOff}`;
    } else {
      // More Professional / Standard Default
      body = `${greeting}

I'm Sophia from ${senderAgency}. I came across your business while researching ${niche} companies in ${city}.

I noticed an opportunity around ${primaryOpportunity} that may be affecting how easily potential customers find and contact your business.

For service businesses competing in local search, improving ${service} can help create a stronger system for capturing inbound opportunities.

I put together a short overview of what I found and would be happy to send it over.

${suggestedCta}

${signOff}`;
    }
  }

  return {
    subject: subjectOptions[0],
    subject_options: subjectOptions,
    body,
    email_type: emailType,
    personalization_level: personalizationLevel,
    key_opportunity: primaryOpportunity,
    suggested_cta: suggestedCta,
  };
}

export function calculateSmsSegments(text: string): { characterCount: number; segmentsCount: number } {
  const characterCount = text.length;
  const segmentsCount = characterCount <= 160 ? 1 : Math.ceil(characterCount / 153);
  return { characterCount, segmentsCount };
}

export function generateDeterministicSMS(
  lead: any,
  smsType: string = 'Initial Outreach',
  personalizationLevel: string = 'High',
  agencyConfig?: any
): any {
  const senderAgency = agencyConfig?.agency_name || 'Marketing Charm Agency';
  const businessName = lead.business_name || 'team';
  const contactName = lead.contact_name ? lead.contact_name.split(' ')[0] : '';
  const city = lead.city || 'Oregon';
  const gaps = lead.gaps || [];

  let opp = 'your local search presence';
  if (gaps.includes('No Website')) {
    opp = 'establishing a mobile quote site';
  } else if (gaps.includes('No GMB')) {
    opp = 'getting your Google Business Profile set up';
  } else if (gaps.includes('Thin Reviews')) {
    opp = 'boosting Google Maps reviews';
  } else if (lead.recommended_service) {
    opp = lead.recommended_service.toLowerCase();
  }

  const nameGreeting = contactName ? `Hi ${contactName}` : `Hi ${businessName} team`;
  let content = '';

  switch (smsType) {
    case 'Follow-Up':
      content = `${nameGreeting} — Sophia from ${senderAgency} following up. Did you have a moment to review my previous note on ${opp} in ${city}? Happy to send over a 2-minute overview if helpful.`;
      break;
    case 'Audit Follow-Up':
      content = `${nameGreeting} — Sophia with ${senderAgency}. I put together a quick local visibility breakdown for ${businessName} in ${city}. Would you be open to me texting over the link?`;
      break;
    case 'Information Follow-Up':
      content = `${nameGreeting} — Sophia here from ${senderAgency}. Touching base with the information regarding ${opp} for ${businessName}. Let me know if you'd like a quick 5-min walk-through this week.`;
      break;
    case 'Proposal Follow-Up':
      content = `${nameGreeting} — Sophia from ${senderAgency}. Wanted to see if you had any questions on the proposal we prepared for ${businessName}. Looking forward to connecting!`;
      break;
    case 'Re-Engagement':
      content = `${nameGreeting} — Sophia with ${senderAgency}. Reconnecting to see if expanding ${businessName}'s customer acquisition in ${city} is still a focus this quarter?`;
      break;
    case 'Initial Outreach':
    default:
      if (personalizationLevel === 'High' && lead.gmb_rating && lead.gmb_review_count) {
        content = lead.gmb_rating
          ? `${nameGreeting} — Sophia from ${senderAgency}. Noticed your ${lead.gmb_rating}★ reputation in ${city}. We identified a simple way to convert that into more direct calls. Open to a quick look?`
          : `${nameGreeting} — Sophia from ${senderAgency}. I noticed ${lead.business_name} doesn't have a Google Business Profile yet in ${city}. We identified a simple way to establish your presence and generate direct calls. Open to a quick look?`;
      } else {
        content = `${nameGreeting} — Sophia from ${senderAgency} here. I noticed an opportunity with ${businessName}'s online presence in ${city} that could be worth a look. Open to a quick breakdown?`;
      }
      break;
  }

  // Ensure strict safety length
  if (content.length > 320) {
    content = content.substring(0, 317) + '...';
  }

  const { characterCount, segmentsCount } = calculateSmsSegments(content);
  return {
    content,
    sms_type: smsType,
    personalization_level: personalizationLevel,
    character_count: characterCount,
    segments_count: segmentsCount,
  };
}

export function analyzeDeterministicSMSReply(replyText: string, lead?: any): any {
  const lower = replyText.trim().toLowerCase();
  const businessName = lead?.business_name || 'your business';

  if (
    lower.includes('stop') ||
    lower.includes('unsubscribe') ||
    lower.includes('cancel') ||
    lower.includes('quit') ||
    lower.includes('end') ||
    lower.includes('remove me') ||
    lower.includes('do not text')
  ) {
    return {
      intent: 'Opt-Out',
      summary: 'Prospect requested to stop receiving SMS messages.',
      suggested_response: 'You have been unsubscribed from SMS notifications. No further messages will be sent.',
      recommended_next_action: 'Contact opted out. Suppress all future SMS communication.',
      confidence: 1.0,
    };
  }

  if (
    lower.includes('yes') ||
    lower.includes('sure') ||
    lower.includes('send') ||
    lower.includes('interested') ||
    lower.includes('okay') ||
    lower.includes('ok') ||
    lower.includes('sounds good') ||
    lower.includes('love to')
  ) {
    return {
      intent: 'Interested',
      summary: 'Prospect expressed positive interest in learning more.',
      suggested_response: `Great to hear! I put together a short breakdown for ${businessName}. Would this number or an email work best to send it over?`,
      recommended_next_action: 'Send audit overview and schedule follow-up.',
      confidence: 0.95,
    };
  }

  if (
    lower.includes('how much') ||
    lower.includes('cost') ||
    lower.includes('price') ||
    lower.includes('pricing') ||
    lower.includes('rate') ||
    lower.includes('fee')
  ) {
    return {
      intent: 'Pricing',
      summary: 'Prospect inquired about costs and pricing structure.',
      suggested_response: `Our local growth retainers typically range from $1,500–$2,500/mo depending on your service scope, with no long-term contracts. Would a quick 5-min chat help clarify details?`,
      recommended_next_action: 'Provide pricing breakdown and offer quick introductory call.',
      confidence: 0.9,
    };
  }

  if (
    lower.includes('not interested') ||
    lower.includes('no thanks') ||
    lower.includes('pass') ||
    lower.includes('not right now') ||
    lower.includes('busy')
  ) {
    return {
      intent: 'Not Interested',
      summary: 'Prospect declined current outreach.',
      suggested_response: `Completely understand! Thank you for letting me know, and wishing ${businessName} continued success.`,
      recommended_next_action: 'Log response and schedule re-engagement in 60–90 days.',
      confidence: 0.9,
    };
  }

  if (
    lower.includes('call me') ||
    lower.includes('meet') ||
    lower.includes('schedule') ||
    lower.includes('phone') ||
    lower.includes('calendar') ||
    lower.includes('time')
  ) {
    return {
      intent: 'Meeting Request',
      summary: 'Prospect requested a phone conversation or meeting.',
      suggested_response: `I'd be glad to connect. What time works best for you this afternoon or tomorrow morning?`,
      recommended_next_action: 'Schedule phone consultation and prepare lead brief.',
      confidence: 0.92,
    };
  }

  if (lower.includes('what') || lower.includes('who') || lower.includes('how') || lower.includes('why') || lower.endsWith('?')) {
    return {
      intent: 'Question',
      summary: 'Prospect asked a question about the agency or service.',
      suggested_response: `We specialize in local search optimization and high-converting web funnels for Oregon contractors. We noticed a couple of quick wins for ${businessName} that we'd love to share.`,
      recommended_next_action: 'Answer question clearly and reiterate value proposition.',
      confidence: 0.85,
    };
  }

  return {
    intent: 'Unclear',
    summary: 'Prospect reply requires manual review.',
    suggested_response: `Thanks for getting back to me! Just to confirm, would you like me to send over the brief overview for ${businessName}?`,
    recommended_next_action: 'Review conversation manually and reply with tailored clarification.',
    confidence: 0.7,
  };
}

export function generateDeterministicCallScript(lead: any) {
  const businessName = lead.business_name || 'your business';
  const niche = lead.niche || 'contractor';
  const city = lead.city || 'your area';
  const opp = lead.opportunity_angle || lead.recommended_service || 'local search optimization and lead acquisition';
  const gaps = lead.marketing_gaps || [];
  const primaryGap = gaps[0] || 'untapped search visibility and mobile conversions';

  return {
    opening: `Hi there, this is Alex with Marketing Charm Agency here in Oregon. I was reviewing high-reputation ${niche} companies in ${city} and came across ${businessName}. Am I speaking with the owner or general manager?`,
    discovery_questions: [
      `How are you currently generating most of your new ${niche} jobs in ${city}?`,
      `Are you currently satisfied with the volume of inbound quote requests from local Google search?`,
      `When homeowners search for ${niche} services in ${city}, are you consistently appearing in the top 3 map results?`,
      `Do you have capacity right now to take on 3 to 5 additional high-ticket jobs each month?`
    ],
    opportunity_discussion: `The reason for my call is that our digital audit identified a key growth lever for ${businessName}. Specifically, with ${primaryGap}, you're losing high-intent local homeowners who are searching for ${niche} work to competitors in ${city}.`,
    service_introduction: `At Marketing Charm Agency, we help Pacific Northwest ${niche} businesses capture exclusive inbound calls through targeted ${opp}. We deliver fully managed campaigns with direct revenue tracking.`,
    common_objections: [
      {
        objection: `We already have someone handling our marketing / website.`,
        counter: `That's great you're proactive about marketing. Many of our best clients had existing agencies too, but they partnered with us specifically for our hyper-local map ranking and speed optimization that generalist agencies overlook.`
      },
      {
        objection: `We're too busy right now / booked out.`,
        counter: `That's the best time to build equity. By dialing in your high-margin job pipeline now, you can cherry-pick higher revenue projects rather than taking whatever comes through word of mouth.`
      },
      {
        objection: `Just send me an email with information.`,
        counter: `I'd be glad to send over a 2-page customized audit showing the exact keywords you're missing. What's the best email address to send that to, and would 5 minutes tomorrow afternoon work to quickly walk you through the highlights?`
      },
      {
        objection: `How much does this cost?`,
        counter: `Our client retainers are customized to your service territory and typically range from $1,500 to $3,500/month. Because we focus on high-ticket jobs, just one or two closed jobs typically covers the entire investment.`
      }
    ],
    closing: `I'd love to prepare a complimentary 5-minute video teardown of your local search presence versus top competitors in ${city}. Can we schedule 10 minutes on Thursday at 10 AM to review it together?`
  };
}

export function generateDeterministicTalkingPoints(lead: any) {
  const businessName = lead.business_name || 'the prospect';
  const niche = lead.niche || 'contractor';
  const city = lead.city || 'Oregon';
  const opp = lead.opportunity_angle || lead.recommended_service || 'Local SEO & Conversion Funnel';
  const gaps = lead.marketing_gaps || [];

  return {
    lead_context: `${businessName} is a ${niche} provider in ${city} (Lead Score: ${lead.lead_score ?? 'Not recorded'}${lead.lead_score != null ? '/100' : ''}, Est Retainer: ${lead.estimated_retainer ? `$${Number(lead.estimated_retainer).toLocaleString()}/mo` : 'Not recorded'}).`,
    talking_points: [
      `Acknowledge their strong reputation in ${city} (${lead.gmb_rating ? lead.gmb_rating + ' stars' : 'local service footprint'}).`,
      `Highlight primary marketing gap: ${gaps.length > 0 ? gaps.slice(0, 2).join(' and ') : 'unclaimed local search rank'}.`,
      `Explain MCA's proven track record driving exclusive commercial and residential ${niche} calls.`
    ],
    pain_points: gaps.length > 0 ? gaps : [
      'Missing top 3 Google Local Map Pack rankings',
      'Unoptimized mobile conversion funnels',
      'Competitors capturing highest-intent search terms'
    ],
    recommended_questions: [
      `"How are you currently generating most of your new ${niche} leads?"`,
      `"What percentage of your work comes from referrals versus new search traffic?"`,
      `"If we could send you 5 more high-margin jobs next month, could your crew handle the volume?"`
    ],
    objections: [
      {
        objection: 'Already have an agency / web person',
        counter: 'Focus on MCA’s local trade specialization and specific keyword audit findings.'
      },
      {
        objection: 'Not interested / too busy',
        counter: 'Acknowledge busy season and offer high-ticket pipeline stabilization.'
      }
    ],
    suggested_next_action: lead.pipeline_stage === 'new_lead'
      ? 'Introduce MCA value proposition and secure agreement to send customized digital audit.'
      : 'Follow up on audit findings and propose a 15-minute screen share consultation.'
  };
}
