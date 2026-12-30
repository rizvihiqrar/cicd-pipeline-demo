'use strict';

// Reads GitHub Actions workflow files and checks the habits that keep a pipeline safe:
// no long-lived cloud keys, keyless (OIDC) logins done narrowly, deploys that wait for
// an approval gate. Text only: it needs no network and no cloud account.

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const LOGIN_ACTIONS = [/^aws-actions\/configure-aws-credentials@/, /^azure\/login@/, /^google-github-actions\/auth@/];
const KEY_INPUTS = ['aws-access-key-id', 'aws-secret-access-key', 'credentials_json', 'creds', 'client-secret'];
const KEY_ENV = /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|ARM_CLIENT_SECRET|AZURE_CLIENT_SECRET|GOOGLE_CREDENTIALS|GOOGLE_APPLICATION_CREDENTIALS_JSON)$/;
const KEY_SECRET = /secrets\.[A-Za-z0-9_]*(ACCESS_KEY|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|SERVICE_ACCOUNT|_CREDENTIALS)[A-Za-z0-9_]*/i;
const KEY_LITERAL = /(AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const GATED_JOB = /(deploy|apply|release|publish)/i;

const RULES = [
  ['WP-1', 'No long-lived cloud key'],
  ['WP-2', 'A keyless login has id-token: write'],
  ['WP-3', 'id-token: write is on the job, not the whole workflow'],
  ['WP-4', 'A job that can mint a token does not run on pull requests'],
  ['WP-5', 'A deploy or apply job waits on an environment'],
  ['WP-6', 'A deploy or apply job runs only from main'],
  ['WP-7', 'The workflow sets default permissions'],
  ['WP-8', 'Actions are not pinned to a moving branch'],
];

const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

function triggers(doc) {
  const on = doc.on ?? doc[true] ?? {};
  if (typeof on === 'string') return { [on]: {} };
  if (Array.isArray(on)) return Object.fromEntries(on.map((n) => [n, {}]));
  return on;
}

function jobText(job) {
  return YAML.stringify(job);
}

function hasIdTokenWrite(perms) {
  return Boolean(perms) && typeof perms === 'object' && perms['id-token'] === 'write';
}

// True only for a condition that is a plain "and" of comparisons and includes github.ref == 'refs/heads/main'.
// An "or", a "not" or a != comparison on the ref does not count.
function requiresMain(cond) {
  const text = String(cond ?? '').replace(/^\$\{\{|\}\}$/g, '').trim().replace(/\s+/g, ' ');
  if (text === '' || text.includes('||') || text.includes('(') || /![^=]/.test(text)) return false;
  return text.split('&&').some((part) => part.trim() === "github.ref == 'refs/heads/main'");
}

function onlyMain(doc, job) {
  if (requiresMain(job.if)) return true;
  const t = triggers(doc);
  if ('pull_request' in t || 'pull_request_target' in t) return false;
  const branches = asArray(t.push?.branches);
  const others = Object.keys(t).filter((k) => k !== 'push' && k !== 'workflow_dispatch');
  return others.length === 0 && branches.length > 0 && branches.every((b) => b === 'main');
}

function checkWorkflow(file, text) {
  const out = [];
  const fail = (rule, where, message) => out.push({ rule, file, where, message });
  const doc = YAML.parse(text) ?? {};
  const jobs = doc.jobs ?? {};
  const t = triggers(doc);

  // WP-1: scan the raw text so a key hidden in any field is found.
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.trim().startsWith('#')) return;
    if (KEY_LITERAL.test(line)) fail('WP-1', `line ${i + 1}`, 'a key or private key is written into the file');
    if (KEY_SECRET.test(line)) fail('WP-1', `line ${i + 1}`, 'a stored secret that looks like a long-lived cloud key');
  });
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of asArray(job.steps)) {
      for (const k of Object.keys(step.with ?? {})) {
        if (KEY_INPUTS.includes(k.toLowerCase())) fail('WP-1', `jobs.${name}`, `the login input ${k} carries a stored key`);
      }
    }
    for (const env of [doc.env, job.env, ...asArray(job.steps).map((s) => s.env)]) {
      for (const k of Object.keys(env ?? {})) {
        if (KEY_ENV.test(k)) fail('WP-1', `jobs.${name}`, `the variable ${k} holds a long-lived key`);
      }
    }
  }

  // WP-7 and WP-3
  if (doc.permissions === undefined) fail('WP-7', 'workflow', 'no top-level permissions block, so the token gets the repository default');
  if (hasIdTokenWrite(doc.permissions)) fail('WP-3', 'workflow', 'id-token: write is granted to every job');

  for (const [name, job] of Object.entries(jobs)) {
    const body = jobText(job);
    const uses = asArray(job.steps).map((s) => String(s.uses ?? ''));
    const logsIn = uses.some((u) => LOGIN_ACTIONS.some((re) => re.test(u)));
    const mints = body.includes('ACTIONS_ID_TOKEN_REQUEST_URL');
    const canMint = hasIdTokenWrite(job.permissions) || hasIdTokenWrite(doc.permissions);

    // WP-2
    if ((logsIn || mints) && !canMint) fail('WP-2', `jobs.${name}`, 'it logs in without a stored key but never asks for id-token: write');
    // WP-4
    if (canMint && ('pull_request' in t || 'pull_request_target' in t) && !onlyMain(doc, job)) {
      fail('WP-4', `jobs.${name}`, 'it can mint a token and can run on a pull request');
    }
    // WP-5 and WP-6
    if (GATED_JOB.test(name) || GATED_JOB.test(String(job.name ?? ''))) {
      if (!job.environment) fail('WP-5', `jobs.${name}`, 'no environment, so no approval gate can be switched on');
      if (!onlyMain(doc, job)) fail('WP-6', `jobs.${name}`, 'it is not limited to main');
    }
    // WP-8
    for (const u of uses) {
      if (/@(main|master|HEAD)$/.test(u)) fail('WP-8', `jobs.${name}`, `${u} follows a moving branch`);
    }
  }
  return out;
}

function checkDir(dir) {
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  const results = [];
  for (const f of files) results.push(...checkWorkflow(f, fs.readFileSync(path.join(dir, f), 'utf8')));
  return { files, failures: results };
}

function main(argv) {
  const dir = argv[0] ?? path.join(__dirname, '..', '.github', 'workflows');
  const { files, failures } = checkDir(dir);
  for (const [id, title] of RULES) {
    const bad = failures.filter((f) => f.rule === id);
    console.log(`${bad.length ? 'FAIL' : 'PASS'} ${id} ${title}`);
    for (const b of bad) console.log(`       ${b.file} ${b.where}: ${b.message}`);
  }
  console.log(`${files.length} workflow files checked, ${failures.length} problems`);
  return failures.length ? 1 : 0;
}

module.exports = { checkWorkflow, checkDir, requiresMain, RULES };

if (require.main === module) process.exit(main(process.argv.slice(2)));
