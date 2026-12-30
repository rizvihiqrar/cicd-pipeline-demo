'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const root = path.join(__dirname, '..', '..');
const text = fs.readFileSync(path.join(root, '.github', 'workflows', 'terraform.yml'), 'utf8');
const wf = YAML.parse(text);
const runs = (job) => wf.jobs[job].steps.map((s) => s.run ?? '').join('\n');
const tracked = (dir) => fs.readdirSync(dir, { recursive: true }).map(String);

describe('terraform.yml shape', () => {
  it('runs the four checks before anything is planned', () => {
    const r = runs('checks');
    expect(r).toMatch(/terraform -chdir=terraform fmt -check/);
    expect(r).toMatch(/terraform -chdir=terraform validate/);
    expect(r).toMatch(/tflint --chdir=terraform$/m);
    expect(r).toMatch(/checkov -d terraform --framework terraform secrets/);
    expect(wf.jobs.plan.needs).toBe('checks');
  });

  it('saves the plan and applies that exact file, not a fresh plan', () => {
    expect(runs('plan')).toMatch(/plan .*-out=tfplan/);
    expect(runs('apply')).toMatch(/apply -input=false tfplan/);
    expect(runs('apply')).not.toMatch(/-auto-approve/);
    expect(wf.jobs.apply.needs).toBe('plan');
  });

  it('applies only on main, in the terraform-apply environment', () => {
    expect(wf.jobs.apply.if).toContain("refs/heads/main");
    expect(wf.jobs.apply.if).toContain("!= 'pull_request'");
    expect(wf.jobs.apply.environment.name).toBe('terraform-apply');
  });

  it('posts the plan as a pull request comment, and only that job can write to pull requests', () => {
    expect(wf.jobs.comment.permissions['pull-requests']).toBe('write');
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const j of ['checks', 'plan', 'apply']) expect(wf.jobs[j].permissions).toBeUndefined();
    expect(wf.jobs.comment.if).toContain('pull_request');
  });

  it('has no cloud login and no stored secret', () => {
    expect(text).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
    expect(text).not.toMatch(/id-token/);
  });
});

describe('terraform folder', () => {
  const files = tracked(path.join(root, 'terraform'));

  it('has the lock file, so every run uses the same provider build', () => {
    expect(files).toContain('.terraform.lock.hcl');
    expect(fs.readFileSync(path.join(root, 'terraform', '.terraform.lock.hcl'), 'utf8')).toMatch(/h1:/);
  });

  it('pins the terraform and provider versions', () => {
    const main = fs.readFileSync(path.join(root, 'terraform', 'main.tf'), 'utf8');
    expect(main).toMatch(/required_version\s*=\s*">= 1\.9\.0"/);
    expect(main).toMatch(/version\s*=\s*"~> 2\.5"/);
  });

  it('uses only the free local provider', () => {
    const main = fs.readFileSync(path.join(root, 'terraform', 'main.tf'), 'utf8');
    expect(main).toMatch(/hashicorp\/local/);
    expect(main).not.toMatch(/provider "(aws|azurerm|google)"/);
  });

  it('keeps state, plans and output out of the repository', () => {
    const ignore = fs.readFileSync(path.join(root, 'terraform', '.gitignore'), 'utf8');
    for (const p of ['out/', '.terraform/', 'tfplan', '*.tfstate']) expect(ignore).toContain(p);
  });
});
