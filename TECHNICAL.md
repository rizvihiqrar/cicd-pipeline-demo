# Technical guide

[← Back to overview](README.md)

How the pipeline is built, how the three platforms differ, and how to run and change it.

## Contents

- [Features](#features)
- [Workflow checks](#workflow-checks)
- [Approval-gate drill](#approval-gate-drill)
- [Keyless logins with OIDC](#keyless-logins-with-oidc)
- [Terraform pipeline](#terraform-pipeline)
- [Three-platform comparison](#three-platform-comparison)
- [Configuration](#configuration)
- [CI integration](#ci-integration)
- [API](#api)
- [Test coverage](#test-coverage)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Project structure](#project-structure)

## Features

### Five stages that gate each other

```
lint ──► unit-test ──► integration-test ──► build-artifact ──► deploy
```

Each stage only runs when the previous one passes. Failing tests block the artifact build, and a failed build blocks the deploy.

| Stage | What it does |
|---|---|
| `lint` | ESLint code quality gate |
| `unit-test` | Jest unit tests, with the coverage report published as an artifact |
| `integration-test` | Playwright API tests against a live Express server |
| `build-artifact` | Packages the app into a tarball and uploads it as a pipeline artifact |
| `deploy` | Downloads the artifact, lists it and runs a **simulated** deploy to staging (no server) |

<a href="docs/assets/actions-run.png">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/actions-run-dark.png">
    <img src="docs/assets/actions-run.png" alt="A GitHub Actions run page with a graph of five green jobs: Lint 15 seconds, Unit Tests 18 seconds, Integration Tests 34 seconds, Build Artifact 14 seconds, Deploy to Staging 4 seconds">
  </picture>
</a>

*The job graph of a real run on main, with the time each stage took. The deploy job links to its `staging` environment URL.*

#### Limits

- Only the GitHub Actions workflow runs from this repository's checks. The GitLab CI and Azure DevOps files express the same pipeline in their own syntax.
- The deploy step is simulated: it lists the artifact and prints what a real deploy would do.

### Tests that block a bad build

Unit tests run first, because they are fast. Integration tests then start a real Express server and call it over HTTP, so a break in routing, validation or headers is caught before anything is packaged. When the first run on main failed at the unit-test stage, the later stages were skipped:

<a href="docs/assets/actions-workflow-runs.png">
  <img src="docs/assets/actions-workflow-runs.png" alt="Run history of the CI / CD Pipeline workflow on main: one failed run followed by five passing runs">
</a>

*The workflow's run history on main. The failed run is the first one; the next commit added the tests that met the coverage threshold.*

<a href="docs/assets/playwright-report.png">
  <img src="docs/assets/playwright-report.png" alt="The Playwright HTML report listing 14 passed tests from products.spec.js, each tagged smoke or regression">
</a>

*The Playwright report from a local run of `npm run test:integration`. The integration job uploads the same report as a build artifact.*

### Artifacts that carry the evidence

Each run keeps three artifacts: the coverage report, the Playwright report and the packaged app.

<a href="docs/assets/actions-artifacts.png">
  <img src="docs/assets/actions-artifacts.png" alt="Artifacts table of a GitHub Actions run: coverage-report, playwright-report and product-api, with sizes and SHA-256 digests">
</a>

*The Artifacts table of a real run.*

| Artifact | Made by | Kept for |
|---|---|---|
| `coverage-report` | `unit-test` | 30 days |
| `playwright-report` | `integration-test` | 30 days |
| `product-api` (`product-api.tar.gz`) | `build-artifact` | 7 days |

The tarball holds `src`, `server.js`, `package.json`, `package-lock.json` and production `node_modules` only. Tests, coverage, the Playwright report and `.git` are excluded.

### Workflow checks

[`scripts/workflow-policy.js`](scripts/workflow-policy.js) reads every file in `.github/workflows/` and applies eight rules. It reads text only, so it needs no network. The lint job runs it (`npm run check:workflows`) and 25 unit tests cover it, including one test per rule that breaks a real workflow file and expects the rule to fail.

| Id | Rule | Fails when |
|---|---|---|
| WP-1 | No long-lived cloud key | a login step takes `aws-access-key-id`, `client-secret` or similar; a variable such as `AWS_SECRET_ACCESS_KEY` is set; a `secrets.*` name looks like a cloud key; or a key such as `AKIA...` is written in the file. Comment lines are skipped |
| WP-2 | A keyless login has `id-token: write` | a job uses a cloud login action, or reads `ACTIONS_ID_TOKEN_REQUEST_URL`, without that permission |
| WP-3 | `id-token: write` is on the job | it is granted at the top of the file, so every job could mint a token |
| WP-4 | No token on pull requests | a job that can mint a token can also run from a pull request |
| WP-5 | A deploy waits on an environment | a job named or titled deploy, apply, release or publish has no `environment:` |
| WP-6 | A deploy runs only from main | the same job has no `if` that requires `github.ref == 'refs/heads/main'` (a plain `&&` of comparisons; an `||`, a `!` or a `!=` on the ref does not count), and the workflow can run from a pull request or another branch |
| WP-7 | Default permissions are set | there is no top-level `permissions:` block |
| WP-8 | Actions are not on a moving branch | `uses: owner/action@main` (or `master`, `HEAD`) |

```bash
npm run check:workflows     # PASS or FAIL for each rule, with the file and job that broke it
```

#### Limits

- WP-1 goes by names and patterns, so a stored cloud key under an unusual secret name would slip through. Treat it as a strong habit check, not a scanner; Checkov's secrets scan in the Terraform workflow is the second net.
- It checks the files, not the settings behind them. Whether a gate is switched on is the drill's `--live` check.
- A third-party action can still read the token it is given. WP-8 stops the easiest swap, and pinning to a full commit hash is the stronger habit.

### Approval-gate drill

[`scripts/approval-drill.js`](scripts/approval-drill.js) walks each workflow's job graph (`needs`, `if`, `environment`) four times. The gates it expects are written in [`infra/approval-gates.json`](infra/approval-gates.json).

| Scenario | Expected for the deploy or apply job |
|---|---|
| Pull request | skipped: it never asks anyone |
| Push to main, approved | waits for the gate, then runs |
| Push to main, rejected | waits, then stops; the jobs after it are skipped |
| Push to main, nobody answers | keeps waiting |

A job that runs without waiting fails the drill ("without waiting: no gate is switched on for it"). The `if` reader understands `==`, `!=` and `&&` over quoted text and the github context names it knows. Anything else (an `||`, a `!`, a function call, an unknown name such as `vars.X`) is reported as unreadable rather than guessed. The default run is a structural drill of the files; only `--live` shows whether the gates are switched on in GitHub.

```bash
npm run drill:approval                                          # the files
npm run drill:approval -- --live rizvihiqrar/cicd-pipeline-demo # also asks GitHub (needs the gh tool)
```

`--live` fails until Required reviewers is ticked on each environment, which is a setting only the repository owner can change. 17 unit tests cover the drill, including removing the `environment:` line, removing the main-only condition and listing a gate with zero reviewers.

### Keyless logins with OIDC

[`oidc-demo.yml`](.github/workflows/oidc-demo.yml) runs on `main` in the `staging` environment. Its one job holds `id-token: write`, asks GitHub for a token for the audience `api://cicd-pipeline-demo-mock`, masks it, keeps only the decoded claims, and hands them to [`scripts/oidc-trust.js`](scripts/oidc-trust.js). That script stands in for the cloud: it compares the claims with [`infra/oidc/trust-policy.json`](infra/oidc/trust-policy.json) (issuer, audience, subject, repository, branch, and an age limit of 600 seconds) and prints ALLOW, or DENY with every reason. A real cloud also checks the token's signature against GitHub's published keys; the mock does not.

| Claim | Value in a deploy to staging |
|---|---|
| `sub` | `repo:rizvihiqrar/cicd-pipeline-demo:environment:staging` |
| `aud` | `api://cicd-pipeline-demo-mock` |
| `ref` | `refs/heads/main` |

GitHub may write numeric owner and repository ids into the subject (`repo:owner@123/name@456:environment:staging`); the mock removes them before comparing, which the first real run on main showed was needed. A pull request run has a different `sub` (`...:pull_request`), so it is denied: that is why WP-4 keeps token-minting jobs off pull requests. 15 unit tests cover the decision and the command line. A long-lived key is the thing to avoid: it can leak, it does not expire, and it works from anywhere. WP-1 is the check that stops one from being added.

### Terraform pipeline

[`terraform.yml`](.github/workflows/terraform.yml) runs on pull requests and pushes that touch `terraform/`. The stack in [`terraform/`](terraform) writes one file with the free built-in `local` provider, so there is no cloud account and nothing is stored.

| Job | What it does |
|---|---|
| `checks` | `terraform fmt -check`, `terraform validate`, TFLint, then Checkov on the Terraform files and for committed secrets |
| `plan` | `terraform plan -out=tfplan`; uploads the plan and shows it in the run summary |
| `comment` | pull requests from this repository only: creates or updates one comment with the plan. It is the only job with `pull-requests: write` |
| `apply` | only on `main`, in the `terraform-apply` environment (waits for a person once Required reviewers is on); applies the saved `tfplan`, not a fresh plan, so what runs is what was reviewed |

The lock file lists checksums for Linux, Windows and macOS, so every run uses the same provider build. TFLint (v0.66.0) and Checkov (3.4.20) are pinned, so a new release cannot turn the checks red by itself. Run the checks locally with Docker, with no install:

```bash
docker run --rm -v "$PWD/terraform:/w" -w /w hashicorp/terraform:1.9 fmt -check
docker run --rm -v "$PWD/terraform:/w" -w /w ghcr.io/terraform-linters/tflint:latest
docker run --rm -v "$PWD/terraform:/w" bridgecrew/checkov -d /w --framework terraform secrets
```

Each check was broken once on purpose: bad spacing fails `fmt` (exit 3), a misspelled variable fails `validate` (1), a variable with no type fails TFLint (2), and a key written into a default fails Checkov (1). 9 unit tests read `terraform.yml` and the folder so none of this can be taken out quietly. The first run of the workflow on GitHub is the live proof; the stack cannot touch anything outside the runner.

## Three-platform comparison

The same pipeline logic is expressed in three different CI/CD syntaxes:

| Platform | Config file | Job gating | Artifact handoff | Deploy gate |
|---|---|---|---|---|
| **GitHub Actions** | [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml) | `needs:` | `upload-artifact` / `download-artifact` | `environment: staging` + required reviewers |
| **GitLab CI** | [`.gitlab-ci.yml`](.gitlab-ci.yml) | `needs:` + `stages:` | `artifacts: paths:` | `when: manual` |
| **Azure DevOps** | [`azure-pipelines.yml`](azure-pipelines.yml) | `dependsOn:` | `PublishBuildArtifacts` / `DownloadBuildArtifacts` | `deployment:` job + `environment:` approval |

### Key syntax differences

```yaml
# Job dependency — "don't run until X passes"
GitHub Actions:  needs: [unit-test]
GitLab CI:       needs: [unit-test]
Azure DevOps:    dependsOn: UnitTest

# Artifact — pass a file from one job to the next
GitHub Actions:  uses: actions/upload-artifact@v7   /   actions/download-artifact@v8
GitLab CI:       artifacts: paths: [artifact/]       /   (auto-downloaded via needs:)
Azure DevOps:    PublishBuildArtifacts@1             /   DownloadBuildArtifacts@0

# Deploy gate — require a human to approve before deploy runs
GitHub Actions:  environment: staging  (add reviewers in Settings → Environments)
GitLab CI:       when: manual          (click Play in the GitLab pipeline UI)
Azure DevOps:    deployment: + environment: staging  (add approvals in Pipelines → Environments)

# Deploy only from main, not PRs
GitHub Actions:  if: github.ref == 'refs/heads/main'
GitLab CI:       only: [main]
Azure DevOps:    condition: eq(variables['Build.SourceBranch'], 'refs/heads/main')
```

### Other differences worth knowing

| Topic | GitHub Actions | GitLab CI | Azure DevOps |
|---|---|---|---|
| Node setup | `actions/setup-node@v7` | `node:24-alpine` image | `NodeTool@0` (`24.x`) |
| Browsers for integration tests | `npx playwright install chromium --with-deps` | `mcr.microsoft.com/playwright:v1.66.1-noble` image | `npx playwright install chromium --with-deps` |
| Coverage | Uploaded as the `coverage-report` artifact | Artifact, plus a `coverage:` regex and a Cobertura report for the GitLab UI | `PublishCodeCoverageResults@2` plus a `coverage-report` pipeline artifact |
| Triggers | Push and pull request to `main` | Defaults | Push and pull request to `main` |

## Configuration

The pipeline is configured by a few files. Defaults come from the files in the repository.

| Setting | Where | Value | What it does |
|---|---|---|---|
| Node version | Workflow and pipeline files | `24` | Runtime for every job, except GitLab's integration job, which uses the Node in the Playwright image (26) |
| Coverage minimum | [`jest.config.cjs`](jest.config.cjs) `coverageThreshold.global.lines` | `80` | Unit-test job fails below 80% line coverage |
| Coverage scope | [`jest.config.cjs`](jest.config.cjs) `collectCoverageFrom` | `src/**/*.js` | Which files count toward coverage |
| Port | `PORT` environment variable | `3001` | Port the API listens on |
| Integration base URL | [`playwright.config.js`](playwright.config.js) `use.baseURL` | `http://localhost:3001` | Where the tests send requests |
| Server start | [`playwright.config.js`](playwright.config.js) `webServer` | `node server.js`, 10 s timeout | Playwright starts the API itself and waits for `/health` |
| Test timeout | [`playwright.config.js`](playwright.config.js) `timeout` | `15000` ms | Per-test limit |
| Retries | [`playwright.config.js`](playwright.config.js) `retries` | `0` | A failing test fails the job |
| Reporters | [`playwright.config.js`](playwright.config.js) `reporter` | `html` (to `playwright-report/`) and `list` | Report uploaded as an artifact |
| Staging gate | GitHub: Settings → Environments → `staging` | Required reviewers | Optional: when set, pauses the deploy until a person approves. Not set in this repo, so runs on `main` go straight through |
| Artifact retention | Workflow file `retention-days` | 30 (reports), 7 (package) | How long artifacts are kept |

## CI integration

The GitHub Actions workflow is [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). It runs on pushes and pull requests to `main`. The deploy job only runs on `main`. Each job lists the previous one under `needs:`:

```yaml
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci
      - run: npm run lint

  unit-test:
    needs: lint
    runs-on: ubuntu-latest
    steps:
      # ...checkout, setup-node, npm ci...
      - run: npm run test:unit -- --coverage --coverageReporters=text --coverageReporters=lcov
      - uses: actions/upload-artifact@v7
        if: always()
        with: { name: coverage-report, path: coverage/, retention-days: 30 }
```

The deploy job runs in a GitHub Environment, which is where an approval gate is switched on:

```yaml
  deploy:
    name: Deploy to Staging
    needs: build-artifact
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment:
      name: staging
      url: https://example.com/api/products
    steps:
      - uses: actions/download-artifact@v8
        with: { name: product-api }
      # ...verify the tarball, then the simulated deploy
```

The same gate in GitLab CI and Azure DevOps:

```yaml
# .gitlab-ci.yml
deploy:
  stage: deploy
  needs: [build-artifact]
  when: manual
  only:
    - main
```

```yaml
# azure-pipelines.yml
- stage: Deploy
  dependsOn: BuildArtifact
  condition: and(succeeded(), eq(variables['Build.SourceBranch'], 'refs/heads/main'))
  jobs:
  - deployment: DeployToStaging
    environment: staging
```

To make the GitHub deploy wait for a person, add required reviewers under **Settings → Environments → staging**. Dependabot pull requests run through the same workflow before they are merged.

## API

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Health check |
| GET | `/api/products` | List all products |
| GET | `/api/products/:id` | Get product by ID |
| POST | `/api/products` | Create a product |
| PUT | `/api/products/:id` | Update a product |
| DELETE | `/api/products/:id` | Delete a product |

**Product schema:**

```json
{
  "id": 1,
  "name": "Widget",
  "category": "Tools",
  "price": 9.99,
  "stock": 50,
  "createdAt": "2025-01-01T00:00:00.000Z"
}
```

| Layer | Tool |
|---|---|
| API | Node.js, Express |
| Unit tests | Jest, Supertest |
| Integration tests | Playwright (API mode) |
| Linting | ESLint 10 |
| CI/CD | GitHub Actions, GitLab CI, Azure DevOps |

## Test coverage

**Unit tests** (`tests/unit/`, 108 tests: 42 for the API and 66 for the pipeline checks):

- `productService.test.js`: create, getAll, getById, update, remove, and the validation rules
- `routes.test.js`: route handlers tested with a mock-injected service (the same pattern as Moq in C# unit testing), covering the 200, 201, 204, 400 and 404 paths
- `errorHandler.test.js`: the error-handling middleware
- `workflow-policy.test.js`, `approval-drill.test.js`, `oidc-trust.test.js`, `terraform-pipeline.test.js`: the checks described under [Features](#workflow-checks), 25, 17, 15 and 9 tests (rule by rule, each with a deliberate break)

**Integration tests** (`tests/integration/`, 14 tests):

- Full CRUD flow against a live Express server
- Validation error responses (missing name, negative price, fractional stock)
- 404 cases for unknown IDs
- Response header checks (`Content-Type` present, `X-Powered-By` absent)

Tests carry an `@smoke` or `@regression` tag in the title, so a subset can be run with Playwright's `--grep`.

Line coverage is 81.8% against the 80% minimum. `src/app.js` shows 0% in the unit run because the unit tests call the services and routes directly; the integration tests are what start the app.

## FAQ

### Why is the deploy only simulated?

The pipeline is the demonstration. The deploy job downloads the real artifact, lists it and prints what a real deploy would do (copy the tarball to a server, push a container image, or call a deploy hook). It needs no credentials or hosting.

### Why does the routes test inject a mock service?

[`src/routes/products.js`](src/routes/products.js) is a route factory that takes its service as an argument. That lets `routes.test.js` test the HTTP behaviour without the real in-memory store, while the integration tests cover the real wiring.

### Why is `server.js` separate from `src/app.js`?

So tests can import the app without starting a server. `server.js` only reads `PORT` and calls `listen`.

### Why one pipeline on three platforms?

Teams move between CI systems. The comparison tables show that the ideas are the same (order, artifacts, a human gate, deploy only from main) and only the syntax changes.

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| `npm run test:integration` fails with a port error | Something else is using port 3001 | Stop that process, or set `PORT` and the Playwright `baseURL` to match |
| Unit-test job fails with a coverage message | Line coverage fell below 80% | Add tests, or run `npm run test:unit -- --coverage` to see uncovered lines |
| Integration job fails on a fresh machine with a missing browser | Playwright browsers are not installed | Run `npx playwright install chromium` |
| Deploy job never starts | It waits for approval (only when reviewers are set), or the run is not on `main` | Approve it under the run's **Review deployments**, or check the branch |
| Deploy job is skipped on a pull request | `if: github.ref == 'refs/heads/main'` | Expected: only `main` deploys |
| Lint passes locally but fails in CI | Different Node or dependency versions | Use Node 24 and `npm ci`, as CI does |

## Development

`package.json` overrides `glob` and `minimatch` to their patched majors, because Jest 30 and its coverage tooling still ask for versions with open advisories. Remove the two overrides once `npm audit` stays clean without them.

```bash
npm install
npm run lint              # ESLint
npm run test:unit         # Jest unit tests
npm run check:workflows   # the eight workflow rules
npm run drill:approval    # the approval-gate drill
npm run check:oidc        # prints what the mock trust policy accepts
npm run test:integration  # Playwright integration tests
npm start                 # API on http://localhost:3001
```

To refresh the screenshots in `docs/assets/`:

```bash
npm run test:integration                       # builds playwright-report/ for the report screenshot
cd scripts/screenshots
npm install && npx playwright install chromium
npm run capture                                # or: npm run capture -- actions-run actions-artifacts
```

The capture script ([`scripts/screenshots/capture.mjs`](scripts/screenshots/capture.mjs)) takes pictures of a real public run on `main` and of the local Playwright report. To use a newer run, change `RUN` in the script.

## Project structure

```
cicd-pipeline-demo/
├── src/
│   ├── services/
│   │   └── productService.js       # Business logic + in-memory store
│   ├── routes/
│   │   └── products.js             # Route factory — accepts service dependency
│   └── middleware/
│       └── errorHandler.js
├── server.js                       # Entry point (separate from app for testability)
├── tests/
│   ├── unit/
│   │   ├── productService.test.js
│   │   ├── routes.test.js
│   │   └── errorHandler.test.js
│   └── integration/
│       └── products.spec.js
├── scripts/
│   ├── workflow-policy.js          # Eight rules over the workflow files
│   ├── approval-drill.js           # Approve / reject / no-answer drill
│   ├── oidc-trust.js               # Mock cloud trust policy check
│   └── screenshots/                # Playwright script that refreshes the screenshots
├── infra/
│   ├── approval-gates.json         # The gates the drill expects
│   └── oidc/trust-policy.json      # Mock trust policy for the OIDC demo
├── terraform/                      # Local-provider stack for the Terraform pipeline
├── docs/assets/                    # Banner and screenshots used by the READMEs
├── .github/workflows/ci-cd.yml     # GitHub Actions pipeline
├── .github/workflows/terraform.yml # Terraform: checks, plan comment, approved apply
├── .github/workflows/oidc-demo.yml # Keyless token and mock trust policy
├── .gitlab-ci.yml                  # GitLab CI pipeline
├── azure-pipelines.yml             # Azure DevOps pipeline
├── jest.config.cjs
├── playwright.config.js
└── eslint.config.js
```
