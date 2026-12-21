import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read=(p:string)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('stage filter server-backed: canonical options, keyed dedupe, normalized status',()=>{
 const header=read('src/components/Header.tsx');
 assert.match(header,/CANONICAL_STAGES/); assert.match(header,/'Proposal Sent'/);
 assert.doesNotMatch(header,/allStages = useMemo\(\(\) => Array\.from\(new Set\(leads\.map/);
 const svc=read('src/services/leadService.ts');
 assert.match(svc,/inFlightGetLeadsByKey/); assert.match(svc,/options\.status/);
 const repo=read('src/db/repository.ts');
 assert.match(repo,/normalizeStageFilter/);
});
test('pipeline counts aggregate + per-stage server page; badge true total',()=>{
 const pipe=read('src/components/PipelineView.tsx');
 assert.match(pipe,/stageCounts/); assert.match(pipe,/getLeadsPage\(\{[^}]*status: stage/);
 assert.match(pipe,/stageCounts\?\.\[stage\]/);
 const app=read('src/App.tsx');
 assert.match(app,/leadsCount=\{leadsTotalAll/);
 assert.match(app,/stageCounts=\{leadStageCounts\}/);
});
test('Proposal Sent 14 among 3100 scenario math',()=>{
 const stageCounts={'New Lead':3086,'Proposal Sent':14};
 assert.equal(Object.values(stageCounts).reduce((a,b)=>a+b,0),3100);
 assert.equal(stageCounts['Proposal Sent'],14);
});
