'use strict';

const fs = require('fs');
const path = require('path');
const { checkWorkflow, checkDir, requiresMain, RULES } = require('../../scripts/workflow-policy');

const dir = path.join(__dirname, '..', '..', '.github', 'workflows');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
const rulesHit = (text) => [...new Set(checkWorkflow('t.yml', text).map((f) => f.rule))];

const GOOD = `
on:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
  deploy:
    needs: build
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: staging
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::123456789012:role/deploy
          aws-region: ca-central-1
`;

describe('the real workflows', () => {
  it('pass every rule', () => {
    const { files, failures } = checkDir(dir);
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(failures).toEqual([]);
  });

  it('lists eight rules with unique ids', () => {
    expect(new Set(RULES.map(([id]) => id)).size).toBe(8);
  });
});

describe('a clean keyless workflow', () => {
  it('passes', () => {
    expect(rulesHit(GOOD)).toEqual([]);
  });
});

describe('WP-1 no long-lived cloud key', () => {
  it('catches an access key id and secret as login inputs', () => {
    const bad = GOOD.replace('role-to-assume: arn:aws:iam::123456789012:role/deploy',
      'aws-access-key-id: ${{ secrets.AWS_ACCESS_KEY_ID }}\n          aws-secret-access-key: ${{ secrets.AWS_SECRET_ACCESS_KEY }}');
    expect(rulesHit(bad)).toContain('WP-1');
  });

  it('catches a key held in an environment variable', () => {
    const bad = GOOD.replace('    steps:\n      - uses: aws', '    env:\n      AWS_SECRET_ACCESS_KEY: x\n    steps:\n      - uses: aws');
    expect(rulesHit(bad)).toContain('WP-1');
  });

  it('catches a key written into the file', () => {
    expect(rulesHit(GOOD + '# note\n      - run: echo AKIAIOSFODNN7EXAMPLE\n')).toContain('WP-1');
  });

  it('catches a client secret stored as a repository secret', () => {
    expect(rulesHit(GOOD + '      - run: login ${{ secrets.AZURE_CLIENT_SECRET }}\n')).toContain('WP-1');
  });

  it('allows the built-in token and a comment that mentions a key', () => {
    const ok = GOOD + '      # the old way used AKIAIOSFODNN7EXAMPLE and secrets.AWS_SECRET_KEY\n      - run: echo ${{ secrets.GITHUB_TOKEN }}\n';
    expect(rulesHit(ok)).toEqual([]);
  });
});

describe('WP-2 and WP-3 id-token permission', () => {
  it('WP-2: a keyless login without id-token: write', () => {
    expect(rulesHit(GOOD.replace('      id-token: write\n', ''))).toContain('WP-2');
  });

  it('WP-2: a job that asks for the token URL without the permission', () => {
    const bad = GOOD.replace(/[ ]{6}- uses: aws[\s\S]*$/, '      - run: curl "$ACTIONS_ID_TOKEN_REQUEST_URL"\n').replace('      id-token: write\n', '');
    expect(rulesHit(bad)).toContain('WP-2');
  });

  it('WP-3: id-token: write at the top of the file', () => {
    expect(rulesHit(GOOD.replace('permissions:\n  contents: read\njobs', 'permissions:\n  contents: read\n  id-token: write\njobs'))).toContain('WP-3');
  });
});

describe('WP-4 no token minting on pull requests', () => {
  it('flags a job that can mint a token when pull requests trigger the workflow', () => {
    const bad = GOOD.replace('on:\n  push:\n    branches: [main]', 'on:\n  pull_request:\n  push:\n    branches: [main]').replace("    if: github.ref == 'refs/heads/main'\n", '');
    expect(rulesHit(bad)).toContain('WP-4');
  });

  it('allows it when the job is limited to main', () => {
    const ok = GOOD.replace('on:\n  push:\n    branches: [main]', 'on:\n  pull_request:\n  push:\n    branches: [main]');
    expect(rulesHit(ok)).toEqual([]);
  });
});

describe('WP-5 and WP-6 deploy gates', () => {
  it('WP-5: a deploy job with no environment', () => {
    expect(rulesHit(GOOD.replace('    environment: staging\n', ''))).toContain('WP-5');
  });

  it('WP-6: a deploy job that is not limited to main', () => {
    const bad = GOOD.replace("    if: github.ref == 'refs/heads/main'\n", '').replace('on:\n  push:\n    branches: [main]', 'on:\n  pull_request:\n  push:\n    branches: [main]');
    expect(rulesHit(bad)).toContain('WP-6');
  });

  it('WP-6: a push trigger on any branch', () => {
    const bad = GOOD.replace("    if: github.ref == 'refs/heads/main'\n", '').replace('    branches: [main]', '    branches: [main, dev]');
    expect(rulesHit(bad)).toContain('WP-6');
  });

  it('matches the job display name too', () => {
    const bad = GOOD.replace('  deploy:\n', '  ship:\n    name: Deploy to staging\n').replace('    environment: staging\n', '');
    expect(rulesHit(bad)).toContain('WP-5');
  });
});

describe('what counts as limited to main', () => {
  it('accepts a plain and of comparisons that includes the main ref', () => {
    expect(requiresMain("github.ref == 'refs/heads/main'")).toBe(true);
    expect(requiresMain("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'")).toBe(true);
    expect(requiresMain("${{ github.ref == 'refs/heads/main' }}")).toBe(true);
  });

  it('rejects a != comparison, an or, a not and a call', () => {
    expect(requiresMain("github.ref != 'refs/heads/main'")).toBe(false);
    expect(requiresMain("github.ref == 'refs/heads/main' || github.event_name == 'pull_request'")).toBe(false);
    expect(requiresMain("!(github.ref == 'refs/heads/main')")).toBe(false);
    expect(requiresMain("contains(github.ref, 'refs/heads/main')")).toBe(false);
    expect(requiresMain(undefined)).toBe(false);
  });

  it('WP-6 flags a deploy whose condition only mentions main', () => {
    const bad = GOOD.replace("if: github.ref == 'refs/heads/main'", "if: github.ref == 'refs/heads/main' || github.event_name == 'pull_request'").replace('on:\n  push:\n    branches: [main]', 'on:\n  pull_request:\n  push:\n    branches: [main]');
    expect(rulesHit(bad)).toEqual(expect.arrayContaining(['WP-4', 'WP-6']));
  });
});

describe('WP-7 and WP-8', () => {
  it('WP-7: no top-level permissions', () => {
    expect(rulesHit(GOOD.replace('permissions:\n  contents: read\njobs', 'jobs'))).toContain('WP-7');
  });

  it('WP-8: an action that follows a moving branch', () => {
    expect(rulesHit(GOOD.replace('actions/checkout@v7', 'actions/checkout@main'))).toContain('WP-8');
  });
});

describe('the real files with one habit removed', () => {
  it('ci-cd.yml without its environment fails WP-5', () => {
    const bad = read('ci-cd.yml').replace(/[ ]{4}environment:\r?\n[ ]{6}name: staging\r?\n[ ]{6}url: .*\r?\n/, '');
    expect(bad).not.toEqual(read('ci-cd.yml'));
    expect(rulesHit(bad)).toContain('WP-5');
  });

  it('oidc-demo.yml with the job permission removed fails WP-2', () => {
    const bad = read('oidc-demo.yml').replace('      id-token: write\n', '');
    expect(rulesHit(bad)).toContain('WP-2');
  });

  it('terraform.yml with apply opened to pull requests fails WP-6', () => {
    const bad = read('terraform.yml').replace("    if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'\n", '');
    expect(rulesHit(bad)).toContain('WP-6');
  });
});
