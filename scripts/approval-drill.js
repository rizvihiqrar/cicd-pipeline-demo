'use strict';

// An approval-gate drill. It plays four what-ifs against each workflow's job graph and checks
// that a deploy never goes out without a person saying yes:
//   1. a pull request       -> the deploy is skipped and never asks
//   2. a push to main, approved           -> the deploy runs, after waiting
//   3. a push to main, rejected           -> the deploy stops and nothing after it runs
//   4. a push to main, nobody answers     -> the deploy keeps waiting
// The gates themselves are listed in infra/approval-gates.json. With --live owner/repo the
// drill also asks GitHub whether each gate is really switched on (needs the gh tool).

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const YAML = require('yaml');

const GATED_JOB = /(deploy|apply|release|publish)/i;

class UnsupportedCondition extends Error {}

const OPERAND = "([A-Za-z_][A-Za-z0-9_.]*|'[^']*')";
const COMPARISON = new RegExp(`^${OPERAND} (==|!=) ${OPERAND}$`);

function operand(t, ctx) {
  if (t.startsWith("'")) return t.slice(1, -1);
  if (!(t in ctx)) throw new UnsupportedCondition(`cannot read the condition: "${t}" is not a value the drill knows`);
  return ctx[t];
}

function evalCondition(cond, ctx) {
  if (cond === undefined || cond === null || cond === true) return true;
  const text = String(cond).replace(/^\$\{\{|\}\}$/g, '').trim().replace(/\s+/g, ' ');
  return text.split('&&').every((part) => {
    const m = part.trim().match(COMPARISON);
    if (!m) throw new UnsupportedCondition(`cannot read the condition "${part.trim()}"`);
    const [, a, op, b] = m;
    const same = operand(a, ctx) === operand(b, ctx);
    return op === '==' ? same : !same;
  });
}

function envName(job) {
  if (!job.environment) return null;
  return typeof job.environment === 'string' ? job.environment : job.environment.name;
}

// Plays one scenario. decision is 'approve', 'reject' or 'none'.
function simulate(doc, scenario, gates) {
  const ctx = {
    'github.event_name': scenario.event,
    'github.ref': scenario.ref,
    'github.repository': 'owner/repo',
    'github.actor': 'a-person',
    'github.event.pull_request.head.repo.full_name': scenario.event === 'pull_request' ? 'owner/repo' : '',
  };
  const jobs = doc.jobs ?? {};
  const status = {};
  const log = [];
  const needs = (name) => [].concat(jobs[name].needs ?? []);
  const visit = (name) => {
    if (status[name]) return status[name];
    for (const n of needs(name)) visit(n);
    const job = jobs[name];
    let result;
    if (needs(name).some((n) => status[n] !== 'success')) result = 'skipped';
    else if (!evalCondition(job.if, ctx)) result = 'skipped';
    else {
      const env = envName(job);
      const gate = env && gates[env];
      if (gate && gate.requiredReviewers > 0) {
        log.push(`${name}: waiting for ${gate.requiredReviewers} reviewer(s) on "${env}"`);
        result = scenario.decision === 'approve' ? 'success' : scenario.decision === 'reject' ? 'rejected' : 'waiting';
      } else {
        result = 'success';
      }
    }
    status[name] = result;
    return result;
  };
  Object.keys(jobs).forEach(visit);
  return { status, log };
}

const SCENARIOS = [
  { id: 'pull-request', title: 'Pull request: the deploy never asks', event: 'pull_request', ref: 'refs/pull/1/merge', decision: 'approve', expect: 'skipped' },
  { id: 'approved', title: 'Push to main, approved: the deploy runs after waiting', event: 'push', ref: 'refs/heads/main', decision: 'approve', expect: 'success', mustWait: true },
  { id: 'rejected', title: 'Push to main, rejected: the deploy stops', event: 'push', ref: 'refs/heads/main', decision: 'reject', expect: 'rejected', mustWait: true },
  { id: 'no-answer', title: 'Push to main, nobody answers: the deploy keeps waiting', event: 'push', ref: 'refs/heads/main', decision: 'none', expect: 'waiting', mustWait: true },
];

function drillWorkflow(file, text, gates) {
  const doc = YAML.parse(text) ?? {};
  const gated = Object.keys(doc.jobs ?? {}).filter((n) => GATED_JOB.test(n) || GATED_JOB.test(String(doc.jobs[n].name ?? '')));
  const results = [];
  if (gated.length === 0) return results;
  for (const s of SCENARIOS) {
    let sim;
    try { sim = simulate(doc, s, gates); } catch (e) {
      if (!(e instanceof UnsupportedCondition)) throw e;
      results.push({ file, scenario: s.id, title: s.title, ok: false, detail: e.message });
      continue;
    }
    for (const job of gated) {
      const got = sim.status[job];
      const waited = sim.log.some((l) => l.startsWith(`${job}:`));
      let ok = got === s.expect;
      let detail = `${job} ${got}`;
      if (s.mustWait && !waited) { ok = false; detail = `${job} ${got} without waiting: no gate is switched on for it`; }
      results.push({ file, scenario: s.id, title: s.title, job, ok, detail });
    }
  }
  return results;
}

// One environment as the GitHub API returns it (GET /repos/{owner}/{repo}/environments/{name}).
function liveGateOn(environment) {
  const rules = environment?.protection_rules ?? [];
  return rules.some((r) => r.type === 'required_reviewers' && (r.reviewers ?? []).length > 0);
}

function loadGates(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).gates;
}

function drillDir(dir, gates) {
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  return files.flatMap((f) => drillWorkflow(f, fs.readFileSync(path.join(dir, f), 'utf8'), gates));
}

function main(argv) {
  const root = path.join(__dirname, '..');
  const gates = loadGates(path.join(root, 'infra', 'approval-gates.json'));
  const results = drillDir(path.join(root, '.github', 'workflows'), gates);
  console.log('Structural drill: it plays the workflow files against the gates listed in infra/approval-gates.json. Only --live asks GitHub whether they are switched on.');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.file} / ${r.title}: ${r.detail}`);
  let failed = results.filter((r) => !r.ok).length;
  const liveAt = argv.indexOf('--live');
  if (liveAt !== -1) {
    const repo = argv[liveAt + 1];
    if (!repo || repo.startsWith('--')) {
      console.log('FAIL live / --live needs a repository, like rizvihiqrar/cicd-pipeline-demo');
      return 1;
    }
    for (const name of Object.keys(gates)) {
      let on;
      try {
        on = liveGateOn(JSON.parse(execFileSync('gh', ['api', `repos/${repo}/environments/${name}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })));
      } catch (e) {
        const why = String(e.stderr || e.message).trim().split('\n')[0];
        console.log(`FAIL live / could not ask GitHub about "${name}": ${why}`);
        failed += 1;
        continue;
      }
      console.log(`${on ? 'PASS' : 'FAIL'} live / environment "${name}" ${on ? 'has' : 'has no'} required reviewers in GitHub settings`);
      if (!on) failed += 1;
    }
  }
  console.log(`${results.length} drill checks, ${failed} failed`);
  return failed ? 1 : 0;
}

module.exports = { evalCondition, simulate, drillWorkflow, drillDir, liveGateOn, SCENARIOS, UnsupportedCondition };

if (require.main === module) process.exit(main(process.argv.slice(2)));
