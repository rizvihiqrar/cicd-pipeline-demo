'use strict';

const fs = require('fs');
const path = require('path');
const { evaluate } = require('../../scripts/oidc-trust');

const policy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'infra', 'oidc', 'trust-policy.json'), 'utf8'));
const NOW = 1_800_000_000;
const good = {
  iss: policy.issuer,
  aud: policy.audience,
  sub: policy.subject,
  repository: 'rizvihiqrar/cicd-pipeline-demo',
  ref: 'refs/heads/main',
  iat: NOW - 30,
  exp: NOW + 300,
};
const reasons = (claims) => evaluate(claims, policy, NOW).reasons.join(' | ');

describe('the mock trust policy', () => {
  it('allows the claims of the real staging deploy', () => {
    expect(evaluate(good, policy, NOW)).toEqual({ allowed: true, reasons: [] });
  });

  it('accepts a subject that carries the numeric owner and repository ids', () => {
    expect(evaluate({ ...good, sub: 'repo:rizvihiqrar@343611746/cicd-pipeline-demo@1422448971:environment:staging' }, policy, NOW).allowed).toBe(true);
  });

  it('still denies another repository when ids are present', () => {
    expect(reasons({ ...good, sub: 'repo:someone@1/fork@2:environment:staging' })).toMatch(/subject/);
  });

  it('accepts an audience list that includes the right one', () => {
    expect(evaluate({ ...good, aud: ['other', policy.audience] }, policy, NOW).allowed).toBe(true);
  });

  it('denies a token from another issuer', () => {
    expect(reasons({ ...good, iss: 'https://evil.example' })).toMatch(/issuer/);
  });

  it('denies a token meant for another audience', () => {
    expect(reasons({ ...good, aud: 'sts.amazonaws.com' })).toMatch(/audience/);
  });

  it('denies another repository, even with the right environment name', () => {
    const r = reasons({ ...good, sub: 'repo:someone-else/fork:environment:staging', repository: 'someone-else/fork' });
    expect(r).toMatch(/subject/);
    expect(r).toMatch(/repository/);
  });

  it('denies a pull request run (its subject names the pull request)', () => {
    expect(reasons({ ...good, sub: 'repo:rizvihiqrar/cicd-pipeline-demo:pull_request', ref: 'refs/pull/9/merge' })).toMatch(/subject/);
  });

  it('denies another environment', () => {
    expect(reasons({ ...good, sub: 'repo:rizvihiqrar/cicd-pipeline-demo:environment:production' })).toMatch(/subject/);
  });

  it('denies another branch', () => {
    expect(reasons({ ...good, ref: 'refs/heads/dev' })).toMatch(/ref is refs\/heads\/dev/);
  });

  it('denies an expired token', () => {
    expect(reasons({ ...good, exp: NOW - 1 })).toMatch(/expired/);
  });

  it('denies a token with no expiry', () => {
    const noExp = { ...good };
    delete noExp.exp;
    expect(reasons(noExp)).toMatch(/expired/);
  });

  it('denies a token older than the limit even if it has not expired', () => {
    expect(reasons({ ...good, iat: NOW - 601, exp: NOW + 5000 })).toMatch(/older than 600/);
  });

  it('lists every reason, not just the first', () => {
    const r = evaluate({ ...good, iss: 'x', aud: 'y', ref: 'z' }, policy, NOW);
    expect(r.reasons).toHaveLength(3);
  });
});

describe('the command line', () => {
  const { spawnSync } = require('child_process');
  const script = path.join(__dirname, '..', '..', 'scripts', 'oidc-trust.js');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: path.join(__dirname, '..', '..') });

  it('with no flags prints what the policy accepts and exits 0', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(policy.subject);
  });

  it('with only --claims uses the default policy file instead of reading a flag as a file name', () => {
    const file = path.join(require('os').tmpdir(), `claims-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...good, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 }));
    const r = run('--claims', file);
    fs.rmSync(file);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('ALLOW');
  });

  it('exits 1 with the reasons when the claims are wrong', () => {
    const file = path.join(require('os').tmpdir(), `claims-bad-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...good, aud: 'other', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 }));
    const r = run('--claims', file);
    fs.rmSync(file);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/DENY[\s\S]*audience/);
  });
});
