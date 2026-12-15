import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import worker from '../src/index.js';

const env = {
  SITE_ORIGINS: 'https://davincevisuals.com',
  ALLOWED_GITHUB_USERS: 'davincevisuals-commits',
  GITHUB_CLIENT_ID: 'test-client-id',
  GITHUB_CLIENT_SECRET: 'test-client-secret',
  STATE_SECRET: 'test-state-secret-with-enough-entropy',
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('only starts OAuth for an allowed website origin', async () => {
  const response = await worker.fetch(
    new Request('https://auth.example.workers.dev/auth?provider=github&site_id=attacker.example'),
    env,
  );
  assert.equal(response.status, 400);
});

test('starts GitHub OAuth with a signed, http-only state cookie and least-privilege scope', async () => {
  const response = await worker.fetch(
    new Request('https://auth.example.workers.dev/auth?provider=github&site_id=davincevisuals.com'),
    env,
  );
  const authorizeUrl = new URL(response.headers.get('Location'));
  assert.equal(response.status, 302);
  assert.equal(authorizeUrl.origin, 'https://github.com');
  assert.equal(authorizeUrl.searchParams.get('scope'), 'public_repo');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), 'https://auth.example.workers.dev/callback');
  assert.match(response.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Lax/);
  assert.ok(authorizeUrl.searchParams.get('state'));
});

test('rejects callback state that does not match the secure cookie', async () => {
  const response = await worker.fetch(
    new Request('https://auth.example.workers.dev/callback?code=example&state=invalid'),
    env,
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /could not be verified/);
});

test('only returns a GitHub access token to the configured editor account', async () => {
  const authResponse = await worker.fetch(
    new Request('https://auth.example.workers.dev/auth?provider=github&site_id=davincevisuals.com'),
    env,
  );
  const state = new URL(authResponse.headers.get('Location')).searchParams.get('state');
  const cookie = authResponse.headers.get('Set-Cookie').split(';', 1)[0];
  globalThis.fetch = async (input) => {
    if (String(input) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'test-access-token' });
    }
    if (String(input) === 'https://api.github.com/user') {
      return Response.json({ login: 'davincevisuals-commits', name: 'Davince Visuals' });
    }
    throw new Error(`Unexpected request: ${input}`);
  };

  const callbackResponse = await worker.fetch(
    new Request(`https://auth.example.workers.dev/callback?code=example&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookie },
    }),
    env,
  );
  const html = await callbackResponse.text();
  assert.equal(callbackResponse.status, 200);
  assert.match(html, /authorization:github:success/);
  assert.match(html, /test-access-token/);
  assert.match(callbackResponse.headers.get('Set-Cookie'), /Max-Age=0/);
});

test('does not disclose a token to a GitHub account outside the allowlist', async () => {
  const authResponse = await worker.fetch(
    new Request('https://auth.example.workers.dev/auth?provider=github&site_id=davincevisuals.com'),
    env,
  );
  const state = new URL(authResponse.headers.get('Location')).searchParams.get('state');
  const cookie = authResponse.headers.get('Set-Cookie').split(';', 1)[0];
  globalThis.fetch = async (input) => {
    if (String(input) === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'must-not-be-shared' });
    }
    if (String(input) === 'https://api.github.com/user') {
      return Response.json({ login: 'someone-else' });
    }
    throw new Error(`Unexpected request: ${input}`);
  };

  const callbackResponse = await worker.fetch(
    new Request(`https://auth.example.workers.dev/callback?code=example&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookie },
    }),
    env,
  );
  const html = await callbackResponse.text();
  assert.match(html, /authorization:github:error/);
  assert.match(html, /not allowed to edit/);
  assert.doesNotMatch(html, /must-not-be-shared/);
});
