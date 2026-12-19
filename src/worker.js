// 2027 km in 2027 — Cloudflare Worker
// Serves the dashboard (public/) and a small API that talks to Strava for you.
// Secrets: STRAVA_CLIENT_SECRET, WEBHOOK_VERIFY_TOKEN. Var: STRAVA_CLIENT_ID. KV binding: DATA.

const STRAVA = 'https://www.strava.com';
const API = STRAVA + '/api/v3';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === '/auth/login') return await login(url, env);
      if (p === '/auth/callback') return await callback(url, env);
      if (p === '/auth/logout') return await logout(req, env);
      if (p === '/webhook') return await webhook(req, url, env, ctx);
      if (p.startsWith('/api/')) {
        const athlete = await session(req, env);
        if (!athlete) return json({ error: 'signin' }, 401);
        return await apiRoute(req, url, env, athlete);
      }
      return await env.ASSETS.fetch(req);
    } catch (e) {
      console.error(p, e && e.stack || e);
      const msg = e && e.message || 'Something went wrong';
      if (p.startsWith('/auth/')) {
        const safe = msg.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
        return new Response(`<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Strava sign-in problem</title><body style="font:17px/1.5 system-ui;max-width:640px;margin:48px auto;padding:0 16px"><h1>Strava sign-in didn’t finish</h1><p>${safe}</p><p><a href="/">Back to the tracker</a></p>`, { status: e.status || 500, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return json({ error: msg }, e.status || 500);
    }
  },
};

// ---------- helpers ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const rand = () => [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
const getJSON = async (env, key, dflt) => (await env.DATA.get(key, 'json')) ?? dflt;
const putJSON = (env, key, val, opts) => env.DATA.put(key, JSON.stringify(val), opts);
const cookie = (req, name) => (req.headers.get('cookie') || '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === name)?.[1];

async function session(req, env) {
  const sid = cookie(req, 'sid');
  if (!sid || !/^[a-f0-9]{48}$/.test(sid)) return null;
  return env.DATA.get('session:' + sid);
}

// ---------- Strava sign-in ----------
async function login(url, env) {
  if (!env.DATA) throw fail('The DATA storage isn’t connected to this Worker. Check the KV namespace id in wrangler.toml.', 500);
  if (!env.STRAVA_CLIENT_ID || /REPLACE/.test(env.STRAVA_CLIENT_ID)) throw fail('STRAVA_CLIENT_ID isn’t set.', 500);
  if (!env.STRAVA_CLIENT_SECRET) throw fail('The STRAVA_CLIENT_SECRET secret is missing in Cloudflare (Settings → Variables and Secrets).', 500);
  const state = rand();
  await env.DATA.put('state:' + state, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({
    client_id: env.STRAVA_CLIENT_ID,
    redirect_uri: url.origin + '/auth/callback',
    response_type: 'code',
    approval_prompt: 'auto',
    scope: 'read,activity:read_all',
    state,
  });
  return Response.redirect(STRAVA + '/oauth/authorize?' + q, 302);
}

async function callback(url, env) {
  const state = url.searchParams.get('state') || '';
  if (url.searchParams.get('error')) return Response.redirect(url.origin + '/?strava=denied', 302);
  if (!(await env.DATA.get('state:' + state))) return new Response('Sign-in expired. Go back and try again.', { status: 400 });
  await env.DATA.delete('state:' + state);
  const scope = url.searchParams.get('scope') || '';
  const t = await tokenRequest(env, { code: url.searchParams.get('code'), grant_type: 'authorization_code' });
  const athleteId = String(t.athlete?.id || '');
  if (!athleteId) return new Response('Strava did not return an athlete.', { status: 400 });

  // The first athlete to connect owns this site; nobody else can sign in.
  const owner = await env.DATA.get('owner');
  if (owner && owner !== athleteId) return new Response('This tracker belongs to another Strava account.', { status: 403 });
  if (!owner) await env.DATA.put('owner', athleteId);

  await putJSON(env, 'tokens', { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at, scope });
  await putJSON(env, 'athlete', { id: athleteId, name: [t.athlete.firstname, t.athlete.lastname].filter(Boolean).join(' ') });
  const sid = rand();
  await env.DATA.put('session:' + sid, athleteId, { expirationTtl: 60 * 60 * 24 * 365 });
  return new Response(null, {
    status: 302,
    headers: {
      location: url.origin + '/?strava=connected',
      'set-cookie': `sid=${sid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`,
    },
  });
}

async function logout(req, env) {
  const sid = cookie(req, 'sid');
  if (sid) await env.DATA.delete('session:' + sid);
  return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': 'sid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' } });
}

async function tokenRequest(env, params) {
  const r = await fetch(STRAVA + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.STRAVA_CLIENT_ID, client_secret: env.STRAVA_CLIENT_SECRET, ...params }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    throw fail('Strava refused the sign-in (' + r.status + '). Check that STRAVA_CLIENT_SECRET in Cloudflare matches the Client Secret on strava.com/settings/api. Strava said: ' + detail.slice(0, 300), 502);
  }
  return r.json();
}

async function accessToken(env) {
  const t = await getJSON(env, 'tokens', null);
  if (!t) throw fail('Connect Strava first', 409);
  if (t.expires_at - 120 > Date.now() / 1000) return t.access_token;
  const n = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
  await putJSON(env, 'tokens', { ...t, access_token: n.access_token, refresh_token: n.refresh_token, expires_at: n.expires_at });
  return n.access_token;
}

async function strava(env, path) {
  const r = await fetch(API + path, { headers: { authorization: 'Bearer ' + (await accessToken(env)) } });
  if (r.status === 429) throw fail('Strava’s rate limit was hit. Try again in 15 minutes.', 429);
  if (r.status === 404) throw fail('Strava couldn’t find that activity, or it isn’t yours.', 404);
  if (r.status === 401 || r.status === 403) throw fail('Strava refused access. Reconnect Strava and allow “View data about your activities”.', 403);
  if (!r.ok) throw fail('Strava error ' + r.status, 502);
  return r.json();
}

// ---------- activities ----------
function sportOf(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('swim')) return 'swim';
  if (/ride|bike|cycl|velomobile|handcycle/.test(t)) return 'ride';
  if (t.includes('run')) return 'run';
  return null;
}

function fromStrava(s) {
  const type = sportOf(s.sport_type || s.type);
  if (!type || !(s.distance > 0) || !(s.moving_time > 0)) return null;
  const local = s.start_date_local || s.start_date || '';
  return {
    id: 's' + s.id, sid: String(s.id), type,
    date: local.slice(0, 10), time: local.slice(11, 16),
    km: Math.round(s.distance) / 1000, sec: s.moving_time,
    hr: s.average_heartrate ? Math.round(s.average_heartrate) : null,
    mhr: s.max_heartrate ? Math.round(s.max_heartrate) : null,
    elev: s.total_elevation_gain != null ? Math.round(s.total_elevation_gain) : null,
    name: String(s.name || '').slice(0, 120),
    link: 'https://www.strava.com/activities/' + s.id,
    src: 'strava', start: Math.floor(Date.parse(s.start_date) / 1000) || 0,
  };
}

// Accepts only well-formed activities from the browser.
function clean(a) {
  if (!a || !['run', 'ride', 'swim'].includes(a.type) || !/^\d{4}-\d{2}-\d{2}$/.test(a.date)) return null;
  const km = Number(a.km), sec = Number(a.sec);
  if (!(km > 0 && km < 2000) || !(sec > 0 && sec < 864000)) return null;
  const n = v => (Number(v) > 0 && Number(v) < 300 ? Math.round(Number(v)) : null);
  const sid = /^\d{1,20}$/.test(String(a.sid || '')) ? String(a.sid) : '';
  const link = /^https:\/\//.test(a.link || '') ? String(a.link).slice(0, 300) : '';
  return {
    id: sid ? 's' + sid : String(a.id || rand()).slice(0, 40), sid, type: a.type, date: a.date,
    time: /^\d{2}:\d{2}$/.test(a.time || '') ? a.time : '',
    km: Math.round(km * 1000) / 1000, sec: Math.round(sec), hr: n(a.hr), mhr: n(a.mhr),
    elev: Number.isFinite(Number(a.elev)) && a.elev !== null && a.elev !== '' ? Math.round(Number(a.elev)) : null,
    name: String(a.name || '').slice(0, 120), link, src: a.src === 'strava' ? 'strava' : 'manual',
    created: Number(a.created) || Date.now(),
  };
}

function merge(list, incoming) {
  const out = list.slice();
  let added = 0;
  for (const a of incoming) {
    if (!a) continue;
    const i = out.findIndex(x => x.id === a.id || (a.sid && x.sid === a.sid));
    if (i >= 0) out[i] = { ...out[i], ...a, created: out[i].created || a.created };
    else { out.push(a); added++; }
  }
  return { list: out, added };
}

async function syncFromStrava(env, full) {
  const settings = await getJSON(env, 'settings', { goal: 2027, year: 2027 });
  const yearStart = Math.floor(Date.UTC(Number(settings.year) || 2027, 0, 1) / 1000) - 86400;
  const last = Number(await env.DATA.get('lastStart')) || 0;
  const after = full || !last ? yearStart : last;
  const found = [];
  for (let page = 1; page <= 15; page++) {
    const batch = await strava(env, `/athlete/activities?after=${after}&per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    batch.forEach(s => { const a = fromStrava(s); if (a) found.push(a); });
    if (batch.length < 100) break;
  }
  const acts = await getJSON(env, 'acts', []);
  const { list, added } = merge(acts, found);
  await putJSON(env, 'acts', list);
  const newest = found.reduce((m, a) => Math.max(m, a.start || 0), last);
  if (newest) await env.DATA.put('lastStart', String(newest));
  await env.DATA.put('lastSync', String(Date.now()));
  return { added, found: found.length, acts: list };
}

// strava.app.link/… → strava.com/activities/<id>
async function resolveActivityId(input) {
  const raw = String(input || '').match(/https?:\/\/\S+/i)?.[0] || '';
  let url;
  try { url = new URL(raw); } catch { throw fail('Paste a Strava activity link'); }
  const direct = url.href.match(/strava\.com\/activities\/(\d+)/i);
  if (direct) return direct[1];
  const allowed = h => h === 'strava.app.link' || h.endsWith('.strava.com') || h === 'strava.com' || h.endsWith('.app.link');
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'https:' || !allowed(url.hostname)) break;
    const r = await fetch(url.href, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (compatible; challenge-tracker)', accept: 'text/html' } });
    const loc = r.headers.get('location');
    const hit = (loc || '').match(/strava\.com\/activities\/(\d+)/i);
    if (hit) return hit[1];
    if (loc) { url = new URL(loc, url); continue; }
    const body = (await r.text()).slice(0, 200000);
    const inBody = body.match(/strava\.com\/activities\/(\d+)/i) || body.match(/activities%2F(\d+)/i) || body.match(/"activity_id"\s*:\s*"?(\d+)/i);
    if (inBody) return inBody[1];
    break;
  }
  throw fail('Couldn’t find an activity in that link. In Strava, use Share → Copy link on the activity itself.', 422);
}

// ---------- API ----------
async function apiRoute(req, url, env, athleteId) {
  const p = url.pathname, m = req.method;
  const body = m === 'POST' || m === 'PUT' ? await req.json().catch(() => ({})) : {};

  if (p === '/api/state' && m === 'GET') {
    const [acts, settings, athlete, lastSync, hook] = await Promise.all([
      getJSON(env, 'acts', []), getJSON(env, 'settings', { goal: 2027, year: 2027 }),
      getJSON(env, 'athlete', {}), env.DATA.get('lastSync'), env.DATA.get('webhook'),
    ]);
    return json({ acts, settings, athlete: { name: athlete.name || '' }, lastSync: Number(lastSync) || 0, autoSync: !!hook });
  }
  if (p === '/api/sync' && m === 'POST') return json(await syncFromStrava(env, !!body.full));

  if (p === '/api/lookup' && m === 'POST') {
    const id = await resolveActivityId(body.url);
    const a = fromStrava(await strava(env, '/activities/' + id));
    if (!a) throw fail('That activity isn’t a run, ride or swim with a distance.', 422);
    return json({ act: a });
  }
  if (p === '/api/acts' && m === 'POST') {
    const a = clean(body.act);
    if (!a) throw fail('Activity is missing a sport, date, distance or time');
    let current = await getJSON(env, 'acts', []);
    if (body.replaces) current = current.filter(x => x.id !== String(body.replaces));
    const { list } = merge(current, [a]);
    await putJSON(env, 'acts', list);
    return json({ act: a, acts: list });
  }
  if (p.startsWith('/api/acts/') && m === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/acts/'.length));
    const list = (await getJSON(env, 'acts', [])).filter(x => x.id !== id);
    await putJSON(env, 'acts', list);
    return json({ acts: list });
  }
  if (p === '/api/import' && m === 'POST') {
    const incoming = (Array.isArray(body.acts) ? body.acts : []).slice(0, 5000).map(clean);
    const { list, added } = merge(await getJSON(env, 'acts', []), incoming);
    await putJSON(env, 'acts', list);
    return json({ added, acts: list });
  }
  if (p === '/api/settings' && m === 'PUT') {
    const goal = Number(body.goal), year = Number(body.year);
    if (!(goal > 0 && goal < 100000) || !(year >= 2000 && year <= 2100)) throw fail('Goal or year out of range');
    await putJSON(env, 'settings', { goal, year });
    return json({ settings: { goal, year } });
  }
  if (p === '/api/autosync' && m === 'POST') {
    // Ask Strava to notify /webhook whenever a new activity is uploaded.
    if (!env.WEBHOOK_VERIFY_TOKEN) throw fail('Set the WEBHOOK_VERIFY_TOKEN secret first', 409);
    const form = new URLSearchParams({
      client_id: env.STRAVA_CLIENT_ID, client_secret: env.STRAVA_CLIENT_SECRET,
      callback_url: url.origin + '/webhook', verify_token: env.WEBHOOK_VERIFY_TOKEN,
    });
    const r = await fetch(API + '/push_subscriptions', { method: 'POST', body: form });
    const out = await r.json().catch(() => ({}));
    if (!r.ok && !JSON.stringify(out).includes('already exists')) throw fail('Strava wouldn’t turn on auto-sync: ' + (out.message || r.status), 502);
    await env.DATA.put('webhook', String(out.id || 'on'));
    return json({ autoSync: true });
  }
  return json({ error: 'Not found' }, 404);
}

// ---------- Strava webhook ----------
async function webhook(req, url, env, ctx) {
  if (req.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && env.WEBHOOK_VERIFY_TOKEN && url.searchParams.get('hub.verify_token') === env.WEBHOOK_VERIFY_TOKEN;
    return ok ? json({ 'hub.challenge': url.searchParams.get('hub.challenge') }) : new Response('Forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const ev = await req.json().catch(() => null);
  const owner = await env.DATA.get('owner');
  if (!ev || ev.object_type !== 'activity' || String(ev.owner_id) !== owner) return new Response('ok');
  ctx.waitUntil((async () => {
    const acts = await getJSON(env, 'acts', []);
    if (ev.aspect_type === 'delete') {
      await putJSON(env, 'acts', acts.filter(a => a.sid !== String(ev.object_id)));
      return;
    }
    try {
      const a = fromStrava(await strava(env, '/activities/' + ev.object_id));
      const rest = acts.filter(x => x.sid !== String(ev.object_id));
      await putJSON(env, 'acts', a ? merge(rest, [a]).list : rest);
      if (a?.start) {
        const last = Number(await env.DATA.get('lastStart')) || 0;
        if (a.start > last) await env.DATA.put('lastStart', String(a.start));
      }
    } catch (e) { /* Strava retries; the next manual sync also catches up */ }
  })());
  return new Response('ok');
}

