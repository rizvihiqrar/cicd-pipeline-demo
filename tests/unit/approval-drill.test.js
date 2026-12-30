'use strict';

const fs = require('fs');
const path = require('path');
const { evalCondition, drillWorkflow, drillDir, liveGateOn, SCENARIOS } = require('../../scripts/approval-drill');

const root = path.join(__dirname, '..', '..');
const dir = path.join(root, '.github', 'workflows');
const gates = JSON.parse(fs.readFileSync(path.join(root, 'infra', 'approval-gates.json'), 'utf8')).gates;
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
const failures = (rs) => rs.filter((r) => !r.ok);

describe('the real workflows', () => {
  it('pass all four scenarios for every gated job', () => {
    const results = drillDir(dir, gates);
    expect(failures(results)).toEqual([]);
    // ci-cd.yml deploy and terraform.yml apply, four scenarios each
    expect(results).toHaveLength(2 * SCENARIOS.length);
  });

  it('every environment used by a gated job is listed in approval-gates.json', () => {
    expect(Object.keys(gates).sort()).toEqual(['staging', 'terraform-apply']);
  });
});

describe('breaking the gate makes the drill fail', () => {
  it('no gate listed for the environment: the approved run never waited', () => {
    const r = drillWorkflow('ci-cd.yml', read('ci-cd.yml'), {});
    const bad = failures(r);
    expect(bad.map((b) => b.scenario).sort()).toEqual(['approved', 'no-answer', 'rejected']);
    expect(bad[0].detail).toMatch(/without waiting/);
  });

  it('a gate with zero reviewers is the same as no gate', () => {
    const r = drillWorkflow('ci-cd.yml', read('ci-cd.yml'), { staging: { requiredReviewers: 0 } });
    expect(failures(r)).not.toHaveLength(0);
  });

  it('the environment line removed from the deploy job', () => {
    const text = read('ci-cd.yml').replace(/[ ]{4}environment:\r?\n[ ]{6}name: staging\r?\n[ ]{6}url: .*\r?\n/, '');
    expect(text).not.toEqual(read('ci-cd.yml'));
    expect(failures(drillWorkflow('ci-cd.yml', text, gates)).length).toBeGreaterThan(0);
  });

  it('the main-only condition removed: a pull request would reach the gate', () => {
    const text = read('ci-cd.yml').replace("    if: github.ref == 'refs/heads/main'\r\n", '').replace("    if: github.ref == 'refs/heads/main'\n", '');
    expect(text).not.toEqual(read('ci-cd.yml'));
    const bad = failures(drillWorkflow('ci-cd.yml', text, gates));
    expect(bad.map((b) => b.scenario)).toContain('pull-request');
  });

  it('a condition the drill cannot read is reported, not guessed', () => {
    const text = read('ci-cd.yml').replace("if: github.ref == 'refs/heads/main'", 'if: contains(github.ref, \'main\')');
    const r = drillWorkflow('ci-cd.yml', text, gates);
    expect(failures(r)[0].detail).toMatch(/cannot read the condition/);
  });
});

describe('scenario outcomes', () => {
  const byScenario = (rs) => Object.fromEntries(rs.map((r) => [r.scenario, r.detail]));

  it('ci-cd.yml deploy: skipped, success, rejected, waiting', () => {
    expect(byScenario(drillWorkflow('ci-cd.yml', read('ci-cd.yml'), gates))).toEqual({
      'pull-request': 'deploy skipped',
      approved: 'deploy success',
      rejected: 'deploy rejected',
      'no-answer': 'deploy waiting',
    });
  });

  it('terraform.yml apply behaves the same', () => {
    expect(byScenario(drillWorkflow('terraform.yml', read('terraform.yml'), gates))).toEqual({
      'pull-request': 'apply skipped',
      approved: 'apply success',
      rejected: 'apply rejected',
      'no-answer': 'apply waiting',
    });
  });

  it('a workflow with no deploy or apply job has nothing to drill', () => {
    expect(drillWorkflow('oidc-demo.yml', read('oidc-demo.yml'), gates)).toEqual([]);
  });
});

describe('evalCondition', () => {
  const ctx = { 'github.ref': 'refs/heads/main', 'github.event_name': 'push' };

  it('reads equals, not-equals and and', () => {
    expect(evalCondition("github.ref == 'refs/heads/main'", ctx)).toBe(true);
    expect(evalCondition("github.ref == 'refs/heads/dev'", ctx)).toBe(false);
    expect(evalCondition("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'", ctx)).toBe(true);
    expect(evalCondition("github.ref == 'refs/heads/main' && github.event_name == 'pull_request'", ctx)).toBe(false);
  });

  it('treats a missing condition as true and strips the wrapper', () => {
    expect(evalCondition(undefined, ctx)).toBe(true);
    expect(evalCondition("${{ github.ref == 'refs/heads/main' }}", ctx)).toBe(true);
  });

  it('reads a folded multi-line condition', () => {
    expect(evalCondition("github.event_name == 'push' &&\n github.ref == 'refs/heads/main'", ctx)).toBe(true);
  });

  it('throws on something it cannot read', () => {
    expect(() => evalCondition("contains(github.ref, 'main')", ctx)).toThrow(/cannot read/);
  });

  it('throws on an or, a not and a context name it does not know instead of guessing', () => {
    expect(() => evalCondition("github.ref == 'refs/heads/main' || github.event_name == 'push'", ctx)).toThrow(/cannot read/);
    expect(() => evalCondition("!(github.ref == 'refs/heads/main')", ctx)).toThrow(/cannot read/);
    expect(() => evalCondition("vars.DEPLOY == 'yes'", ctx)).toThrow(/not a value the drill knows/);
  });
});

describe('liveGateOn', () => {
  it('true when a required_reviewers rule has reviewers', () => {
    expect(liveGateOn({ protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] })).toBe(true);
  });

  it('false for no rules, a wait timer only, or an empty reviewer list', () => {
    expect(liveGateOn({ protection_rules: [] })).toBe(false);
    expect(liveGateOn({ protection_rules: [{ type: 'wait_timer', wait_timer: 5 }] })).toBe(false);
    expect(liveGateOn({ protection_rules: [{ type: 'required_reviewers', reviewers: [] }] })).toBe(false);
    expect(liveGateOn(undefined)).toBe(false);
  });
});
