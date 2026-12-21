import { Lead, PipelineStage } from '../types';
import { calculateLeadScore } from './scoringService.js';
import { validateYelpUrl, resolveYelpUrlAlias } from '../utils/yelpUrl.js';
import { buildDedupIndex, addToDedupIndex, findDuplicateMatchesIndexed, DuplicateClassification } from '../utils/leadDeduplication.js';
import { authFetch } from '../lib/authHeaders.js';

export interface ColumnMapping {
  rawColumn: string;
  mappedField: keyof Lead | 'ignore';
  confidence: number;
}

export interface DuplicateDetectionResult {
  rowIndex: number;
  existingLead: Lead;
  serialNo: string;
  isIntraBatch?: boolean;
  classification: 'confirmed' | 'possible';
  incomingRow: Record<string, any>;
  matchReason: string;
  matchedFields: string[];
  similarity: number;
  action: 'keep_both' | 'merge' | 'ignore';
}

export interface ImportPreviewResult {
  totalRows: number;
  validRows: number;
  newRowIndices: number[];
  confirmedDuplicates: DuplicateDetectionResult[];
  possibleDuplicates: DuplicateDetectionResult[];
  potentialDuplicates: DuplicateDetectionResult[];
  confirmedDuplicateCount: number;
  possibleDuplicateCount: number;
  missingContactCount: number;
  missingWebsiteCount: number;
  missingGmbCount: number;
  fatalErrorCount: number;
  headers: string[];
  mappings: ColumnMapping[];
  sampleRows: Record<string, any>[];
  allRawRows: Record<string, any>[];
}

// Known column aliases for deterministic auto-mapping
const ALIASES: Partial<Record<keyof Lead, string[]>> = {
  business_name: [
    'business name',
    'businessname',
    'business n',
    'gmb name',
    'gmbname',
    'company',
    'company name',
    'companyname',
    'business',
    'account name',
    'name',
    'organization',
    'contractor',
    'firm',
  ],
  contact_name: ['contact name', 'contactname', 'contact n', 'contact', 'owner', 'decision maker', 'full name', 'lead contact', 'principal'],
  phone: ['phone', 'gmb phone', 'gmbphone', 'telephone', 'mobile', 'cell', 'contact number', 'phone number', 'tel', 'phone_number'],
  email: ['email', 'email address', 'contact email', 'e-mail'],
  yelp_url: ['yelp url', 'yelp_url', 'yelpurl', 'yelp'],
  website: ['website', 'website u', 'website url', 'gmb website', 'gmbwebsite', 'url', 'domain', 'web', 'site', 'homepage'],
  address: ['address', 'gmb address', 'gmbaddress', 'street address', 'street', 'location'],
  city: ['city', 'town', 'municipality'],
  state: ['state', 'region', 'province', 'st'],
  postal_code: [
    'zip',
    'zipcode',
    'postal code',
    'postalcode',
    'postal code zip',
    'postal code / zip',
    'postal coc',
    'postal cod',
    'postal',
    'postcode',
  ],
  country: ['country', 'nation'],
  niche: [
    'niche',
    'niche / industry',
    'niche industry',
    'lead category',
    'service category',
    'business category',
    'category',
    'gmb category',
    'gmbcategory',
    'endorsement text',
    'endorsementtext',
    'endorsement',
    'license type',
    'licensetype',
    'industry',
    'business type',
    'sector',
    'trade',
    'niche / ind',
    'niche ind',
  ],
  gmb_status: ['gmb status', 'gmb statu', 'google business profile', 'gbp status', 'google my business', 'gmb'],
  gmb_rating: ['rating', 'gmb rating', 'gmb ratin', 'gmbrating', 'google rating', 'stars', 'review score'],
  gmb_review_count: ['reviews', 'gmb reviews', 'gmb revie', 'gmbreviews', 'review count', 'total reviews', 'number of reviews', 'gmb review count'],
  gmb_url: ['gmb url', 'gmburl', 'gbp url', 'google business url'],
  google_maps_url: ['google maps', 'maps url', 'google maps url', 'google maps link', 'google ma', 'gmb maps url', 'gmbmapsurl', 'map url', 'place url', 'maps link'],
  pagespeed_score: ['pagespeed', 'pagespeed score', 'pagespeec', 'website score', 'speed score', 'performance score', 'website audit'],
  cms: ['cms', 'platform', 'technology', 'web engine'],
  google_ads_status: ['google ads', 'google ad', 'google ad:', 'google ads status', 'ads', 'ppc', 'search ads'],
  meta_pixel_status: ['meta pixel', 'facebook pixel', 'pixel', 'meta pixel status', 'pixel status'],
  seo_status: ['seo', 'seo status', 'seo audit', 'technical seo'],
  // remaining fields
  lead_id: ['lead id', 'lead id license #', 'lead id license', 'id', 'license number', 'licensenumber', 'license'],
  latitude: ['lat', 'latitude'],
  longitude: ['lng', 'lon', 'longitude'],
  opening_hours: ['hours', 'opening hours', 'business hours', 'gmb extra', 'gmbextra'],
  website_status: ['website status', 'site status'],
  mobile_pagespeed: ['mobile speed', 'mobile pagespeed'],
  desktop_pagespeed: ['desktop speed', 'desktop pagespeed'],
  technology: ['tech stack', 'technologies'],
  lead_score: ['lead score', 'score'],
  score_breakdown: [],
  gaps: ['gaps', 'marketing gaps'],
  opportunity_angle: ['opportunity', 'opportunity angle'],
  recommended_service: ['recommended service', 'service'],
  secondary_services: [],
  estimated_retainer: ['retainer', 'estimated retainer', 'mrr'],
  estimated_revenue_lift: ['revenue lift', 'estimated revenue'],
  pain_points: [],
  is_hot_target: ['hot', 'hot target'],
  pipeline_stage: ['stage', 'pipeline stage', 'status'],
  owner: ['owner', 'assigned to'],
  created_at: ['created', 'date', 'orig regis date', 'origregisdate', 'processed at', 'processedat'],
  updated_at: [],
  notes: ['notes'],
  original_data: [],
  ai_enrichment: [],
  tags: ['tags', 'endorsement', 'county'],
};

export function detectColumnMapping(columnName: string): { field: keyof Lead | 'ignore'; confidence: number } {
  const clean = columnName.trim().toLowerCase().replace(/[_\-\.:\/]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cleanNoSpaces = clean.replace(/[^a-z0-9]/g, '');

  // PASS 1 — Exact matching: Iterate through ALL fields/aliases first
  for (const [field, aliases] of Object.entries(ALIASES)) {
    if (aliases.includes(clean) || aliases.some((a) => a.replace(/\s+/g, '') === cleanNoSpaces)) {
      return { field: field as keyof Lead, confidence: 0.99 };
    }
  }

  // PASS 2 — Partial matching: Only if PASS 1 found no exact match
  for (const [field, aliases] of Object.entries(ALIASES)) {
    for (const alias of aliases) {
      if (alias.length < 3) {
        // Very short 1-2 char aliases (like 'st') must match whole words only
        const wordRegex = new RegExp('(?:^|\\s+)' + alias + '(?:$|\\s+)');
        if (wordRegex.test(clean)) {
          return { field: field as keyof Lead, confidence: 0.88 };
        }
      } else if (alias === 'gmb') {
        // Skip bare 'gmb' prefix in partial matching so it doesn't steal gmb_rating or gmb_review_count
        continue;
      } else if (clean.includes(alias) || alias.includes(clean)) {
        return { field: field as keyof Lead, confidence: 0.88 };
      }
    }
  }

  return { field: 'ignore', confidence: 0.0 };
}

/**
 * Parses raw pasted CSV, TSV, or JSON text into headers and rows
 */
export function parseTextToRawData(text: string): { headers: string[]; rows: Record<string, any>[] } {
  const trimmed = text.trim();
  if (!trimmed) return { headers: [], rows: [] };

  // Check if text is JSON (Array or Object containing list)
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      const parsed = JSON.parse(trimmed);
      let records: any[] = [];
      if (Array.isArray(parsed)) {
        records = parsed;
      } else if (parsed && typeof parsed === 'object') {
        records = parsed.leads || parsed.data || parsed.records || parsed.items || parsed.rows || [parsed];
      }

      if (Array.isArray(records) && records.length > 0) {
        const headerSet = new Set<string>();
        records.forEach((rec) => {
          if (rec && typeof rec === 'object') {
            Object.keys(rec).forEach((k) => {
              if (k.trim().length > 0) headerSet.add(k);
            });
          }
        });
        const headers = Array.from(headerSet);
        return { headers, rows: records };
      }
    } catch (e) {
      // fallback to delimited parsing
    }
  }

  // Parse as delimited text (CSV, TSV, Pipe, Semicolon)
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };

  // Detect delimiter across comma, tab, pipe, semicolon
  const firstLine = lines[0];
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const pipeCount = (firstLine.match(/\|/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;

  let delimiter = ',';
  let maxDelimCount = commaCount;
  if (tabCount > maxDelimCount) {
    delimiter = '\t';
    maxDelimCount = tabCount;
  }
  if (pipeCount > maxDelimCount) {
    delimiter = '|';
    maxDelimCount = pipeCount;
  }
  if (semiCount > maxDelimCount) {
    delimiter = ';';
    maxDelimCount = semiCount;
  }

  // Helper to parse a single delimited line with quotes
  const parseLine = (line: string): string[] => {
    const values: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      const nextChar = line[i + 1];

      if (char === '"') {
        if (inQuotes && nextChar === '"') {
          current += '"';
          i++; // skip escaped quote
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === delimiter && !inQuotes) {
        values.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    values.push(current.trim());
    return values;
  };

  const headerCounts: Record<string, number> = {};
  const rawHeaders = parseLine(firstLine).map((h, idx) => {
    let header = h.replace(/^["']|["']$/g, '').trim();
    if (header.length === 0) header = `Column ${idx + 1} (No Header)`;
    
    // Handle duplicates
    let finalHeader = header;
    if (headerCounts[header]) {
      headerCounts[header]++;
      finalHeader = `${header} (${headerCounts[header]})`;
    } else {
      headerCounts[header] = 1;
    }
    return finalHeader;
  });
  const rows: Record<string, any>[] = [];

  for (let i = 1; i < lines.length; i++) {
    const rowValues = parseLine(lines[i]);
    const row: Record<string, any> = {};
    rawHeaders.forEach((header, idx) => {
      let val = rowValues[idx] ?? '';
      val = val.replace(/^["']|["']$/g, '').trim();
      row[header] = val;
    });
    // Ignore rows where all values are empty
    if (Object.values(row).some((v) => String(v).trim().length > 0)) {
      rows.push(row);
    }
  }

  return { headers: rawHeaders, rows };
}

export function parseFileToRawData(file: File): Promise<{ headers: string[]; rows: Record<string, any>[] }> {
  return new Promise((resolve, reject) => {
    const lowerName = file.name.toLowerCase();

    // 1. JSON file handling (.json)
    if (lowerName.endsWith('.json') || file.type === 'application/json') {
      const textReader = new FileReader();
      textReader.onload = (e) => {
        try {
          const rawText = String(e.target?.result || '');
          const result = parseTextToRawData(rawText);
          resolve(result);
        } catch (err) {
          reject(new Error(`Failed to parse JSON file: ${(err as any)?.message}`));
        }
      };
      textReader.onerror = (err) => reject(err);
      textReader.readAsText(file);
      return;
    }

    // 2. CSV / Plain Text file handling (.csv, .txt)
    if (lowerName.endsWith('.csv') || lowerName.endsWith('.txt') || file.type === 'text/csv' || file.type.startsWith('text/plain')) {
      const textReader = new FileReader();
      textReader.onload = (e) => {
        try {
          const rawText = String(e.target?.result || '');
          const result = parseTextToRawData(rawText);
          resolve(result);
        } catch (err) {
          reject(new Error(`Failed to parse text file: ${(err as any)?.message}`));
        }
      };
      textReader.onerror = (err) => reject(err);
      textReader.readAsText(file);
      return;
    }

    // 3. Spreadsheet file handling (.xlsx, .xls)
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const XLSX = await import('xlsx');
        const workbook = XLSX.read(data, { type: 'array', cellDates: true });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = firstSheetName ? workbook.Sheets[firstSheetName] : undefined;
        if (!worksheet || !worksheet['!ref']) return resolve({ headers: [], rows: [] });

        // Flatten SheetJS cell values (hyperlinks, dates, formatted values) into plain values
        const cellToValue = (cell: any): any => {
          if (!cell) return '';
          if (cell.t === 'e') return '';
          const hyperlink = cell.l?.Target;
          if (typeof hyperlink === 'string' && /^https?:\/\//i.test(hyperlink)) {
            const label = cell.v !== undefined && cell.v !== null ? String(cell.v).trim() : '';
            return /^https?:\/\//i.test(label) ? label : hyperlink;
          }
          if (cell.v instanceof Date) return cell.v;
          if (cell.v !== undefined && cell.v !== null) return cell.v;
          if (cell.w !== undefined && cell.w !== null) return cell.w;
          return '';
        };

        const range = XLSX.utils.decode_range(worksheet['!ref']);
        const headerRowIdx = range.s.r;
        const headerCounts: Record<string, number> = {};
        const headerByCol: Record<number, string> = {};
        const headers: string[] = [];

        for (let c = range.s.c; c <= range.e.c; c++) {
          const cellRef = XLSX.utils.encode_cell({ r: headerRowIdx, c });
          let h = String(cellToValue(worksheet[cellRef]) ?? '').trim();
          if (h.length === 0) h = `Column ${c + 1} (No Header)`;

          let finalHeader = h;
          if (headerCounts[h]) {
            headerCounts[h]++;
            finalHeader = `${h} (${headerCounts[h]})`;
          } else {
            headerCounts[h] = 1;
          }

          headerByCol[c] = finalHeader;
          headers.push(finalHeader);
        }

        const json: Record<string, any>[] = [];
        for (let r = headerRowIdx + 1; r <= range.e.r; r++) {
          const rowData: Record<string, any> = {};
          let hasValue = false;
          for (let c = range.s.c; c <= range.e.c; c++) {
            const cellRef = XLSX.utils.encode_cell({ r, c });
            const val = cellToValue(worksheet[cellRef]);
            rowData[headerByCol[c]] = val === null || val === undefined ? '' : val;
            if (String(val).trim() !== '') hasValue = true;
          }
          if (hasValue) json.push(rowData);
        }

        if (headers.length === 0 || json.length === 0) {
          return resolve({ headers: [], rows: [] });
        }
        resolve({ headers, rows: json });
      } catch (err) {
        reject(err);
      }
    };

    reader.onerror = (err) => reject(err);
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Fetches and parses a public or shared Google Sheet directly
 */
export async function fetchGoogleSheetData(
  urlOrId: string
): Promise<{ headers: string[]; rows: Record<string, any>[] }> {
  const res = await authFetch('/api/import/google-sheet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: urlOrId }),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || `Failed to fetch Google Sheet (HTTP ${res.status})`);
  }

  const data = await res.json();
  if (!data.csvText) {
    throw new Error('Google Sheet returned empty data.');
  }

  return parseTextToRawData(data.csvText);
}

/**
 * Fuzzy match similarity between two strings (Dice coefficient)
 */
export function stringSimilarity(str1: string, str2: string): number {
  const s1 = str1.toLowerCase().replace(/[^a-z0-9]/g, '');
  const s2 = str2.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (s1 === s2) return 1.0;
  if (s1.length < 2 || s2.length < 2) return 0.0;

  const getBigrams = (str: string) => {
    const bigrams = new Map<string, number>();
    for (let i = 0; i < str.length - 1; i++) {
      const bigram = str.substring(i, i + 2);
      bigrams.set(bigram, (bigrams.get(bigram) || 0) + 1);
    }
    return bigrams;
  };

  const b1 = getBigrams(s1);
  const b2 = getBigrams(s2);
  let intersection = 0;

  for (const [key, val] of b1.entries()) {
    if (b2.has(key)) {
      intersection += Math.min(val, b2.get(key)!);
    }
  }

  return (2.0 * intersection) / (s1.length - 1 + s2.length - 1);
}

export function analyzeImportRows(
  rows: Record<string, any>[],
  existingLeads: Lead[],
  mappings: ColumnMapping[]
): ImportPreviewResult {
  const headers = mappings.map((m) => m.rawColumn);
  let missingContactCount = 0;
  let missingWebsiteCount = 0;
  let missingGmbCount = 0;
  let fatalErrorCount = 0;

  const confirmedDuplicates: DuplicateDetectionResult[] = [];
  const possibleDuplicates: DuplicateDetectionResult[] = [];
  const newRowIndices: number[] = [];

  const findCol = (field: keyof Lead) =>
    mappings.find((m) => m.mappedField === field)?.rawColumn;

  const businessNameCol = findCol('business_name');
  const phoneCol = findCol('phone');
  const emailCol = findCol('email');
  const websiteCol = findCol('website');
  const addressCol = findCol('address');
  const cityCol = findCol('city');
  const stateCol = findCol('state');
  const postalCol = findCol('postal_code');
  const mapsCol = findCol('google_maps_url');
  const placeIdCol = findCol('google_place_id');
  const leadIdCol = findCol('lead_id');
  const ccbCol = findCol('ccb_license_number');

  // Seed with ALL existing DB leads, then append accepted rows to catch intra-batch duplicates
  const dedupIndex = buildDedupIndex(existingLeads || []);
  let confirmedDuplicateCount = 0;
  let possibleDuplicateCount = 0;

  rows.forEach((row, idx) => {
    const bName = businessNameCol
      ? String(row[businessNameCol] || '').trim()
      : String(row.business_name || row['Business Name'] || row.businessName || '').trim();
    const phone = phoneCol ? String(row[phoneCol] || '').trim() : String(row.phone || row.Phone || '').trim();
    const email = emailCol ? String(row[emailCol] || '').trim() : String(row.email || row.Email || '').trim();
    const website = websiteCol ? String(row[websiteCol] || '').trim() : String(row.website || row.Website || '').trim();

    if (!bName) {
      fatalErrorCount++;
      return;
    }

    if (!phone && !email) {
      missingContactCount++;
    }

    if (!website || website.toLowerCase().includes('no website')) {
      missingWebsiteCount++;
    }

    const candidateObj = {
      business_name: bName,
      phone,
      email,
      website,
      address: addressCol ? row[addressCol] : row.address || row.Address,
      city: cityCol ? row[cityCol] : row.city || row.City,
      state: stateCol ? row[stateCol] : row.state || row.State,
      postal_code: postalCol ? row[postalCol] : row.postal_code || row.zip || row.ZIP,
      google_maps_url: mapsCol ? row[mapsCol] : row.google_maps_url || row.gmbMapsUrl,
      google_place_id: placeIdCol ? row[placeIdCol] : row.google_place_id || row.place_id,
      lead_id: leadIdCol ? row[leadIdCol] : row.lead_id,
      ccb_license_number: ccbCol ? row[ccbCol] : row.ccb_license_number || row.licenseNumber,
    };

    const dupSummary = findDuplicateMatchesIndexed(candidateObj, dedupIndex);
    if (dupSummary.hasConfirmedDuplicate && dupSummary.confirmedMatch) {
      const m = dupSummary.confirmedMatch;
      const isIntra = Boolean((m.existingLead.rawRecord as any)?._isSessionRow);
      confirmedDuplicateCount++;
      if (confirmedDuplicates.length < 100) confirmedDuplicates.push({
        rowIndex: idx,
        existingLead: (m.existingLead.rawRecord || m.existingLead) as Lead,
        serialNo: m.serialNo,
        isIntraBatch: isIntra,
        classification: 'confirmed',
        incomingRow: row,
        matchReason: isIntra ? `Intra-Batch Duplicate: ${m.reason}` : m.reason,
        matchedFields: m.matchedFields,
        similarity: m.confidence,
        action: 'ignore',
      });
      return;
    }

    if (dupSummary.hasPossibleDuplicate && dupSummary.possibleMatches.length > 0) {
      const m = dupSummary.possibleMatches[0];
      const isIntra = Boolean((m.existingLead.rawRecord as any)?._isSessionRow);
      possibleDuplicateCount++;
      if (possibleDuplicates.length < 100) possibleDuplicates.push({
        rowIndex: idx,
        existingLead: (m.existingLead.rawRecord || m.existingLead) as Lead,
        serialNo: m.serialNo,
        isIntraBatch: isIntra,
        classification: 'possible',
        incomingRow: row,
        matchReason: isIntra ? `Intra-Batch Possible Match: ${m.reason}` : m.reason,
        matchedFields: m.matchedFields,
        similarity: m.confidence,
        action: 'ignore',
      });
      return;
    }

    newRowIndices.push(idx);
    addToDedupIndex(dedupIndex, {
      ...candidateObj,
      id: `BatchRow-${idx + 1}`,
      lead_id: candidateObj.lead_id || `BatchRow-${idx + 1}`,
      _isSessionRow: true,
    });
  });

  const potentialDuplicates = [...confirmedDuplicates, ...possibleDuplicates];

  return {
    totalRows: rows.length,
    validRows: newRowIndices.length,
    newRowIndices,
    confirmedDuplicates,
    possibleDuplicates,
    potentialDuplicates,
    confirmedDuplicateCount,
    possibleDuplicateCount,
    missingContactCount,
    missingWebsiteCount,
    missingGmbCount,
    fatalErrorCount,
    headers,
    mappings,
    sampleRows: rows.slice(0, 5),
    allRawRows: rows,
  };
}

/**
 * Converts raw rows into full CRM Lead records
 */
export function convertRowsToLeads(
  rows: Record<string, any>[],
  mappings: ColumnMapping[],
  ownerName: string = 'Sophia'
): Lead[] {
  return rows.map((row, idx) => {
    const leadPartial: Record<string, any> = {};

    mappings.forEach((m) => {
      if (m.mappedField !== 'ignore') {
        const val = row[m.rawColumn];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          leadPartial[m.mappedField] = val;
        }
      }
    });

    const businessName = leadPartial.business_name || row['businessName'] || row['gmbName'] || row['Business Name'] || `Imported Business #${idx + 1}`;
    const rawPhone = leadPartial.phone || row['phone'] || row['gmbPhone'] || row['Phone'];
    let phone = 'Not provided';
    if (rawPhone !== undefined && rawPhone !== null && String(rawPhone).trim() !== '') {
      let strPhone = String(rawPhone).trim();
      const sciMatch = strPhone.match(/^(\d+(?:\.\d+)?)[eE]\+(\d+)$/);
      if (sciMatch) {
        const base = parseFloat(sciMatch[1]);
        const exp = parseInt(sciMatch[2], 10);
        strPhone = Math.round(base * Math.pow(10, exp)).toString();
      }
      phone = strPhone;
    }
    const email = leadPartial.email || row['email'] || row['Email'] || 'Not provided';
    const website = leadPartial.website || row['gmbWebsite'] || row['website'] || row['Website'] || 'Not provided';
    const isYelpIgnored = mappings.some(
      (m) =>
        m.mappedField === 'ignore' &&
        ['yelp url', 'yelpurl', 'yelp'].includes(
          m.rawColumn.trim().toLowerCase().replace(/[_\-\.:\/]+/g, ' ').replace(/\s+/g, ' ').trim()
        )
    );
    const rawYelpVal =
      leadPartial.yelp_url !== undefined
        ? leadPartial.yelp_url
        : isYelpIgnored
        ? undefined
        : resolveYelpUrlAlias(row);
    const yelpCheck = validateYelpUrl(rawYelpVal);
    const yelpUrl = yelpCheck.valid ? yelpCheck.normalized : undefined;
    const niche = leadPartial.niche || row['gmbCategory'] || row['endorsementText'] || row['licenseType'] || 'Local Business';
    const city = leadPartial.city || row['city'] || row['City'] || null;
    const state = leadPartial.state || row['state'] || row['State'] || null;
    const postalCode = leadPartial.postal_code || row['zip'] || row['ZIP'] || row['postalCode'] || null;
    const address = leadPartial.address || row['gmbAddress'] || row['address'] || (city && state && postalCode ? `${city}, ${state} ${postalCode}` : null);

    // Parse numeric fields safely
    let gmbRating = undefined;
    const rawRating = leadPartial.gmb_rating ?? row['gmbRating'] ?? row['rating'] ?? row['Rating'];
    if (rawRating !== undefined && rawRating !== null && rawRating !== '') {
      const parsed = parseFloat(String(rawRating));
      if (!isNaN(parsed)) gmbRating = parsed;
    }

    let gmbReviews = undefined;
    const rawReviews = leadPartial.gmb_review_count ?? row['gmbReviews'] ?? row['reviews'] ?? row['Reviews'];
    if (rawReviews !== undefined && rawReviews !== null && rawReviews !== '') {
      const parsed = parseInt(String(rawReviews), 10);
      if (!isNaN(parsed)) gmbReviews = parsed;
    }

    let pageSpeed = undefined;
    const rawPageSpeed = leadPartial.pagespeed_score ?? row['pagespeed'] ?? row['PageSpeed'];
    if (rawPageSpeed !== undefined && rawPageSpeed !== null && rawPageSpeed !== '') {
      const clean = String(rawPageSpeed).replace('/100', '');
      const parsed = parseInt(clean, 10);
      if (!isNaN(parsed)) pageSpeed = parsed;
    }

    // Determine gaps
    const gaps: string[] = [];
    if (!website || website === 'Not provided' || website.toLowerCase().includes('no website')) {
      gaps.push('No Website');
    } else if (pageSpeed !== undefined && pageSpeed < 40) {
      gaps.push('Slow / Unreachable Server');
    }

    const metaPixel = leadPartial.meta_pixel_status || row['meta_pixel_status'] || 'No Pixel';
    if (metaPixel === 'No Pixel') gaps.push('No Pixel');

    const googleAds = leadPartial.google_ads_status || row['google_ads_status'] || 'No Ads';
    if (googleAds === 'No Ads') gaps.push('No Ads');

    if (gmbReviews !== undefined && gmbReviews < 10) {
      gaps.push('Thin Reviews');
    }

    // Recommended service & Retainer
    let recommendedService = 'Website SEO & Technical Optimization';
    let retainer = 1800;
    if (gaps.includes('No Website')) {
      recommendedService = 'Website Development + Voice Search Optimization';
      retainer = 1800;
    } else if (gaps.includes('Slow / Unreachable Server')) {
      recommendedService = 'Website SEO & Technical Optimization';
      retainer = 2400;
    } else if (gaps.includes('Thin Reviews')) {
      recommendedService = 'Reputation & Review Booster';
      retainer = 1800;
    } else if (gaps.includes('No Ads')) {
      recommendedService = 'Local Search Ads & Retargeting';
      retainer = 2400;
    }

    // Resolve GMB status. Priority: explicit GMB-status column -> pipeline "Status" text
    // (e.g. "New Registration - No GMB", "GMB Found - No Website") -> presence of GMB data.
    // NOTE: the bare "Status" column auto-maps to pipeline_stage, so read it from the raw row.
    const statusText = String(
      leadPartial.gmb_status ?? row['gmbStatus'] ?? row['Status'] ?? row['status'] ?? ''
    ).toLowerCase();
    const hasGmbData = Boolean(row['gmbName'] || row['gmbMapsUrl'] || leadPartial.gmb_url);
    const rawGmb = String(leadPartial.gmb_status ?? '').trim();
    const normalizeGmbStatus = (val: string): NonNullable<Lead['gmb_status']> => {
      switch (val) {
        case 'Established':
        case 'Thin GMB':
        case 'Unclaimed':
        case 'No GMB':
        case 'Needs Optimization':
        case 'Missing':
          return val;
        default:
          return gmbReviews && gmbReviews > 20 ? 'Established' : gmbReviews ? 'Thin GMB' : 'Needs Optimization';
      }
    };
    let gmbStatus: NonNullable<Lead['gmb_status']>;
    if (statusText.includes('no gmb') || statusText.includes('missing')) {
      gmbStatus = 'No GMB';
    } else if (statusText.includes('gmb found') || hasGmbData) {
      gmbStatus = (gmbReviews ?? 0) > 20 ? 'Established' : (gmbReviews ?? 0) > 0 ? 'Thin GMB' : 'Needs Optimization';
    } else if (rawGmb) {
      gmbStatus = normalizeGmbStatus(rawGmb);
    } else {
      gmbStatus = gmbReviews && gmbReviews > 20 ? 'Established' : gmbReviews ? 'Thin GMB' : 'Needs Optimization';
    }

    const mapsUrl = leadPartial.google_maps_url || row['gmbMapsUrl'] || row['google_maps_url'] || (businessName ? `https://maps.google.com/?q=${encodeURIComponent(businessName + ' ' + city)}` : undefined);

    const tags: string[] = [];
    if (row['licenseNumber']) tags.push(`CCB #${row['licenseNumber']}`);
    if (row['licenseType']) tags.push(String(row['licenseType']));
    if (row['county']) tags.push(`${row['county']} County`);
    if (row['status']) tags.push(`Status: ${row['status']}`);

    const initialLead: Partial<Lead> = {
      lead_id: row['licenseNumber'] ? `CCB-${row['licenseNumber']}` : `MCA-${Date.now().toString().slice(-4)}${Math.floor(Math.random() * 900 + 100)}`,
      business_name: businessName,
      contact_name: leadPartial.contact_name || row['contactName'] || row['owner'] || undefined,
      phone,
      email,
      website,
      yelp_url: yelpUrl,
      address,
      city,
      state,
      country: leadPartial.country || 'USA',
      postal_code: postalCode,
      niche,
      gmb_status: gmbStatus,
      gmb_rating: gmbRating !== undefined ? gmbRating : null,
      gmb_review_count: gmbReviews !== undefined ? gmbReviews : 0,
      gmb_url: leadPartial.gmb_url || mapsUrl,
      google_maps_url: mapsUrl,
      google_place_id: leadPartial.google_place_id || row['google_place_id'] || row['place_id'] || row['placeId'] || undefined,
      ccb_license_number: leadPartial.ccb_license_number || row['licenseNumber'] || row['ccb_license_number'] || undefined,
      website_status: gaps.includes('No Website') ? 'No Website' : gaps.includes('Slow / Unreachable Server') ? 'Slow / Unreachable Server' : 'Active',
      pagespeed_score: pageSpeed,
      google_ads_status: googleAds as any,
      meta_pixel_status: metaPixel as any,
      seo_status: gaps.includes('Slow / Unreachable Server') ? 'Needs Technical SEO' : 'Average',
      gaps,
      opportunity_angle: `${recommendedService} • ${niche} • ${city}`,
      recommended_service: recommendedService,
      secondary_services: ['Meta Ads & Retargeting', 'Voice Search Optimization'],
      estimated_retainer: retainer,
      estimated_revenue_lift: '$4,000–$10,000/month',
      pipeline_stage: 'New Lead',
      owner: ownerName,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      notes: [],
      // Persist the resolved GMB fields in original_data: the DB layer stores this as rawPayload,
      // and lead_audits is never written, so this is what survives a reload.
      original_data: { ...row, gmb_status: gmbStatus, gmb_rating: gmbRating ?? null, gmb_review_count: gmbReviews ?? 0 },
      tags: tags.length > 0 ? tags : undefined,
    };

    const scoring = calculateLeadScore(initialLead);

    return {
      ...initialLead,
      lead_score: scoring.score,
      score_breakdown: scoring.breakdown,
      is_hot_target: scoring.isHot,
    } as Lead;
  });
}

/**
 * Download dataset as XLSX file - utility for exporting leads
 */
export async function downloadDatasetAsXlsx(leads: any[], filename: string = 'export.xlsx'): Promise<void> {
  // Convert leads to worksheet format
  const worksheetData = leads.map((lead) => ({
    'Business Name': lead.business_name || lead.businessName || '',
    'Contact Name': lead.contact_name || lead.contactName || '',
    Phone: lead.phone || '',
    Email: lead.email || '',
    Website: lead.website || '',
    'Yelp URL': lead.yelp_url || lead.yelpUrl || '',
    Address: lead.address || '',
    City: lead.city || '',
    State: lead.state || lead.stateRegion || '',
    'Postal Code': lead.postal_code || lead.postalCode || '',
    Niche: lead.niche || '',
    'Lead Score': lead.lead_score || lead.leadScore || 0,
    'Pipeline Stage': lead.pipeline_stage || lead.leadStatus || '',
  }));

  const XLSX = await import('xlsx');
  const worksheet = XLSX.utils.json_to_sheet(worksheetData);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Leads');
  XLSX.writeFile(workbook, filename);
}

export function extractImportCandidates(rows: Record<string, any>[], mappings: ColumnMapping[]): any[] {
  const findCol = (f: keyof Lead) => mappings.find((m) => m.mappedField === f)?.rawColumn;
  const cols: Record<string, string | undefined> = {};
  for (const f of ['business_name','phone','email','website','address','city','state','postal_code','google_maps_url','google_place_id','lead_id','ccb_license_number','yelp_url'] as const) cols[f]=findCol(f as keyof Lead);
  return rows.map((row) => {
    const o: any = {};
    for (const [f,c] of Object.entries(cols)) o[f] = c ? row[c] : row[f];
    if (!o.business_name) o.business_name = row['Business Name'] || row.businessName;
    if (!o.phone) o.phone = row.Phone;
    return o;
  });
}
/** Server-side preview: counts + capped sample only, chunked with progress/cancel. */
export async function analyzeImportRowsRemote(
  rows: Record<string, any>[], mappings: ColumnMapping[],
  opts: { signal?: AbortSignal; onProgress?: (done:number,total:number)=>void } = {}
): Promise<ImportPreviewResult> {
  const candidates = extractImportCandidates(rows, mappings);
  const CHUNK = 500;
  let confirmed = 0, possible = 0, fatal = 0, missingContact = 0, missingWebsite = 0;
  const newRowIndices: number[] = [];
  const confirmedDuplicates: DuplicateDetectionResult[] = [];
  const possibleDuplicates: DuplicateDetectionResult[] = [];
  for (let start = 0; start < candidates.length; start += CHUNK) {
    if (opts.signal?.aborted) throw new DOMException('Preview cancelled','AbortError');
    const chunk = candidates.slice(start, start + CHUNK);
    const res = await authFetch('/api/leads/import-preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidates: chunk, offset: start, priorCandidates: start ? candidates.slice(0,start) : [] }),
      signal: opts.signal,
    });
    if (!res.ok) throw new Error(`Import preview failed (HTTP ${res.status})`);
    const d = await res.json();
    confirmed += d.confirmedCount||0; possible += d.possibleCount||0; fatal += d.fatalCount||0;
    missingContact += d.missingContactCount||0; missingWebsite += d.missingWebsiteCount||0;
    for (const i of d.newRowIndices||[]) newRowIndices.push(i);
    for (const dup of d.sampleDuplicates||[]) {
      const item: DuplicateDetectionResult = { rowIndex: dup.rowIndex, existingLead: dup.existingLead, serialNo: dup.serialNo||'', isIntraBatch: dup.isIntraBatch, classification: dup.classification, incomingRow: rows[dup.rowIndex], matchReason: dup.matchReason, matchedFields: dup.matchedFields||[], similarity: dup.similarity||0, action: 'ignore' };
      const list = dup.classification==='confirmed' ? confirmedDuplicates : possibleDuplicates;
      if (list.length < 100) list.push(item);
    }
    opts.onProgress?.(Math.min(start+CHUNK,candidates.length), candidates.length);
  }
  return { totalRows: rows.length, validRows: newRowIndices.length, newRowIndices,
    confirmedDuplicates, possibleDuplicates, potentialDuplicates: [...confirmedDuplicates,...possibleDuplicates],
    confirmedDuplicateCount: confirmed, possibleDuplicateCount: possible,
    missingContactCount: missingContact, missingWebsiteCount: missingWebsite, missingGmbCount: 0,
    fatalErrorCount: fatal, headers: mappings.map(m=>m.rawColumn), mappings,
    sampleRows: rows.slice(0,5), allRawRows: rows };
}
