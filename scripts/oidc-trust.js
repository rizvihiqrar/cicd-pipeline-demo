'use strict';

// A mock of the "cloud" half of a keyless login. A real cloud keeps a trust policy that says
// which GitHub token it will accept (who issued it, who it is for, which repository and
// environment). This reads the claims of a token and says yes or no, with the reason.
// It checks claims only; a real cloud also checks the token's signature against the
// issuer's published keys, which needs the network.

const fs = require('fs');

// GitHub can write the owner and repository ids into the subject (repo:owner@123/name@456:environment:x).
// The ids are removed before comparing, so the policy reads the same either way.
const plainSubject = (sub) => String(sub).replace(/@\d+/g, '');

function evaluate(claims, policy, nowSeconds = Math.floor(Date.now() / 1000)) {
  const reasons = [];
  if (claims.iss !== policy.issuer) reasons.push(`issuer is ${claims.iss}, expected ${policy.issuer}`);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(policy.audience)) reasons.push(`audience ${aud.join(',')} is not ${policy.audience}`);
  if (plainSubject(claims.sub) !== policy.subject) reasons.push(`subject is ${claims.sub}, expected ${policy.subject}`);
  for (const [k, v] of Object.entries(policy.claims ?? {})) {
    if (claims[k] !== v) reasons.push(`${k} is ${claims[k]}, expected ${v}`);
  }
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) reasons.push('the token has expired');
  if (typeof claims.iat === 'number' && nowSeconds - claims.iat > policy.maxTokenAgeSeconds) {
    reasons.push(`the token is older than ${policy.maxTokenAgeSeconds} seconds`);
  }
  return { allowed: reasons.length === 0, reasons };
}

function main(argv) {
  const get = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const policyPath = get('--policy') ?? 'infra/oidc/trust-policy.json';
  const claimsPath = get('--claims');
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  if (!claimsPath) {
    console.log('No --claims file given. This is what the mock cloud will accept:');
    console.log(JSON.stringify({ issuer: policy.issuer, audience: policy.audience, subject: policy.subject, ...policy.claims }, null, 2));
    return 0;
  }
  const claims = JSON.parse(fs.readFileSync(claimsPath, 'utf8'));
  for (const k of ['iss', 'aud', 'sub', 'repository', 'ref', 'environment', 'job_workflow_ref', 'run_id']) {
    if (claims[k] !== undefined) console.log(`  ${k.padEnd(18)} ${claims[k]}`);
  }
  const verdict = evaluate(claims, policy);
  if (verdict.allowed) {
    console.log('ALLOW: the claims match the trust policy. A real cloud would now hand back a short-lived access token.');
    return 0;
  }
  console.log('DENY:');
  verdict.reasons.forEach((r) => console.log(`  - ${r}`));
  return 1;
}

module.exports = { evaluate };

if (require.main === module) process.exit(main(process.argv.slice(2)));
