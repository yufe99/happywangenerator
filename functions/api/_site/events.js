// POST /api/_site/events — measurement kit event intake.
// Storage is an explicit platform prerequisite (D1 bound as DB). When it is
// absent this route answers 503 and stores nothing; it never falls back to KV.
const SERVER_ONLY = new Set(['purchase', 'refund', 'checkout_started', 'checkout_completed']);
const NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function hex16() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizePath(raw, request) {
  if (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') &&
      !raw.includes('?') && !raw.includes('#') && raw.length <= 204 && !/\s/.test(raw)) {
    return raw;
  }
  try {
    return new URL(request.url).pathname;
  } catch {
    return '/';
  }
}

function sanitizeProps(raw, request) {
  const props = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return props;

  const siteHost = new URL(request.url).hostname;
  const referer = request.headers.get('referer') || request.headers.get('referrer') || '';
  let external = true;
  try {
    if (referer && new URL(referer).hostname === siteHost) external = false;
  } catch (e) {
    external = true;
  }

  const forbidden = new Set([
    'url', 'query', 'query_string', 'referrer', 'referer', 'email', 'user_id',
    'userid', 'sid', 'attempt_id', 'checkout_id', 'order_id',
  ]);

  for (const [key, value] of Object.entries(raw)) {
    if (forbidden.has(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e12) {
      props[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      props[key] = value;
      continue;
    }
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(value)) continue;
    if (/^(https?:)?\/\//i.test(value) || value.includes('?') || value.includes('@')) continue;
    props[key] = value;
  }

  for (const key of Object.keys(props)) {
    if (key.startsWith('utm_') && !['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].includes(key)) {
      delete props[key];
    } else if (key.startsWith('utm_') && !external) {
      delete props[key];
    }
  }

  return props;
}

export async function onRequestPost({ request, env }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'invalid_body' }, 400);
  }

  const { name } = body;
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return json({ error: 'invalid_name' }, 400);
  }
  if (SERVER_ONLY.has(name)) {
    return json({ error: 'server_only_event' }, 400);
  }

  const dnt = request.headers.get('dnt') === '1' ||
    request.headers.get('sec-gpc') === '1';
  if (dnt) return new Response(null, { status: 204 });

  if (!env || !env.DB) {
    return json({ error: 'storage_unavailable' }, 503);
  }

  const path = sanitizePath(body.path, request);
  const props = sanitizeProps(body.props, request);
  if (request.headers.get('x-shipsite-probe') === '1' ||
      request.headers.get('x-shipsite-qa-visit') === '1') {
    props.probe = 1;
  }
  const sid = typeof body.sid === 'string' && /^[0-9a-f]{16}$/.test(body.sid) ? body.sid : '';
  const id = 'evt_' + hex16();
  const occurredAt = new Date().toISOString();

  try {
    await env.DB.prepare(
      'INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, name, path, JSON.stringify(props), occurredAt, sid).run();
  } catch (e) {
    return json({ error: 'storage_failed' }, 503);
  }

  return json({ ok: true, id });
}
