// deploy/eks/deploy.sh refuses to render when config.env or secrets.env sets a name the Deployment pins (secrets.env is
// the last envFrom source, so a pinned name there would override the gate's AUTH_ALB_* values). Runs the real script on
// copies of the example files in a temporary folder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const EKS = join(process.cwd(), 'deploy/eks');

function workdir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-eks-'));
  cpSync(join(EKS, 'templates'), join(dir, 'templates'), { recursive: true });
  copyFileSync(join(EKS, 'deploy.sh'), join(dir, 'deploy.sh'));
  for (const f of ['site', 'config', 'secrets']) copyFileSync(join(EKS, `${f}.env.example`), join(dir, `${f}.env`));
  appendFileSync(join(dir, 'site.env'), '\nIMAGE_TAG=0.0.0-test\n');
  writeFileSync(join(dir, 'oidc.env'), 'clientID=test-client-id\nclientSecret=not-a-real-secret\n');
  return dir;
}
const render = (dir: string) => spawnSync('bash', [join(dir, 'deploy.sh'), 'render'], { cwd: dir, encoding: 'utf8' });

describe('deploy.sh render and the pinned settings', () => {
  it('renders with the example files', () => {
    const dir = workdir();
    try {
      const r = render(dir);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(dir, '.build')), 'the render wrote .build/');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const line of ['AUTH_ALB_ARN=arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/other/0123456789abcdef', 'AUTH_ALB_ISSUER=https://evil.example', 'AUTH_ALB_CLIENT_ID=other', 'AUTH_MODE=disabled', 'TRUST_PROXY=true', 'ENVIRONMENT=development', 'PERSIST_DIR=/tmp/elsewhere']) {
    it(`dies when secrets.env sets ${line.trim().split(/\s*=/)[0]}`, () => {
      const dir = workdir();
      try {
        appendFileSync(join(dir, 'secrets.env'), `\n${line}\n`);
        const r = render(dir);
        assert.notEqual(r.status, 0, 'the render must not go ahead');
        assert.match(r.stderr, /secrets\.env must not set AUTH_MODE/);
        assert.ok(!r.stderr.includes('not-a-real-secret') && !r.stderr.includes(line.split('=')[1].trim()), 'the refusal names the rule, not the value');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('still dies when config.env sets one', () => {
    const dir = workdir();
    try {
      appendFileSync(join(dir, 'config.env'), '\nAUTH_ALB_ARN=arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/other/0123456789abcdef\n');
      const r = render(dir);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /config\.env must not set AUTH_MODE/);
      assert.ok(readFileSync(join(dir, 'config.env'), 'utf8').includes('AUTH_ALB_ARN'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
