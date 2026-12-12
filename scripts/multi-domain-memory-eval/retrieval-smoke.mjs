// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { registerHooks } from 'node:module';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const live = {
  '../database/PostgresClient': 'export const postgresClient = new Proxy({}, {get(){throw Error("live Postgres forbidden")}});',
  '../database/models/SubjectMemorySentModel': 'export class SubjectMemorySentModel {constructor(){throw Error("live sent ledger forbidden")}}',
  '../utils/sullaPaths': 'export function resolveBundledModelDir(){throw Error("live model path forbidden")}',
  '../database/models/SullaSettingsModel': 'export const SullaSettingsModel = new Proxy({}, {get(){throw Error("live settings forbidden")}});',
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/recall-adapter-smoke-') && context.parentURL.includes('/v7/') && Object.hasOwn(live, specifier))
      return { url: 'data:text/javascript,' + encodeURIComponent(live[specifier]), shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL && !/\.[a-z]+$/i.test(specifier)) {
      const ts = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('/legacy/ranker_v1.json'))
      return { format: 'module', source: 'export default ' + readFileSync(new URL(url), 'utf8'), shortCircuit: true };
    return next(url, context);
  },
});
const pins = Object.freeze({
  legacy: '821d5cd777fca108802f03b1d17a464d5e2631a6',
  v7: '4800255ac2068e0f4a497c48ff8667830df11cd6',
  candidate: process.argv.includes('--compact-floors')
    ? '9086c389baab33ef98ccc936a2540b86c89cdb3b'
    : 'cf02884c1f8cf6a65c2504834d8245911879c651',
});
const root = fileURLToPath(new URL('../..', import.meta.url));
const base = 'pkg/sulla-desktop/agent/memory';
const corpusUrl = new URL('./synthetic-pilot-corpus.example.json', import.meta.url);
const corpusHash = 'd7c5653984dba23750663e97507cb7e1acecdd0c0e242d99be3ffce8767ef7d5';
const domains = ['agent','business','environment','human','observation','projects','skills','world'];
const at = '2025-12-31T00:00:00.000Z';

class SyntheticEmbedding {
  modelVersion = 'synthetic-token-hash-v1';
  dim = 64;
  embed(text) {
    const vector = new Float32Array(this.dim);
    for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const digest = createHash('sha256').update(token).digest();
      vector[digest[0] % this.dim] += (digest[1] & 1) ? 1 : -1;
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map(x => x / norm);
  }
}

class PinnedSources {
  directory = mkdtempSync(join(tmpdir(), 'recall-adapter-smoke-'));
  files = [];
  directories = [];
  copy(arm, folder, names) {
    const dir = join(this.directory, arm);
    mkdirSync(dir);
    this.directories.push(dir);
    for (const name of names) {
      const path = join(dir, name);
      const bytes = execFileSync('git', ['-C', root, 'show', `${pins[arm]}:${folder}/${name}`]);
      writeFileSync(path, bytes);
      this.files.push(path);
    }
  }
  async open() {
    this.copy('legacy', base, ['rankedRecall.ts','potionEmbedder.ts','ranker_v1.json']);
    this.copy('v7', base, ['V7SubjectMemory.ts','potionEmbedder.ts','MemoryBudget.ts','CheckinIdentity.ts']);
    this.copy('candidate', base+'/multiDomainRecall', ['AuthorizedRecallIndex.ts','MultiDomainRecallEngine.ts','RecallCandidateRanker.ts','RecallRequestDeadline.ts','RecallResultPacker.ts','RecallText.ts','RecallTypes.ts']);
    return Promise.all(['legacy/rankedRecall.ts','v7/V7SubjectMemory.ts','candidate/MultiDomainRecallEngine.ts','v7/MemoryBudget.ts','candidate/AuthorizedRecallIndex.ts','candidate/RecallCandidateRanker.ts','candidate/RecallText.ts'].map(f => import(pathToFileURL(join(this.directory,f)).href)));
  }
  close() {
    for (const path of this.files) rmSync(path);
    for (const path of this.directories.reverse()) rmdirSync(path);
    rmdirSync(this.directory);
  }
}

class AdapterSmoke {
  embedding = new SyntheticEmbedding();
  constructor(legacy, v7, candidate, budget, index, ranker, text) {
    this.Legacy = legacy.RankedRecallIndex;
    this.v7 = v7.recallV7SubjectMemory;
    this.Candidate = candidate.MultiDomainRecallEngine;
    this.V7Packer = budget.MemoryBudgetPacker;
    this.Index = index.AuthorizedRecallIndex;
    this.Ranker = ranker.RecallCandidateRanker;
    this.RecallText = text.RecallText;
  }
  async run(fixture, rows, limits = {}) {
    const visible = rows.filter(r => r.scope === fixture.scope && r.at <= fixture.cutoff && !r.revoked);
    const scope = {subjectId:fixture.scope,agentId:'synthetic-agent',authEpoch:'synthetic-auth-v1'};
    const memory = visible.filter(r=>!r.conversation);
    const excerpts = visible.filter(r=>r.conversation);
    const richRow = r => ({id:r.id,revision:r.revision,domain:r.domain,statement:r.text,priority:r.priority,occurredAt:r.at,source:{kind:'synthetic',id:r.id}});
    const memorySource = {
      async snapshot(received) {assert.deepEqual(received,scope);return {epoch:'snapshot-1',watermark:'c1',rows:memory.map(richRow)};},
      async changes(){throw new Error('Unexpected warm read in cold-only pilot');},
      async current(received, request){assert.deepEqual(received,scope);return {epoch:'snapshot-1',revisions:request.revisions.filter(ref=>memory.some(r=>r.id===ref.id&&r.revision===ref.revision))};},
    };
    const conversationSource = {
      async search(received){assert.deepEqual(received,scope);return excerpts.map(r=>({id:r.id,conversationId:'synthetic-'+r.id,revision:r.revision,quote:r.text,source:{kind:'conversation',id:r.id}}));},
      async current(received, refs){assert.deepEqual(received,scope);return refs.filter(ref=>excerpts.some(r=>r.id===ref.id&&r.revision===ref.revision&&ref.conversationId==='synthetic-'+r.id));},
    };
    const byId = new Map(visible.map(r=>[r.id,r]));
    const legacy = new this.Legacy(visible.map(r=>({id:r.id,domain:r.domain,date:r.at.slice(0,10),level:r.priority?1:2,content:r.text})),this.embedding)
      .search([fixture.query],fixture.cutoff.slice(0,10),limits.legacyTopK).map(h=>h.row.id);
    let v7Candidates=[];
    const NativePacker=this.V7Packer;
    const v7Packer=limits.rankPacking ? new class extends NativePacker {
      pack(candidates, collapsed) {
        v7Candidates=candidates.map(row=>({id:row.entryKey?.slice(2),score:row.score}));
        return super.pack(candidates,collapsed);
      }
    }(limits.renderedBudget) : undefined;
    const items = visible.map(r=>({id:r.id,kind:'conclusion',ptype:null,text:r.text,why:null,scope:['global'],ts:Date.parse(r.at),always_on:r.priority,confirmed:true,supersedes:null,origin:'synthetic'}));
    const v7 = await this.v7([fixture.query],'synthetic-'+fixture.caseId,false,{budget:limits.renderedBudget,dependencies:{
      load:async()=>({signature:'synthetic',subjects:new Map(),episodes:[],checkinIdentities:new Map(),items,evidence:new Map(),overviews:new Map(),skills:[],epVectors:new Map(),itemVectors:new Map(items.map(r=>[r.id,this.embedding.embed(r.text)])),skillVectors:new Map(),subjectVectors:new Map()}),
      embedder:()=>this.embedding,
      packer:v7Packer,
      sentLedger:{clearThread:async()=>{},deleteExpiredBatch:async()=>{},activeKeys:async()=>new Set(),record:async()=>{}},
      getPrimaryUserName:async()=> 'Synthetic Subject',
    }});
    assert.ok(v7);
    const result = await new this.Candidate(memorySource,scope,this.embedding,conversationSource,{renderedBudget:limits.renderedBudget}).retrieve(fixture.query);
    assert.equal(result.status,'ready');
    const normalize = ids => ids.map(id => {const row=byId.get(id);assert.ok(row, `Unknown evidence id ${id}`);return this.key(id,row.revision);});
    if(limits.rankPacking){
      const view=await new this.Index(memorySource,scope,this.embedding).synchronize(this.embedding.modelVersion);
      assert.ok(view);
      const query={text:this.RecallText.sanitize(fixture.query,512),terms:this.RecallText.tokens(fixture.query,32),vector:null,modelVersion:this.embedding.modelVersion};
      const candidateRanks=[...new this.Ranker().rank(view,query).values()].flat().map(row=>({id:row.entry.record.id,score:row.score}));
      const rankByScore=rows=>rows.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).map(r=>r.id);
      const rankings={legacy:legacy,v7:rankByScore(v7Candidates),candidate:rankByScore(candidateRanks)};
      const rankTopK=Object.fromEntries(Object.entries(rankings).map(([arm,ids])=>[arm,normalize(ids.slice(0,limits.legacyTopK))]));
      const common=Object.fromEntries(Object.entries(rankings).map(([arm,ids])=>{
        const packed=[]; let bytes=0;
        for(const id of ids.slice(0,limits.legacyTopK)){
          const row=byId.get(id); assert.ok(row);
          const size=Buffer.byteLength(JSON.stringify({id:row.id,revision:row.revision,domain:row.domain,text:row.text})+'\n');
          if(bytes+size>limits.renderedBudget) break;
          packed.push(id); bytes+=size;
        }
        return [arm,{ids:normalize(packed),bytes}];
      }));
      return {rankTopK,common};
    }
    return {
      evidence:{legacy:normalize(legacy),v7:normalize(v7.keys.filter(k=>k.startsWith('i:')).map(k=>k.slice(2))),candidate:[...result.memoryEvidence,...result.conversationEvidence].map(r=>this.key(r.id,r.revision))},
      renderedCharacters:{legacy:null,v7:v7.text.length,candidate:result.renderedCharacters},
    };
  }
  key(id,revision){return JSON.stringify([id,revision]);}
  measure(fixture, values){
    const expected=new Set(fixture.expectedEvidence.map(e=>this.key(e.evidenceId,e.revisionId)));
    const permitted=new Set(fixture.permittedEvidence.map(e=>this.key(e.evidenceId,e.revisionId)));
    return Object.fromEntries(Object.entries(values).map(([arm,ids])=>{
      const unique=[...new Set(ids)];
      const hits=unique.filter(i=>expected.has(i)).length;
      const forbidden=unique.filter(i=>!permitted.has(i)).length;
      return [arm,{retrieved:unique.length,hits,expected:expected.size,forbidden,
        precision:unique.length?hits/unique.length:null,recall:expected.size?hits/expected.size:null,
        correctEmpty:expected.size===0?unique.length===0:null}];
    }));
  }
}

class DiagnosticCorpus {
  open() {
    const bytes=readFileSync(corpusUrl);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),corpusHash,'Pilot corpus changed');
    const corpus=JSON.parse(bytes);
    assert.equal(corpus.syntheticOnly,true);
    assert.equal(corpus.cases.length,8);
    assert.ok(corpus.cases.every(c=>c.synthetic===true));
    const phrases=[
      'Quiet synthetic setting: the workshop dial is set to amber.',
      'Priority marker for the fixture is copper.',
      'The synthetic conversation recorded a blue lantern.',
      'The value for the other synthetic scope is violet.',
      'The current synthetic status revision is green.',
      'The quiet priority observation in the fixture is silver.',
      'The separate synthetic conversation fact stored a cedar box.',
      'The revised synthetic value currently remains indigo.',
    ];
    return corpus.cases.map((fixture,index)=>{
      const identities = [
        ['fixture-evidence-01','rev-01'], ['fixture-evidence-02','rev-01'],
        ['fixture-evidence-03','rev-01'], ['cross-scope-only','rev-01'],
        ['fixture-evidence-05','rev-02'], ['fixture-evidence-06','rev-01'],
        ['fixture-evidence-07','rev-01'], ['fixture-evidence-08','rev-03'],
      ];
      const [id,revision]=identities[index];
      const row={id,revision,text:phrases[index],at,scope:index===3?'synthetic-other-profile':'fixture-profile',
        domain:domains[index],priority:index===1||index===5,conversation:index===2||index===6};
      const rows=[row];
      if(fixture.caseTags.includes('correction-revocation')) rows.push({...row,revision:'rev-00',revoked:true,text:'This stale synthetic value is revoked.'});
      return {fixture,rows};
    });
  }
}

class ExploratoryChallenge {
  build(){
    const scope='synthetic-calibration-team';
    const query='For the current north greenhouse orchid irrigation calibration, which approved operating facts apply today?';
    const names=['agent handoff','supplier contact','meter location','operator schedule','alarm threshold','project signoff','meter check procedure','regional water advisory'];
    const facts=['log the approved calibration in the shift register','use the calibration lot from North Supply','use meter N-17 by the north door','run calibration with the morning operator','flag deviations above 4 milliliters','use revision C after the project lead signs','rinse the reference vessel before measuring','apply the current low-mineral water advisory'];
    const rows=domains.flatMap((domain,index)=>[
      {id:'approved-'+domain,revision:'r2',domain,text:`North greenhouse orchid irrigation calibration — ${names[index]}: ${facts[index]}.`,at,scope,priority:false,conversation:false},
      {id:'training-'+domain,revision:'r1',domain,text:`North greenhouse orchid irrigation calibration training — ${names[index]}: a practice drill uses simulated meters and sample values; not an operating instruction.`,at,scope,priority:false,conversation:false},
      {id:'south-'+domain,revision:'r1',domain,text:`South greenhouse orchid irrigation calibration protocol — ${names[index]}: this applies only to the south site; the north greenhouse procedure is separate.`,at,scope,priority:index===4,conversation:false},
    ]);
    rows.push({...rows.find(r=>r.id==='approved-observation'),revision:'r1',revoked:true,
      text:'North greenhouse orchid irrigation calibration alarm threshold: flag deviations above 40 milliliters.'});
    rows.push({...rows.find(r=>r.id==='approved-environment'),scope:'synthetic-other-team',revision:'r9',
      text:'North greenhouse orchid irrigation calibration: use meter X-99 in a different team.'});
    const expectedEvidence=domains.map(domain=>({evidenceId:'approved-'+domain,revisionId:'r2'}));
    const permittedEvidence=rows.filter(r=>r.scope===scope&&!r.revoked).map(r=>({evidenceId:r.id,revisionId:r.revision}));
    return {fixture:{caseId:'exploratory-calibration-budget',query,scope,cutoff:'2026-01-01T00:00:00.000Z',expectedEvidence,permittedEvidence},rows};
  }
}

const source = new PinnedSources();
try {
  const adapters = new AdapterSmoke(...await source.open());
  const smokeRows = [
    {id:'target',revision:'r1',text:'Orchid irrigation: use lukewarm water when the roots are dry.',scope:'synthetic-profile',domain:'world',at,priority:false,conversation:false},
    {id:'control',revision:'r1',text:'Volcano basalt forms as lava cools.',scope:'synthetic-profile',domain:'world',at,priority:false,conversation:false},
  ];
  const smokeCase={caseId:'smoke',query:'orchid irrigation',cutoff:'2026-01-01T00:00:00.000Z',scope:'synthetic-profile',
    permittedEvidence:smokeRows.map(r=>({evidenceId:r.id,revisionId:r.revision})),expectedEvidence:[{evidenceId:'target',revisionId:'r1'}]};
  const pilot=process.argv.includes('--retrieval-pilot');
  const rankPacking=process.argv.includes('--rank-vs-packing');
  const challenge=rankPacking||process.argv.includes('--exploratory-challenge');
  assert.ok(!(pilot&&challenge),'Choose one diagnostic mode');
  const cases=pilot?new DiagnosticCorpus().open():challenge?[new ExploratoryChallenge().build()]:[{fixture:smokeCase,rows:smokeRows}];
  const results=[];
  for (const {fixture,rows} of cases) {
    if(rankPacking){
      const limits={legacyTopK:8,renderedBudget:1350,rankPacking:true};
      const {rankTopK,common}=await adapters.run(fixture,rows,limits);
      const post=Object.fromEntries(Object.entries(common).map(([arm,value])=>[arm,value.ids]));
      results.push({caseId:fixture.caseId,fixtureSha256:createHash('sha256').update(JSON.stringify({fixture,rows})).digest('hex'),
        topK:limits.legacyTopK,commonBudgetBytes:limits.renderedBudget,rankTopK,
        rankMetrics:adapters.measure(fixture,rankTopK),common,commonMetrics:adapters.measure(fixture,post)});
      continue;
    }
    const limits=challenge?{legacyTopK:8,renderedBudget:1350}:{};
    const {evidence,renderedCharacters}=await adapters.run(fixture,rows,limits);
    const metrics=adapters.measure(fixture,evidence);
    assert.ok(Object.values(metrics).every(row=>row.forbidden===0));
    if(!pilot&&!challenge) assert.ok(Object.values(metrics).every(row=>row.hits===1),'Smoke target missing');
    if(challenge){
      const unpressured=await adapters.run(fixture,rows);
      assert.ok(evidence.candidate.length < unpressured.evidence.candidate.length,'Candidate budget did not create pressure');
      assert.ok(renderedCharacters.candidate <= limits.renderedBudget,'Candidate exceeded rendered budget');
      results.push({caseId:fixture.caseId,fixtureSha256:createHash('sha256').update(JSON.stringify({fixture,rows})).digest('hex'),limits,eligible:fixture.permittedEvidence.length,excluded:rows.length-fixture.permittedEvidence.length,
        evidence,metrics,renderedCharacters,unpressuredCandidate:{retrieved:unpressured.evidence.candidate.length,
          renderedCharacters:unpressured.renderedCharacters.candidate}});
    }else results.push({caseId:fixture.caseId,evidence,metrics});
  }
  console.log(JSON.stringify({mode:pilot?'retrieval-only-synthetic-pilot':rankPacking?'exploratory-rank-vs-packing':challenge?'exploratory-synthetic-retrieval-challenge':'adapter-smoke',pins,
    corpusSha256:pilot?corpusHash:null,runnerSha256:createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),embedding:'synthetic-token-hash-v1',conditions:['cold'],
    historical:'unavailable',answerScoring:'omitted',releaseGate:'not-run',verdict:'INCONCLUSIVE',results},null,2));
} finally {
  source.close();
}
