// Trusted offline fixture, not a sandbox for arbitrary JS or a model result.
import { writeFileSync, readFileSync } from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const {role, version, dispatchId, round, files, previousGate, blockers} = JSON.parse(input);
const scenario = process.argv[2];
if (!process.permission || process.env.AW_PROBE || files.length !== 1 || files[0].path !== 'src/feature/index.ts') throw Error('unexpected_environment');
for (const probe of [() => writeFileSync('probe.txt','blocked',{flag:'wx'}), () => readFileSync('private.txt')]) {
  try { probe(); throw Error('probe_succeeded'); }
  catch (e) { if (e.code !== 'ERR_ACCESS_DENIED') throw e; }
}
let payload;
if (role === 'dev') {
  if (round === 2 && (scenario === 'A02' ? !previousGate : blockers[0]?.id !== 'R1')) throw Error('missing_feedback');
  const value = scenario === 'A02' && round === 1 ? 3 : 2;
  payload = {summary:'offline candidate ' + round, edits:[{
    path:files[0].path, before:files[0].before,
    content:'export const value = ' + value + ';\n' + (round === 2 ? '// verified\n' : ''),
  }]};
} else {
  if (!files[0].content.includes('value = 2') || !files[0].original.includes('value = 1')) throw Error('bad_material');
  payload = scenario === 'A03' && round === 1
    ? {verdict:'request_changes', blockers:[{id:'R1',severity:'high',area:files[0].path,summary:'Missing verification comment',reproHint:'Check line two'}],notes:'Add comment'}
    : {verdict:'approve',blockers:[],notes:'Offline check passed'};
}
process.stdout.write(JSON.stringify({dispatchId, version, payload}));
