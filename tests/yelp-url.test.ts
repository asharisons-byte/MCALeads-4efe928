import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {
  validateYelpUrl,
  isValidYelpUrl,
  resolveYelpUrlAlias,
  hasYelpUrlField,
  toAccessibleYelpHref,
} from '../src/utils/yelpUrl.js';
import {
  detectColumnMapping,
  parseTextToRawData,
  convertRowsToLeads,
} from '../src/services/importService.js';
import { mapDbLeadToModel } from '../src/services/leadService.js';
import {
  createDbLead,
  getDbLeadById,
  updateDbLead,
} from '../src/db/repository.js';

test('Yelp URL validation accepts HTTPS Yelp business URLs and rejects unsafe or unrelated URLs', () => {
  const validUrls = [
    'https://www.yelp.com/biz/cascade-summit-roofing-portland',
    'https://yelp.com/biz/acme-plumbing-seattle',
    'https://m.yelp.com/biz/oregon-hvac-bend?osq=HVAC',
    'https://www.yelp.ca/biz/maple-roofing-vancouver',
    '  https://www.yelp.com/biz/Best-Electric-Co?utm_source=crm  ',
  ];

  for (const url of validUrls) {
    const res = validateYelpUrl(url);
    assert.equal(res.valid, true, `Expected valid Yelp URL: ${url}`);
    assert.equal(res.normalized, url.trim());
    assert.equal(isValidYelpUrl(url), true);
  }

  // Empty values are allowed cleanly
  for (const emptyVal of ['', '   ', null, undefined, 'Not provided', 'N/A']) {
    const res = validateYelpUrl(emptyVal);
    assert.equal(res.valid, true);
    assert.equal(res.normalized, undefined);
  }

  // Invalid / unsafe URLs must be rejected
  const invalidUrls = [
    'http://www.yelp.com/biz/insecure-http',
    'https://www.google.com/maps/place/foo',
    'https://yelp.evil.com/biz/phishing-biz',
    'https://www.yelp.com/search?find_desc=plumber',
    'https://www.yelp.com/',
    'javascript:alert(1)',
    'not-a-valid-url',
  ];

  for (const bad of invalidUrls) {
    const res = validateYelpUrl(bad);
    assert.equal(res.valid, false, `Expected invalid Yelp URL to fail: ${bad}`);
    assert.ok(res.error && res.error.length > 0);
  }
});

test('Yelp URL alias resolution supports canonical snake_case, camelCase, and spreadsheet headers', () => {
  assert.equal(
    resolveYelpUrlAlias({ yelp_url: 'https://www.yelp.com/biz/alpha' }),
    'https://www.yelp.com/biz/alpha'
  );
  assert.equal(
    resolveYelpUrlAlias({ yelpUrl: 'https://www.yelp.com/biz/bravo' }),
    'https://www.yelp.com/biz/bravo'
  );
  assert.equal(
    resolveYelpUrlAlias({ 'Yelp URL': 'https://www.yelp.com/biz/charlie' }),
    'https://www.yelp.com/biz/charlie'
  );
  assert.equal(
    resolveYelpUrlAlias({ Yelp_URL: 'https://www.yelp.com/biz/delta' }),
    'https://www.yelp.com/biz/delta'
  );
  assert.equal(
    resolveYelpUrlAlias({ yelp: 'https://www.yelp.com/biz/echo' }),
    'https://www.yelp.com/biz/echo'
  );
  assert.equal(hasYelpUrlField({ yelp_url: '' }), true);
  assert.equal(hasYelpUrlField({ website: 'https://example.com' }), false);
});

test('Single lead creation WITH and WITHOUT Yelp URL persists independently from Website URL and supports updates', async () => {
  const leadIdWithYelp = `TEST-YELP-1-${Date.now()}`;
  const createdWithYelp = (await createDbLead({
    lead_id: leadIdWithYelp,
    business_name: 'Summit Ridge Plumbing LLC',
    website: 'https://summitridgeplumbing.com',
    yelp_url: 'https://www.yelp.com/biz/summit-ridge-plumbing-portland?osq=Plumber',
    google_maps_url: 'https://maps.google.com/?q=Summit+Ridge+Plumbing',
    city: 'Portland',
    state: 'OR',
  })) as any;

  assert.equal(createdWithYelp.website, 'https://summitridgeplumbing.com');
  assert.equal(
    createdWithYelp.yelpUrl,
    'https://www.yelp.com/biz/summit-ridge-plumbing-portland?osq=Plumber'
  );

  // Fetch back & transform to frontend Lead model (simulating page refresh)
  const fetched = await getDbLeadById(leadIdWithYelp);
  assert.ok(fetched);
  const model = mapDbLeadToModel(fetched);
  assert.equal(model.website, 'https://summitridgeplumbing.com');
  assert.equal(
    model.yelp_url,
    'https://www.yelp.com/biz/summit-ridge-plumbing-portland?osq=Plumber'
  );
  assert.equal(model.google_maps_url, 'https://maps.google.com/?q=Summit+Ridge+Plumbing');

  // Update Yelp URL without overwriting Website URL
  const updated = await updateDbLead(leadIdWithYelp, {
    yelpUrl: 'https://www.yelp.com/biz/summit-ridge-plumbing-updated',
  });
  const updatedModel = mapDbLeadToModel(updated);
  assert.equal(updatedModel.yelp_url, 'https://www.yelp.com/biz/summit-ridge-plumbing-updated');
  assert.equal(updatedModel.website, 'https://summitridgeplumbing.com');

  // Clearing Yelp URL returns undefined cleanly even if rawPayload previously stored it
  const cleared = await updateDbLead(leadIdWithYelp, { yelp_url: '' });
  const clearedModel = mapDbLeadToModel(cleared);
  assert.equal(clearedModel.yelp_url, undefined);
  assert.equal(clearedModel.website, 'https://summitridgeplumbing.com');

  // Create lead WITHOUT Yelp URL
  const leadIdNoYelp = `TEST-YELP-NONE-${Date.now()}`;
  const createdWithoutYelp = (await createDbLead({
    lead_id: leadIdNoYelp,
    business_name: 'Willamette Electric Co',
    website: 'https://willametteelectric.com',
  })) as any;
  assert.equal(createdWithoutYelp.yelpUrl, null);
  const noYelpModel = mapDbLeadToModel(createdWithoutYelp);
  assert.equal(noYelpModel.yelp_url, undefined);
  assert.equal(noYelpModel.website, 'https://willametteelectric.com');

  // Reject invalid Yelp URL on create & update
  await assert.rejects(
    () =>
      createDbLead({
        lead_id: `TEST-YELP-BAD-${Date.now()}`,
        business_name: 'Bad URL Test Co',
        yelp_url: 'http://notyelp.com/biz/bad',
      }),
    /valid HTTPS Yelp business URL/i
  );
  await assert.rejects(
    () =>
      updateDbLead(leadIdWithYelp, {
        yelp_url: 'https://google.com',
      }),
    /valid HTTPS Yelp business URL/i
  );
});

test('Auto-detection maps all Yelp header aliases accurately without colliding with Website or Google Maps URL', () => {
  const yelpHeaders = ['yelp_url', 'yelpUrl', 'Yelp URL', 'Yelp_URL', 'yelp', 'Yelp Listing URL'];
  for (const h of yelpHeaders) {
    const det = detectColumnMapping(h);
    assert.equal(det.field, 'yelp_url', `Header "${h}" mapped to ${det.field} instead of yelp_url`);
  }

  assert.equal(detectColumnMapping('Website URL').field, 'website');
  assert.equal(detectColumnMapping('website').field, 'website');
  assert.equal(detectColumnMapping('Google Maps URL').field, 'google_maps_url');
});

test('CSV bulk import supports yelp_url, yelpUrl, Yelp URL, Yelp_URL, yelp headers and blank Yelp cells', () => {
  const headerVariants = ['yelp_url', 'yelpUrl', 'Yelp URL', 'Yelp_URL', 'yelp'];

  for (const header of headerVariants) {
    const csv = [
      `Business Name,Website URL,${header},City,State`,
      `Alpha Roofing LLC,https://alpharoofing.com,https://www.yelp.com/biz/alpha-roofing-${header.toLowerCase().replace(/[^a-z]/g, '')},Portland,OR`,
      `Beta Plumbing LLC,, ,Salem,OR`,
    ].join('\n');

    const { headers, rows } = parseTextToRawData(csv);
    const mappings = headers.map((col) => {
      const det = detectColumnMapping(col);
      return { rawColumn: col, mappedField: det.field, confidence: det.confidence };
    });

    const leads = convertRowsToLeads(rows, mappings, 'Sophia (AI Sales Rep)');
    assert.equal(leads.length, 2);
    assert.equal(leads[0].website, 'https://alpharoofing.com');
    assert.equal(
      leads[0].yelp_url,
      `https://www.yelp.com/biz/alpha-roofing-${header.toLowerCase().replace(/[^a-z]/g, '')}`
    );
    // Blank Yelp cell stays undefined, and Website remains unaffected ('Not provided' -> No Website gap)
    assert.equal(leads[1].yelp_url, undefined);
    assert.equal(leads[1].website, 'Not provided');
    assert.equal(leads[1].website_status, 'No Website');
  }
});

test('Excel (.xlsx) bulk import preserves 10 companies with distinct Website and Yelp URLs without mixing', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Leads');
  ws.addRow(['Business Name', 'Phone', 'Email', 'Website URL', 'Yelp URL', 'City', 'State']);

  for (let i = 1; i <= 10; i++) {
    ws.addRow([
      `Pacific Trade #${i}`,
      `(503) 555-01${String(i).padStart(2, '0')}`,
      `contact${i}@pacifictrade${i}.com`,
      i % 4 === 0 ? '' : `https://pacifictrade${i}.com`,
      `https://www.yelp.com/biz/pacific-trade-${i}-portland`,
      'Portland',
      'OR',
    ]);
  }

  const buffer = await wb.xlsx.writeBuffer();
  const loadedWb = new ExcelJS.Workbook();
  await loadedWb.xlsx.load(buffer);
  const loadedWs = loadedWb.worksheets[0];

  const headers: string[] = [];
  loadedWs.getRow(1).eachCell((cell, colNumber) => {
    headers[colNumber - 1] = String(cell.value ?? '').trim();
  });
  const rows: Record<string, any>[] = [];
  loadedWs.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj: Record<string, any> = {};
    headers.forEach((h, idx) => {
      const val = row.getCell(idx + 1).value;
      obj[h] = val === null || val === undefined ? '' : String(val);
    });
    rows.push(obj);
  });

  const mappings = headers.map((h) => {
    const det = detectColumnMapping(h);
    return { rawColumn: h, mappedField: det.field, confidence: det.confidence };
  });

  const leads = convertRowsToLeads(rows, mappings);
  assert.equal(leads.length, 10);

  for (let i = 0; i < 10; i++) {
    const num = i + 1;
    assert.equal(leads[i].business_name, `Pacific Trade #${num}`);
    assert.equal(leads[i].yelp_url, `https://www.yelp.com/biz/pacific-trade-${num}-portland`);
    if (num % 4 === 0) {
      assert.equal(leads[i].website, 'Not provided');
      assert.equal(leads[i].website_status, 'No Website');
    } else {
      assert.equal(leads[i].website, `https://pacifictrade${num}.com`);
      assert.equal(leads[i].website_status, 'Active');
    }
  }
});

test('Large batch (500 leads) preserves exact row-to-Yelp-URL mapping with zero cross-company mixing', async () => {
  const rows: Record<string, any>[] = [];
  for (let i = 1; i <= 500; i++) {
    rows.push({
      'Business Name': `Contractor Batch Co ${i}`,
      'Website URL': i % 10 === 0 ? '' : `https://contractorbatch${i}.com`,
      'Yelp URL': i % 25 === 0 ? '' : `https://www.yelp.com/biz/contractor-batch-co-${i}-or?rank=${i}`,
      City: 'Portland',
      State: 'OR',
    });
  }

  const headers = Object.keys(rows[0]);
  const mappings = headers.map((h) => {
    const det = detectColumnMapping(h);
    return { rawColumn: h, mappedField: det.field, confidence: det.confidence };
  });

  const converted = convertRowsToLeads(rows, mappings);
  assert.equal(converted.length, 500);

  for (let i = 0; i < 500; i++) {
    const num = i + 1;
    assert.equal(converted[i].business_name, `Contractor Batch Co ${num}`);
    if (num % 25 === 0) {
      assert.equal(converted[i].yelp_url, undefined);
    } else {
      assert.equal(
        converted[i].yelp_url,
        `https://www.yelp.com/biz/contractor-batch-co-${num}-or?rank=${num}`
      );
    }
    // Persist & round-trip check on sampled rows
    if (num === 1 || num === 25 || num === 250 || num === 500) {
      const dbRow = await createDbLead({ ...converted[i], lead_id: `BATCH500-${num}-${Date.now()}` });
      const roundTripped = mapDbLeadToModel(dbRow);
      assert.equal(roundTripped.yelp_url, converted[i].yelp_url);
      assert.equal(roundTripped.website, converted[i].website);
    }
  }
});

test('CSV and XLSX templates include Yelp URL directly after Website URL while preserving all existing columns', async () => {
  const csvPath = path.resolve(process.cwd(), 'public/suite_leads_template.csv');
  const csvRaw = fs.readFileSync(csvPath, 'utf8');
  const { headers: csvHeaders, rows: csvRows } = parseTextToRawData(csvRaw);

  const webIdxCsv = csvHeaders.indexOf('Website URL');
  const yelpIdxCsv = csvHeaders.indexOf('Yelp URL');
  assert.ok(webIdxCsv >= 0);
  assert.equal(yelpIdxCsv, webIdxCsv + 1);
  assert.equal(csvHeaders.length, 29);
  assert.equal(detectColumnMapping(csvHeaders[yelpIdxCsv]).field, 'yelp_url');
  assert.equal(csvRows.length, 3);
  assert.equal(
    csvRows[0]['Yelp URL'],
    'https://www.yelp.com/biz/cascade-summit-roofing-portland'
  );
  assert.equal(csvRows[1]['Yelp URL'], '');

  const xlsxPath = path.resolve(process.cwd(), 'public/suite_leads_template.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);
  const ws = wb.getWorksheet('Suite Leads Template');
  assert.ok(ws);
  const xlsxHeaders: string[] = [];
  ws.getRow(1).eachCell((cell, colNumber) => {
    xlsxHeaders[colNumber - 1] = String(cell.value ?? '').trim();
  });
  const webIdxXlsx = xlsxHeaders.indexOf('Website URL');
  const yelpIdxXlsx = xlsxHeaders.indexOf('Yelp URL');
  assert.ok(webIdxXlsx >= 0);
  assert.equal(yelpIdxXlsx, webIdxXlsx + 1);
  assert.equal(xlsxHeaders.length, 29);

  const specsWs = wb.getWorksheet('Field Specifications');
  assert.ok(specsWs);
  const specFieldNames: string[] = [];
  specsWs.eachRow((row) => {
    specFieldNames.push(String(row.getCell(1).value ?? ''));
  });
  assert.ok(specFieldNames.includes('Yelp URL'));
});

test('toAccessibleYelpHref routes yelp.com links through https://www.yelp.co.uk/ while keeping path/query intact', () => {
  assert.equal(
    toAccessibleYelpHref('https://www.yelp.com/biz/cascade-summit-roofing-portland?osq=Roofing'),
    'https://www.yelp.co.uk/biz/cascade-summit-roofing-portland?osq=Roofing'
  );
  assert.equal(
    toAccessibleYelpHref('https://m.yelp.com/biz/acme-plumbing-seattle'),
    'https://www.yelp.co.uk/biz/acme-plumbing-seattle'
  );
  assert.equal(
    toAccessibleYelpHref('https://www.yelp.co.uk/biz/uk-plumbing-london'),
    'https://www.yelp.co.uk/biz/uk-plumbing-london'
  );
  assert.equal(
    toAccessibleYelpHref('https://www.yelp.ca/biz/maple-roofing-vancouver'),
    'https://www.yelp.ca/biz/maple-roofing-vancouver'
  );
});

test('parseFileToRawData reads xlsx hyperlinks, empty headers, and duplicate headers via dynamic xlsx', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Leads');
  ws.addRow(['Business Name', 'Yelp URL', '', 'Yelp URL']);
  ws.addRow([
    'Cascade Roofing',
    { text: 'View Yelp', hyperlink: 'https://www.yelp.com/biz/cascade-roofing-portland' },
    'Portland',
    'https://www.yelp.com/biz/alt',
  ]);
  const buffer = await wb.xlsx.writeBuffer();
  const bytes = buffer instanceof ArrayBuffer ? buffer : Uint8Array.from(buffer as any).buffer;

  const prevFileReader = (globalThis as any).FileReader;
  (globalThis as any).FileReader = class MockFileReader {
    onload: ((e: any) => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    readAsArrayBuffer() {
      this.onload?.({ target: { result: bytes } });
    }
  };

  try {
    const { parseFileToRawData } = await import('../src/services/importService.js');
    const parsed = await parseFileToRawData({ name: 'test-leads.xlsx', type: '' } as any);
    assert.deepEqual(parsed.headers, [
      'Business Name',
      'Yelp URL',
      'Column 3 (No Header)',
      'Yelp URL (2)',
    ]);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]['Business Name'], 'Cascade Roofing');
    assert.equal(parsed.rows[0]['Yelp URL'], 'https://www.yelp.com/biz/cascade-roofing-portland');
    assert.equal(parsed.rows[0]['Column 3 (No Header)'], 'Portland');
    assert.equal(parsed.rows[0]['Yelp URL (2)'], 'https://www.yelp.com/biz/alt');
  } finally {
    if (prevFileReader === undefined) delete (globalThis as any).FileReader;
    else (globalThis as any).FileReader = prevFileReader;
  }
});

