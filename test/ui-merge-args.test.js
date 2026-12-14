'use strict';

// Regression tests for the dormant-driver merge in
// _rewriteBrowserStepsToAtomicAgents (planSkillsV2.js).
// Root cause being guarded: a compiled plan whose screen.task.agent step
// carried a designed data pipe (prompt: "…use this extracted data:
// {{prev_stdout}}") was rebuilt by the merge emit as
// args:{prompt: userMessage} — the "verbatim request wins" doctrine — so the
// fill step received the raw ask with NO resume data, and the auto-loop
// invented {{name}}/{{email}}/{{resume_path}} placeholders it typed into a
// live form. sibling args (text/service/title) were dropped the same way.

const { _rewriteBrowserStepsToAtomicAgents } = require('../src/nodes/planSkillsV2');
const { keyboardAgent } = require('../../mcp-services/command-service/src/skills/keyboard.agent.cjs');

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name); console.log(`  ✗ ${name} ${extra}`); }
}
const logger = { info: () => {}, warn: () => {}, debug: () => {} };
const USER = '[File: /tmp/resume.docx]\nI need you to fill out this form on this page based on my resume.';

(async () => {

console.log('\n--- materialize emit: {{prev_stdout}} prompt survives the merge ---');
{
  const plan = [
    { skill: 'doc.read', args: { path: '/tmp/resume.docx' }, description: 'read resume' },
    { skill: 'screen.task.agent',
      description: 'Drive the UI: On the current web page, locate and populate the application form',
      args: { prompt: 'On the current web page, locate and populate the application form using the information from /tmp/resume.docx — use this extracted data:\n{{prev_stdout}}' } },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, USER);
  const st = out.find(s => s.skill === 'screen.task.agent');
  check('doc.read passes through', out[0].skill === 'doc.read', out.map(s => s.skill).join(' → '));
  check('screen.task step exists', !!st);
  check('crafted prompt preserved verbatim', st && st.args.prompt === plan[1].args.prompt,
    st ? st.args.prompt.slice(0, 80) : 'missing');
  check('prompt is NOT raw userMessage', st && st.args.prompt !== USER);
  check('{{prev_stdout}} token still present', st && /\{\{prev_stdout\}\}/.test(st.args.prompt));
}

console.log('\n--- multi_lane fill step: sibling args survive the merge ---');
{
  const plan = [
    { skill: 'shell.run', args: { command: 'open https://doc.new' }, description: 'open a fresh doc' },
    { skill: 'screen.task.agent',
      description: 'Drive the UI: fill the doc',
      args: { prompt: 'Focus the already-open Google Doc. Select-all + paste the provided text.',
              text: '{{prev_stdout}}', service: 'google_docs', title: 'george washington' } },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, 'write up george washington in google docs');
  const st = out.find(s => s.skill === 'screen.task.agent');
  check('text arg carried', st && st.args.text === '{{prev_stdout}}', JSON.stringify(st?.args));
  check('service arg carried', st && st.args.service === 'google_docs');
  check('title arg carried', st && st.args.title === 'george washington');
  check('prompt preserved (hasTemplate)', st && st.args.prompt === plan[1].args.prompt);
}

console.log('\n--- verbatim doctrine: no templates → userMessage still wins ---');
{
  const plan = [
    { skill: 'screen.task.agent',
      description: 'Drive the UI: In the Spotify desktop app, create playlist X',
      args: { prompt: 'In the Spotify desktop app, navigate to your library and create a playlist called X' } },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, 'make me a playlist called X in spotify');
  const st = out.find(s => s.skill === 'screen.task.agent');
  check('reworded planner goal replaced by userMessage',
    st && st.args.prompt === 'make me a playlist called X in spotify', st?.args.prompt);
}

console.log('\n--- dormant rewrite: browser.agent → screen.task with userMessage ---');
{
  const plan = [
    { skill: 'browser.agent', args: { task: 'go to gmail and read the top message' }, description: 'gmail' },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, 'check my email');
  const st = out.find(s => s.skill === 'screen.task.agent');
  check('browser.agent collapsed to screen.task', !!st, out.map(s => s.skill).join(' → '));
  check('prompt is userMessage', st && st.args.prompt === 'check my email', st?.args.prompt);
  check('no extraArgs leaked', st && !st.args.text && !st.args.service);
}

console.log('\n--- merged pair, no templates → one step, userMessage prompt ---');
{
  const plan = [
    { skill: 'screen.task.agent', args: { prompt: 'open the doc' }, description: 'a' },
    { skill: 'screen.task.agent', args: { prompt: 'type the summary' }, description: 'b' },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, 'summarize this in the doc');
  const sts = out.filter(s => s.skill === 'screen.task.agent');
  check('two screen.task steps merged to one', sts.length === 1, out.map(s => s.skill).join(' → '));
  check('merged prompt is userMessage', sts[0] && sts[0].args.prompt === 'summarize this in the doc');
}

console.log('\n--- mixed merge keeps template flag if ANY contributor has one ---');
{
  const plan = [
    { skill: 'screen.task.agent', args: { prompt: 'open the form' }, description: 'a' },
    { skill: 'screen.task.agent', args: { prompt: 'fill it with {{prev_stdout}}', text: '{{prev_stdout}}' }, description: 'b' },
  ];
  const out = _rewriteBrowserStepsToAtomicAgents(plan, logger, 'fill the form');
  const sts = out.filter(s => s.skill === 'screen.task.agent');
  check('merged into one step', sts.length === 1, out.map(s => s.skill).join(' → '));
  check('merged prompt is NOT userMessage', sts[0] && sts[0].args.prompt !== 'fill the form', sts[0]?.args.prompt);
  check('merged goal contains both clauses', sts[0] && /open the form/.test(sts[0].args.prompt) && /\{\{prev_stdout\}\}/.test(sts[0].args.prompt));
  check('text arg carried', sts[0] && sts[0].args.text === '{{prev_stdout}}');
}

console.log('\n--- keyboard.agent: pure-{{token}} text refused before any key event ---');
{
  const r1 = await keyboardAgent({ text: '{{email}}' });
  check('{{email}} refused', r1.ok === false && /unresolved template token/.test(r1.error || ''), JSON.stringify(r1));
  const r2 = await keyboardAgent({ text: '{{name}}{{email}}' });
  check('concatenated tokens refused', r2.ok === false && /unresolved template token/.test(r2.error || ''));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log('FAILED:', failures.join(', ')); process.exit(1); }
})();
