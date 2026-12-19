import React, { useState, useEffect } from 'react';
import { COUNTRIES } from '../data/countries';
import { X, Plus, Sparkles, Building, Phone, Mail, Globe, MapPin, ShieldCheck, DollarSign, Star, FileText, AlertTriangle, ExternalLink } from 'lucide-react';
import { Lead, PipelineStage } from '../types';
import { calculateLeadScore } from '../services/scoringService';
import { validateYelpUrl, YELP_URL_PLACEHOLDER } from '../utils/yelpUrl';
import { findDuplicateMatches } from '../utils/leadDeduplication';
import { checkLeadDuplicateRemote, LeadDuplicateError } from '../services/leadService';

interface AddLeadModalProps {
  isOpen: boolean;
  onClose: () => void;
  existingLeads?: Lead[];
  onAddLead: (lead: Lead, options?: { allowPossibleDuplicate?: boolean }) => Promise<any> | void;
  onOpenExistingLead?: (leadRef: { id?: number | string; lead_id?: string }) => void;
}

interface DuplicateAlertState {
  classification: 'confirmed' | 'possible';
  businessName: string;
  serialNo: string;
  leadId: string;
  pipelineStage: string;
  matchReason: string;
  existingLeadRef: { id?: number | string; lead_id?: string };
}

export const AddLeadModal: React.FC<AddLeadModalProps> = ({
  isOpen,
  onClose,
  existingLeads = [],
  onAddLead,
  onOpenExistingLead,
}) => {
  // Core Business Info
  const [businessName, setBusinessName] = useState('');
  const [contactName, setContactName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [website, setWebsite] = useState('');
  const [yelpUrl, setYelpUrl] = useState('');

  // Classification & Licensing
  const [industry, setIndustry] = useState('Contractor');
  const [serviceCategory, setServiceCategory] = useState('Residential & Commercial');
  const [niche, setNiche] = useState('General Contractor');
  const [ccbLicenseNumber, setCcbLicenseNumber] = useState('');

  // Location
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('Portland');
  const [county, setCounty] = useState('Multnomah');
  const [state, setState] = useState('OR');
  const [postalCode, setPostalCode] = useState('97201');
  const [country, setCountry] = useState('USA');

  // Digital Presence & Audit Indicators
  const [websiteStatus, setWebsiteStatus] = useState<'Active' | 'No Website' | 'Slow / Unreachable Server'>('Active');
  const [gmbStatus, setGmbStatus] = useState<'Established' | 'Thin GMB' | 'Unclaimed' | 'No GMB'>('Established');
  const [gmbRating, setGmbRating] = useState('4.6');
  const [gmbReviews, setGmbReviews] = useState('18');
  const [googleAdsStatus, setGoogleAdsStatus] = useState<'Active' | 'No Ads'>('No Ads');
  const [metaPixelStatus, setMetaPixelStatus] = useState<'Installed' | 'No Pixel'>('No Pixel');

  // Commercial & Pipeline
  const [pipelineStage, setPipelineStage] = useState<PipelineStage>('New Lead');
  const [leadSource, setLeadSource] = useState('Manual Intake');
  const [estimatedRetainer, setEstimatedRetainer] = useState('');
  const [isHotTarget, setIsHotTarget] = useState(false);
  const [recommendedService, setRecommendedService] = useState('SEO & GMB Optimization');
  const [opportunityAngle, setOpportunityAngle] = useState('');
  const [initialNote, setInitialNote] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [yelpUrlError, setYelpUrlError] = useState<string | null>(null);
  const [duplicateAlert, setDuplicateAlert] = useState<DuplicateAlertState | null>(null);

  useEffect(() => {
    if (isOpen) {
      setDuplicateAlert(null);
      setErrorMessage(null);
      setYelpUrlError(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const buildCompleteLead = (): Lead | null => {
    const yelpCheck = validateYelpUrl(yelpUrl);
    if (!yelpCheck.valid) {
      const msg = yelpCheck.error || 'Please enter a valid HTTPS Yelp business URL.';
      setYelpUrlError(msg);
      setErrorMessage(msg);
      return null;
    }

    setYelpUrlError(null);
    setErrorMessage(null);

    const rating = parseFloat(gmbRating) || 0;
    const reviews = parseInt(gmbReviews, 10) || 0;
    const retainer = parseInt(estimatedRetainer, 10) || 0;

    // Detect marketing gaps
    const gaps: string[] = [];
    if (websiteStatus === 'No Website' || !website.trim()) {
      gaps.push('No Website');
    } else if (websiteStatus === 'Slow / Unreachable Server') {
      gaps.push('Slow / Unreachable Server');
    }
    if (metaPixelStatus === 'No Pixel') gaps.push('No Pixel');
    if (googleAdsStatus === 'No Ads') gaps.push('No Ads');
    if (reviews < 10) gaps.push('Thin Reviews');
    if (gmbStatus === 'No GMB' || gmbStatus === 'Unclaimed') gaps.push('Unclaimed GMB Profile');

    let effectiveService = recommendedService;
    if (!effectiveService || effectiveService === 'SEO & GMB Optimization') {
      if (gaps.includes('No Website')) {
        effectiveService = 'Website Development + Voice Search Optimization';
      } else if (gaps.includes('Slow / Unreachable Server')) {
        effectiveService = 'Website SEO & Technical Optimization';
      } else if (gaps.includes('No Ads')) {
        effectiveService = 'Local Search Ads & Retargeting';
      } else if (gaps.includes('Thin Reviews')) {
        effectiveService = 'Reputation & Review Booster';
      }
    }

    const effectiveAngle =
      opportunityAngle.trim() ||
      `${effectiveService} • ${niche} • ${city}, ${state}${ccbLicenseNumber ? ` (CCB #${ccbLicenseNumber})` : ''}`;

    const uniqueId = ccbLicenseNumber.trim()
      ? `CCB-${ccbLicenseNumber.trim()}`
      : `MCA-${Date.now().toString().slice(-4)}${Math.floor(Math.random() * 900 + 100)}`;

    const fullAddress = address.trim() ? address.trim() : `${city}, ${state} ${postalCode}`;
    const mapsUrl = `https://maps.google.com/?q=${encodeURIComponent(businessName.trim() + ' ' + city)}`;

    const partialLead: Partial<Lead> = {
      lead_id: uniqueId,
      business_name: businessName.trim(),
      contact_name: contactName.trim() || businessName.trim(),
      phone: phone.trim() || 'Not provided',
      phone_e164: phone.trim() || 'Not provided',
      email: email.trim() || 'Not provided',
      website: websiteStatus === 'No Website' ? 'No Website' : website.trim() || 'Not provided',
      yelp_url: yelpCheck.normalized,
      industry,
      service_category: serviceCategory,
      niche,
      ccb_license_number: ccbLicenseNumber.trim() || undefined,
      address: fullAddress,
      city,
      county,
      state,
      country,
      postal_code: postalCode,
      gmb_status: gmbStatus,
      gmb_rating: rating,
      gmb_review_count: reviews,
      google_maps_url: mapsUrl,
      website_status: websiteStatus,
      google_ads_status: googleAdsStatus,
      meta_pixel_status: metaPixelStatus,
      seo_status: 'Average',
      gaps,
      opportunity_angle: effectiveAngle,
      recommended_service: effectiveService,
      secondary_services: ['Meta Ads & Retargeting', 'Voice Search Optimization'],
      estimated_retainer: retainer,
      estimated_revenue_lift: `$${(retainer * 2).toLocaleString()}–$${(retainer * 4.5).toLocaleString()}/mo`,
      pipeline_stage: pipelineStage,
      lead_source: leadSource,
      owner: 'Sophia (AI Sales Rep)',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      notes: initialNote.trim()
        ? [
            {
              id: `note-${Date.now()}`,
              timestamp: new Date().toISOString(),
              author: 'Agency User',
              content: initialNote.trim(),
              activity_type: 'Note',
            },
          ]
        : [],
      original_data: {
        'Business Name': businessName.trim(),
        'Contact Name': contactName.trim(),
        City: city,
        County: county,
        Phone: phone.trim(),
        Email: email.trim(),
        'Website URL': websiteStatus === 'No Website' ? 'No Website' : website.trim(),
        'Yelp URL': yelpCheck.normalized || '',
        'CCB License': ccbLicenseNumber.trim(),
        Source: leadSource,
      },
    };

    const scoring = calculateLeadScore(partialLead);
    return {
      ...partialLead,
      lead_score: scoring.score,
      score_breakdown: scoring.breakdown,
      is_hot_target: isHotTarget || scoring.isHot,
    } as Lead;
  };

  const submitLead = async (allowPossibleDuplicate: boolean) => {
    if (!businessName.trim() || isSubmitting) return;
    const completeLead = buildCompleteLead();
    if (!completeLead) return;

    setDuplicateAlert(null);
    setIsSubmitting(true);

    try {
      // 1. Check entire loaded database locally first for instant feedback
      const localCheck = findDuplicateMatches(completeLead, existingLeads);
      if (localCheck.hasConfirmedDuplicate && localCheck.confirmedMatch) {
        const m = localCheck.confirmedMatch;
        setDuplicateAlert({
          classification: 'confirmed',
          businessName: m.businessName || 'Existing Lead',
          serialNo: m.serialNo || String(m.leadId || 'N/A'),
          leadId: m.leadId || m.serialNo || '',
          pipelineStage: m.leadStatus || 'New Lead',
          matchReason: m.reason,
          existingLeadRef: {
            id: m.existingLead?.id ?? undefined,
            lead_id: m.leadId,
          },
        });
        return;
      }

      if (!allowPossibleDuplicate && localCheck.hasPossibleDuplicate && localCheck.possibleMatches[0]) {
        const m = localCheck.possibleMatches[0];
        setDuplicateAlert({
          classification: 'possible',
          businessName: m.businessName || 'Existing Lead',
          serialNo: m.serialNo || String(m.leadId || 'N/A'),
          leadId: m.leadId || m.serialNo || '',
          pipelineStage: m.leadStatus || 'New Lead',
          matchReason: m.reason,
          existingLeadRef: {
            id: m.existingLead?.id ?? undefined,
            lead_id: m.leadId,
          },
        });
        return;
      }

      // 2. Global server-side check against full database
      try {
        const remoteCheck = await checkLeadDuplicateRemote(completeLead);
        if (remoteCheck?.isDuplicate && remoteCheck.classification === 'confirmed' && remoteCheck.existingLead) {
          const ex = remoteCheck.existingLead;
          setDuplicateAlert({
            classification: 'confirmed',
            businessName: ex.business_name || ex.businessName || 'Existing Lead',
            serialNo: String(remoteCheck.serialNo || ex.id || ex.lead_id || ex.leadId || 'N/A'),
            leadId: ex.lead_id || ex.leadId || '',
            pipelineStage: ex.pipeline_stage || ex.status || 'New Lead',
            matchReason: remoteCheck.matchReason || 'Matches existing record in database',
            existingLeadRef: { id: ex.id, lead_id: ex.lead_id || ex.leadId },
          });
          return;
        }
        if (
          !allowPossibleDuplicate &&
          remoteCheck?.isDuplicate &&
          remoteCheck.classification === 'possible' &&
          remoteCheck.existingLead
        ) {
          const ex = remoteCheck.existingLead;
          setDuplicateAlert({
            classification: 'possible',
            businessName: ex.business_name || ex.businessName || 'Existing Lead',
            serialNo: String(remoteCheck.serialNo || ex.id || ex.lead_id || ex.leadId || 'N/A'),
            leadId: ex.lead_id || ex.leadId || '',
            pipelineStage: ex.pipeline_stage || ex.status || 'New Lead',
            matchReason: remoteCheck.matchReason || 'Possible shared contact identifier',
            existingLeadRef: { id: ex.id, lead_id: ex.lead_id || ex.leadId },
          });
          return;
        }
      } catch {
        // Proceed to POST /api/leads which enforces atomic DB-level duplicate rejection
      }

      await onAddLead(completeLead, { allowPossibleDuplicate });
      onClose();
    } catch (err: any) {
      const dupErr = err as LeadDuplicateError;
      if (dupErr?.duplicate && dupErr.existingLead) {
        const ex = dupErr.existingLead;
        setDuplicateAlert({
          classification: dupErr.classification === 'possible' ? 'possible' : 'confirmed',
          businessName: ex.business_name || ex.businessName || 'Existing Lead',
          serialNo: String(dupErr.serialNo || ex.id || ex.lead_id || ex.leadId || 'N/A'),
          leadId: ex.lead_id || ex.leadId || '',
          pipelineStage: ex.pipeline_stage || ex.status || 'New Lead',
          matchReason: dupErr.matchReason || dupErr.message,
          existingLeadRef: { id: ex.id, lead_id: ex.lead_id || ex.leadId },
        });
      } else {
        setErrorMessage(err?.message || 'Failed to persist lead to Neon database.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitLead(false);
  };



  return (
    <div
      id="add-lead-modal-overlay"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-2xl bg-[#0e1322] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <Plus className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-white">Add New Contractor Lead</h2>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-indigo-950 text-indigo-300 border border-indigo-500/30">
                  Neon PostgreSQL Schema
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Direct entry with automated 0–100 scoring, gap detection, and persistent database storage
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={isSubmitting}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-50"
           aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-5 text-xs">
          {/* Section 1: Business Identity */}
          <div className="space-y-3">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
              <Building className="w-3.5 h-3.5" />
              <span>Business Identity &amp; Contact Details</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-slate-300 font-semibold mb-1">
                  Business Name <span className="text-rose-400">*</span>
                </label>
                <input
                  id="lead-input-business-name"
                  required
                  type="text"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  placeholder="e.g. Cascade Summit Roofing &amp; Construction LLC"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Business name"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Contact Person Name</label>
                <input
                  id="lead-input-contact-name"
                  type="text"
                  value={contactName}
                  onChange={(e) => setContactName(e.target.value)}
                  placeholder="e.g. Michael Henderson"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Contact name"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Phone Number (Direct / E.164)</label>
                <input
                  id="lead-input-phone"
                  type="text"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="e.g. +1 503-555-0142"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Phone"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Email Address</label>
                <input
                  id="lead-input-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="e.g. contact@cascaderoofing.com"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Email"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Website URL</label>
                <input
                  id="lead-input-website"
                  type="text"
                  value={website}
                  onChange={(e) => {
                    setWebsite(e.target.value);
                    if (e.target.value.trim() && websiteStatus === 'No Website') {
                      setWebsiteStatus('Active');
                    }
                  }}
                  placeholder="e.g. https://cascaderoofing.com"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Website"/>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-slate-300 font-semibold mb-1">
                  Yelp URL <span className="text-slate-500 font-normal">(Optional)</span>
                </label>
                <input
                  id="lead-input-yelp-url"
                  type="text"
                  value={yelpUrl}
                  onChange={(e) => {
                    setYelpUrl(e.target.value);
                    if (yelpUrlError) setYelpUrlError(null);
                  }}
                  placeholder={YELP_URL_PLACEHOLDER}
                  className={`w-full bg-slate-800 border rounded-lg p-2 text-white focus:outline-none text-xs ${
                    yelpUrlError
                      ? 'border-rose-500 focus:border-rose-400'
                      : 'border-slate-700 focus:border-indigo-500'
                  }`}
                 aria-label="Yelp url"/>
                {yelpUrlError && (
                  <p id="lead-input-yelp-url-error" className="mt-1 text-[11px] text-rose-400">
                    {yelpUrlError}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Section 2: Industry, Trade & CCB License */}
          <div className="space-y-3 pt-3 border-t border-slate-800/80">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Classification &amp; CCB License</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Industry</label>
                <select
                  id="lead-select-industry"
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Industry">
                  <option value="Contractor">Contractor / Trades</option>
                  <option value="Home Services">Home Services</option>
                  <option value="Commercial Construction">Commercial Construction</option>
                  <option value="Professional Services">Professional Services</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Niche / Trade</label>
                <select
                  id="lead-select-niche"
                  value={niche}
                  onChange={(e) => setNiche(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Niche">
                  <option value="General Contractor">General Contractor</option>
                  <option value="Plumbers">Plumber / Plumbing</option>
                  <option value="Electricians">Electrician / Electrical</option>
                  <option value="HVAC">HVAC &amp; Mechanical</option>
                  <option value="Roofing">Roofing Contractors</option>
                  <option value="Painting">Painting &amp; Coatings</option>
                  <option value="Landscaping">Landscaping &amp; Excavation</option>
                  <option value="Remodeling">Remodeling &amp; Framing</option>
                  <option value="Solar">Solar Installation</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Service Category</label>
                <select
                  id="lead-select-service-category"
                  value={serviceCategory}
                  onChange={(e) => setServiceCategory(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Service category">
                  <option value="Residential & Commercial">Residential &amp; Commercial</option>
                  <option value="Residential Only">Residential Only</option>
                  <option value="Commercial Only">Commercial Only</option>
                  <option value="Service & Repair">Service &amp; Repair</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Oregon CCB License #</label>
                <input
                  id="lead-input-ccb-license"
                  type="text"
                  value={ccbLicenseNumber}
                  onChange={(e) => setCcbLicenseNumber(e.target.value)}
                  placeholder="e.g. 219842"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs"
                 aria-label="Ccb license number"/>
              </div>
            </div>
          </div>

          {/* Section 3: Location */}
          <div className="space-y-3 pt-3 border-t border-slate-800/80">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
              <MapPin className="w-3.5 h-3.5" />
              <span>Location &amp; Service Radius</span>
            </h3>

              <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
              <div className="col-span-2">
                <label className="block text-slate-300 font-semibold mb-1">Street Address</label>
                <input
                  id="lead-input-address"
                  type="text"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="e.g. 1420 SE Powell Blvd"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Address"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">City</label>
                <input
                  id="lead-input-city"
                  type="text"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="City"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">County</label>
                <input
                  id="lead-input-county"
                  type="text"
                  value={county}
                  onChange={(e) => setCounty(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="County"/>
              </div>
              
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Country</label>
                <select
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Country">
                  <option value="">Select a country</option>
                  {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">State / Zip</label>
                <div className="flex gap-1">
                  <input
                    type="text"
                    value={state}
                    onChange={(e) => setState(e.target.value)}
                    className="w-12 bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs text-center"
                   aria-label="State"/>
                  <input
                    type="text"
                    value={postalCode}
                    onChange={(e) => setPostalCode(e.target.value)}
                    className="flex-1 bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs text-center"
                   aria-label="Postal code"/>
                </div>
              </div>
            </div>
          </div>

          {/* Section 4: Digital Footprint & Audits */}
          <div className="space-y-3 pt-3 border-t border-slate-800/80">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5" />
              <span>Digital Presence &amp; Audit Indicators</span>
            </h3>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Website Status</label>
                <select
                  id="lead-select-website-status"
                  value={websiteStatus}
                  onChange={(e) => setWebsiteStatus(e.target.value as any)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Website status">
                  <option value="Active">Active Website</option>
                  <option value="No Website">No Website</option>
                  <option value="Slow / Unreachable Server">Slow Server</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">GMB Status</label>
                <select
                  id="lead-select-gmb-status"
                  value={gmbStatus}
                  onChange={(e) => setGmbStatus(e.target.value as any)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Gmb status">
                  <option value="Established">Established</option>
                  <option value="Thin GMB">Thin GMB (&lt;10 reviews)</option>
                  <option value="Unclaimed">Unclaimed</option>
                  <option value="No GMB">No GMB Profile</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Google Rating</label>
                <input
                  type="number"
                  step="0.1"
                  min="1"
                  max="5"
                  value={gmbRating}
                  onChange={(e) => setGmbRating(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs text-center"
                 aria-label="Gmb rating"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Review Count</label>
                <input
                  type="number"
                  min="0"
                  value={gmbReviews}
                  onChange={(e) => setGmbReviews(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs text-center"
                 aria-label="Gmb reviews"/>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Google Ads Status</label>
                <select
                  value={googleAdsStatus}
                  onChange={(e) => setGoogleAdsStatus(e.target.value as any)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Google ads status">
                  <option value="No Ads">No Ads Detected</option>
                  <option value="Active">Active Ads</option>
                </select>
              </div>
            </div>
          </div>

          {/* Section 5: Commercial Terms & Pipeline */}
          <div className="space-y-3 pt-3 border-t border-slate-800/80">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
              <DollarSign className="w-3.5 h-3.5" />
              <span>Commercial Terms &amp; Pipeline Progression</span>
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Pipeline Stage</label>
                <select
                  id="lead-select-pipeline-stage"
                  value={pipelineStage}
                  onChange={(e) => setPipelineStage(e.target.value as PipelineStage)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Pipeline stage">
                  <option value="New Lead">New Lead</option>
                  <option value="Contacted">Contacted</option>
                  <option value="Audit Sent">Audit Sent</option>
                  <option value="Proposal Sent">Proposal Sent</option>
                  <option value="Won">Won</option>
                  <option value="Retainer">Retainer</option>
                  <option value="Archived">Archived</option>
                  <option value="Fail SMS">Fail SMS</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Lead Source</label>
                <select
                  id="lead-select-source"
                  value={leadSource}
                  onChange={(e) => setLeadSource(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Lead source">
                  <option value="Manual Intake">Manual Intake</option>
                  <option value="Oregon CCB Registry">Oregon CCB Registry</option>
                  <option value="Google Maps Scrape">Google Maps Scrape</option>
                  <option value="Inbound Referral">Inbound Referral</option>
                  <option value="Cold Call Campaign">Cold Call Campaign</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">Est. Monthly Retainer ($)</label>
                <input
                  id="lead-input-retainer"
                  type="number"
                  step="100"
                  value={estimatedRetainer}
                  onChange={(e) => setEstimatedRetainer(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white text-xs"
                 aria-label="Estimated retainer"/>
              </div>

              <div className="flex flex-col justify-end">
                <label className="flex items-center gap-2 p-2 bg-slate-800/80 border border-slate-700 rounded-lg cursor-pointer hover:bg-slate-800">
                  <input
                    type="checkbox"
                    checked={isHotTarget}
                    onChange={(e) => setIsHotTarget(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 bg-slate-900 border-slate-700"
                  />
                  <span className="font-semibold text-amber-300 flex items-center gap-1">
                    <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                    <span>Hot Target Lead</span>
                  </span>
                </label>
              </div>
            </div>

            <div>
              <label className="block text-slate-300 font-semibold mb-1">Initial Lead Note / Context</label>
              <textarea
                value={initialNote}
                onChange={(e) => setInitialNote(e.target.value)}
                placeholder="Optional notes: Owner contact hours, specific project types, or referral notes..."
                rows={2}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2 text-white focus:outline-none focus:border-indigo-500 text-xs resize-none"
               aria-label="Optional notes: Owner contact hours, specific project types, or referral notes"/>
            </div>
          </div>

          {duplicateAlert && (
            <div
              id="add-lead-duplicate-alert"
              className={`p-4 rounded-xl border space-y-2.5 text-xs ${
                duplicateAlert.classification === 'confirmed'
                  ? 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                  : 'bg-amber-950/40 border-amber-500/40 text-amber-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    duplicateAlert.classification === 'confirmed' ? 'text-rose-400' : 'text-amber-400'
                  }`}
                />
                <div className="space-y-1 flex-1">
                  <div className="font-bold text-white">
                    {duplicateAlert.classification === 'confirmed'
                      ? 'Duplicate Lead Blocked — Business Already Exists'
                      : 'Possible Duplicate Detected — Manual Review Required'}
                  </div>
                  <div className="text-[11px] opacity-90">
                    Existing Record: <span className="font-semibold text-white">{duplicateAlert.businessName}</span> • Serial No.{' '}
                    <span className="font-mono font-bold text-white">{duplicateAlert.serialNo}</span>
                    {duplicateAlert.leadId && duplicateAlert.leadId !== duplicateAlert.serialNo
                      ? ` (${duplicateAlert.leadId})`
                      : ''}{' '}
                    • Stage: <span className="font-semibold">{duplicateAlert.pipelineStage}</span>
                  </div>
                  <div className="text-[11px] opacity-80">Reason: {duplicateAlert.matchReason}</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                {onOpenExistingLead && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenExistingLead(duplicateAlert.existingLeadRef);
                      onClose();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-semibold flex items-center gap-1.5 border border-slate-700"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Existing Lead</span>
                  </button>
                )}
                {duplicateAlert.classification === 'possible' && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => submitLead(true)}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold disabled:opacity-50"
                  >
                    Create Distinct Business Anyway
                  </button>
                )}
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-medium">
              {errorMessage}
            </div>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-4 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 font-semibold hover:bg-slate-700 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold flex items-center gap-1.5 shadow-md shadow-indigo-600/20 disabled:opacity-50"
            >
              <Plus className="w-4 h-4" />
              <span>{isSubmitting ? 'Persisting to Neon DB...' : 'Save Lead to Database'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
