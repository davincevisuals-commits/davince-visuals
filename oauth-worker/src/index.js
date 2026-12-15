const encoder = new TextEncoder();
const STATE_MAX_AGE_SECONDS = 600;
const COOKIE_NAME = 'decap_oauth_state';

function base64UrlEncode(value) {
  const bytes = typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64UrlEncode(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function allowedOrigins(env) {
  return (env.SITE_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      try {
        const parsed = new URL(origin);
        return parsed.protocol === 'https:' && parsed.origin === origin ? parsed.origin : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function cookieValue(request, name) {
  const cookieHeader = request.headers.get('Cookie') || '';
  for (const part of cookieHeader.split(';')) {
    const [key, ...valueParts] = part.trim().split('=');
    if (key === name) return valueParts.join('=');
  }
  return null;
}

function securityHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  };
}

function callbackPage(origin, status, content, headers = {}) {
  const safeContent = JSON.stringify(content).replace(/</g, '\\u003c');
  const safeOrigin = JSON.stringify(origin).replace(/</g, '\\u003c');
  const script = `(() => {
    const targetOrigin = ${safeOrigin};
    const message = ${safeContent};
    const send = (event) => {
      if (event.source !== window.opener || event.origin !== targetOrigin || event.data !== 'authorizing:github') return;
      window.removeEventListener('message', send);
      window.opener.postMessage('authorization:github:${status}:' + JSON.stringify(message), targetOrigin);
    };
    window.addEventListener('message', send);
    if (window.opener) window.opener.postMessage('authorizing:github', targetOrigin);
  })();`;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>GitHub sign-in</title><body><p>Returning to the website editor…</p><script>${script}</script></body></html>`,
    {
      headers: securityHeaders({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        ...headers,
      }),
    },
  );
}

async function createState(origin, secret) {
  const payload = base64UrlEncode(JSON.stringify({
    origin,
    issuedAt: Math.floor(Date.now() / 1000),
    nonce: base64UrlEncode(crypto.getRandomValues(new Uint8Array(32))),
  }));
  return `${payload}.${await sign(payload, secret)}`;
}

async function verifyState(state, cookie, secret, origins) {
  if (!state || !cookie || !constantTimeEqual(state, cookie)) return null;
  const separator = state.lastIndexOf('.');
  if (separator <= 0) return null;
  const payload = state.slice(0, separator);
  const signature = state.slice(separator + 1);
  if (!constantTimeEqual(signature, await sign(payload, secret))) return null;

  try {
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
    const now = Math.floor(Date.now() / 1000);
    if (
      !origins.includes(claims.origin)
      || !Number.isInteger(claims.issuedAt)
      || claims.issuedAt > now + 60
      || now - claims.issuedAt > STATE_MAX_AGE_SECONDS
      || typeof claims.nonce !== 'string'
    ) return null;
    return claims;
  } catch {
    return null;
  }
}

function configIsReady(env) {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.STATE_SECRET);
}

async function startAuth(env, requestUrl) {
  const origins = allowedOrigins(env);
  const siteId = requestUrl.searchParams.get('site_id');
  if (requestUrl.searchParams.get('provider') !== 'github') {
    return new Response('Unsupported authentication provider.', {
      status: 400,
      headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  const origin = origins.find((allowedOrigin) => new URL(allowedOrigin).host === siteId);
  if (!origin || !configIsReady(env)) {
    return new Response('Authentication is not configured for this website.', {
      status: origin ? 503 : 400,
      headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  const state = await createState(origin, env.STATE_SECRET);
  const callbackUrl = `${requestUrl.origin}/callback`;
  const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
  authorizeUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
  authorizeUrl.searchParams.set('scope', 'public_repo');
  authorizeUrl.searchParams.set('state', state);

  return new Response(null, {
    status: 302,
    headers: securityHeaders({
      Location: authorizeUrl.toString(),
      'Set-Cookie': `${COOKIE_NAME}=${state}; Max-Age=${STATE_MAX_AGE_SECONDS}; Path=/callback; HttpOnly; Secure; SameSite=Lax`,
    }),
  });
}

async function finishAuth(request, env, requestUrl) {
  if (!configIsReady(env)) {
    return new Response('Authentication is not configured.', {
      status: 503,
      headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  const origins = allowedOrigins(env);
  const state = requestUrl.searchParams.get('state');
  const claims = await verifyState(
    state,
    cookieValue(request, COOKIE_NAME),
    env.STATE_SECRET,
    origins,
  );
  if (!claims) {
    return new Response('The sign-in request expired or could not be verified. Close this window and try again.', {
      status: 400,
      headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  const clearCookie = `${COOKIE_NAME}=; Max-Age=0; Path=/callback; HttpOnly; Secure; SameSite=Lax`;
  const clearHeader = { 'Set-Cookie': clearCookie };
  const githubError = requestUrl.searchParams.get('error');
  if (githubError) {
    return callbackPage(
      claims.origin,
      'error',
      { message: 'GitHub authorization was not completed.' },
      clearHeader,
    );
  }

  const code = requestUrl.searchParams.get('code');
  if (!code) {
    return new Response('GitHub did not return an authorization code.', {
      status: 400,
      headers: securityHeaders({ ...clearHeader, 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${requestUrl.origin}/callback`,
      state,
    }),
  });
  if (!tokenResponse.ok) {
    return callbackPage(
      claims.origin,
      'error',
      { message: 'GitHub sign-in failed. Please try again.' },
      clearHeader,
    );
  }
  const tokenData = await tokenResponse.json();
  if (typeof tokenData.access_token !== 'string' || tokenData.error) {
    return callbackPage(
      claims.origin,
      'error',
      { message: 'GitHub sign-in failed. Please try again.' },
      clearHeader,
    );
  }

  const userResponse = await fetch('https://api.github.com/user', {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${tokenData.access_token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!userResponse.ok) {
    return callbackPage(
      claims.origin,
      'error',
      { message: 'Could not verify the GitHub account.' },
      clearHeader,
    );
  }
  const user = await userResponse.json();
  const allowedUsers = (env.ALLOWED_GITHUB_USERS || '')
    .split(',')
    .map((username) => username.trim().toLowerCase())
    .filter(Boolean);
  if (
    typeof user.login !== 'string'
    || !allowedUsers.includes(user.login.toLowerCase())
  ) {
    return callbackPage(
      claims.origin,
      'error',
      { message: 'This GitHub account is not allowed to edit the website.' },
      clearHeader,
    );
  }

  const content = {
    token: tokenData.access_token,
    provider: 'github',
    user: {
      login: user.login,
      name: user.name || user.login,
      email: user.email || null,
    },
  };
  return callbackPage(claims.origin, 'success', content, clearHeader);
}

export default {
  async fetch(request, env) {
    const requestUrl = new URL(request.url);
    if (request.method !== 'GET') {
      return new Response('Method not allowed.', {
        status: 405,
        headers: securityHeaders({ Allow: 'GET' }),
      });
    }
    if (requestUrl.pathname === '/auth') {
      return startAuth(env, requestUrl);
    }
    if (requestUrl.pathname === '/callback') {
      return finishAuth(request, env, requestUrl);
    }
    if (requestUrl.pathname === '/') {
      return new Response('Davince Visuals CMS authentication service is running.', {
        headers: securityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
      });
    }
    return new Response('Not found.', { status: 404, headers: securityHeaders() });
  },
};
