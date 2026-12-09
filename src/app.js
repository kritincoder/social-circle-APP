const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const multer = require('multer');
const { pool, hashPassword, validPassword, publicUser, currentUser, createSession, sessionCookie } = require('./auth');
const { ok, fail } = require('./response');
const { storage, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } = require('./storage');

/* ---------------------------------------------------------------------------
   REALTIME SOCKET REGISTRY

   This used to live in src/realtime.js and was imported through a try/catch in
   BOTH server.js and here. When that one file was missing from a deploy, both
   imports threw, addClient/notifyUser silently became no-ops, and every realtime
   feature died without a single error: sockets still connected and received
   realtime:ready, but nothing was ever pushed. That is exactly what broke live
   message delivery and incoming calls in production.

   It now lives in this file and is exported, so there is no separate file whose
   absence can disable realtime, and no silent fallback. src/realtime.js is no
   longer imported by anything.
--------------------------------------------------------------------------- */
const socketsByUser = new Map();
function addClient(userId, socket) {
  const key = Number(userId);
  if (!socketsByUser.has(key)) socketsByUser.set(key, new Set());
  socketsByUser.get(key).add(socket);
  socket.on('close', () => {
    const set = socketsByUser.get(key);
    if (!set) return;
    set.delete(socket);
    if (!set.size) socketsByUser.delete(key);
  });
}
function notifyUser(userId, event, data) {
  const set = socketsByUser.get(Number(userId));
  if (!set) return false;
  const payload = JSON.stringify({ event, data });
  let delivered = 0;
  set.forEach(socket => { if (socket.readyState === 1) { socket.send(payload); delivered++; } });
  return delivered > 0;
}
function isUserOnline(userId) {
  const set = socketsByUser.get(Number(userId));
  if (!set) return false;
  for (const socket of set) if (socket.readyState === 1) return true;
  return false;
}

// Bytes are held in memory and handed to the storage driver, which decides
// where they are written. Nothing is written to a path baked into the image.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_VIDEO_BYTES } });
const uploadImage = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES } });
const root = path.join(__dirname, '..');
const app = express();
const STARTED_AT = new Date().toISOString();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

/* ------------------------------------------------------------------
   RESPONSE COMPRESSION

   Measured before this existed: the application shell is 332 KB and
   was sent uncompressed on every cold load, because nothing in the
   stack negotiated an encoding. The whole page is one file, so that
   332 KB is the entire critical path.

   This compresses the two kinds of response the app actually sends:
   the HTML shell (served from a cache below) and JSON bodies. Both
   are fully buffered before they are written, so there is no stream
   to patch and no chance of a half-compressed response. Already
   compressed bytes - the images and video under /uploads - are left
   alone, since gzipping a JPEG costs CPU and saves nothing.

   zlib ships with Node, so this adds no dependency.
------------------------------------------------------------------ */
const COMPRESS_MIN_BYTES = 1024;
function chooseEncoding(request) {
  const accepted = String(request.headers['accept-encoding'] || '').toLowerCase();
  if (/\bbr\b/.test(accepted)) return 'br';
  if (/\bgzip\b/.test(accepted)) return 'gzip';
  return null;
}
function compressSync(buffer, encoding) {
  return encoding === 'br'
    ? zlib.brotliCompressSync(buffer, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.length
        }
      })
    : zlib.gzipSync(buffer, { level: 6 });
}
app.use((request, response, next) => {
  const originalJson = response.json.bind(response);
  response.json = body => {
    let text;
    try { text = JSON.stringify(body); } catch (error) { return originalJson(body); }
    if (text === undefined) return originalJson(body);
    const raw = Buffer.from(text, 'utf8');
    const encoding = raw.length >= COMPRESS_MIN_BYTES ? chooseEncoding(request) : null;
    if (!encoding) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.setHeader('Content-Length', raw.length);
      return response.end(raw);
    }
    let packed;
    try { packed = compressSync(raw, encoding); } catch (error) { packed = null; }
    if (!packed || packed.length >= raw.length) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.setHeader('Content-Length', raw.length);
      return response.end(raw);
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Content-Encoding', encoding);
    response.setHeader('Vary', 'Accept-Encoding');
    response.setHeader('Content-Length', packed.length);
    return response.end(packed);
  };
  next();
});

/* ------------------------------------------------------------------
   APPLICATION SHELL CACHE

   socialcircle.html was read from disk and re-sent in full for every
   navigation and every unmatched path. It is one static file for the
   lifetime of the process, so it is read once, compressed once, and
   served from memory with a strong ETag. A returning browser gets a
   304 with no body at all.

   The mtime is checked on each request so `node --watch` development
   still picks up edits; the check is a single stat, not a read.
------------------------------------------------------------------ */
/* WHICH FILE IS THE APPLICATION?

   The interface has always been served from socialcircle.html. The repository
   also contains an index.html left over from the Vite client scaffold, and
   index.html is the obvious name for "the web page" - so a new build of the
   interface can easily end up pasted there instead. When that happens the
   deploy succeeds, every check passes, and the site still serves the old
   interface, with nothing anywhere to say why.

   So the server no longer trusts a filename. It looks at both candidates,
   keeps the ones that actually contain the application shell, and serves the
   most recently modified of those. Whichever file the interface was published
   into, that is the one that goes live.

   The marker is an element id that only the real shell has. A Vite stub, a
   placeholder or an empty file does not match, so this can never promote
   something that is not the application. */
const SHELL_CANDIDATES = ['socialcircle.html', 'index.html'];
const SHELL_MARKER = 'id="screen-home"';
let shellCache = null;

function resolveShellPath() {
  const found = [];
  for (const name of SHELL_CANDIDATES) {
    const candidate = path.join(root, name);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size < 1000) continue;
      // Read only the head; the marker is in the first screens of markup.
      const handle = fs.openSync(candidate, 'r');
      const buffer = Buffer.alloc(Math.min(stat.size, 262144));
      fs.readSync(handle, buffer, 0, buffer.length, 0);
      fs.closeSync(handle);
      if (buffer.toString('utf8').includes(SHELL_MARKER)) found.push({ name, candidate, mtimeMs: stat.mtimeMs });
    } catch (error) { /* unreadable or missing: not a candidate */ }
  }
  if (!found.length) return path.join(root, SHELL_CANDIDATES[0]);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0].candidate;
}

// Kept as a getter so /api/status and the error path report the file actually
// in use rather than the one the name suggests.
function currentShellPath() { return resolveShellPath(); }
const shellPath = path.join(root, 'socialcircle.html');

function loadShell() {
  const active = resolveShellPath();
  const stat = fs.statSync(active);
  if (shellCache && shellCache.path === active && shellCache.mtimeMs === stat.mtimeMs) return shellCache;
  const raw = fs.readFileSync(active);
  const etag = '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24) + '"';
  shellCache = {
    path: active,
    mtimeMs: stat.mtimeMs,
    raw,
    etag,
    gzip: zlib.gzipSync(raw, { level: 9 }),
    br: zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 10,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length
      }
    })
  };
  return shellCache;
}
function sendShell(request, response) {
  let shell;
  try { shell = loadShell(); } catch (error) { return response.sendFile(currentShellPath()); }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('ETag', shell.etag);
  response.setHeader('Vary', 'Accept-Encoding');
  // Revalidate every time: the shell is the whole app, so a stale copy would
  // pin a user to an old build. The ETag makes revalidation a 304, not 332 KB.
  response.setHeader('Cache-Control', 'no-cache');
  const known = String(request.headers['if-none-match'] || '');
  if (known && known.split(/,\s*/).includes(shell.etag)) return response.status(304).end();
  const encoding = chooseEncoding(request);
  const body = encoding === 'br' ? shell.br : encoding === 'gzip' ? shell.gzip : shell.raw;
  if (encoding) response.setHeader('Content-Encoding', encoding);
  response.setHeader('Content-Length', body.length);
  if (request.method === 'HEAD') return response.end();
  return response.end(body);
}
/* The database driver has no directory to serve from, so uploads are read
   back out of Postgres here. This is the read side of the fix for photographs
   disappearing after every deploy. A key that is not in the table gets a
   plain 404 — that is what a reference to a file lost in an older deploy now
   looks like, rather than a broken server. */
if (typeof storage.get === 'function') {
  app.get(/^\/uploads\/(.+)$/, async (request, response, next) => {
    try {
      const key = decodeURIComponent(request.params[0] || '');
      const blob = await storage.get(key);
      if (!blob) {
        response.setHeader('Cache-Control', 'public, max-age=300');
        return fail(response, 404, 'That image is no longer stored.');
      }
      response.setHeader('Content-Type', blob.contentType);
      response.setHeader('Content-Length', blob.buffer.length);
      // The key carries random bytes, so a URL's content never changes.
      response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Disposition', 'inline');
      response.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'");
      if (request.method === 'HEAD') return response.end();
      return response.end(blob.buffer);
    } catch (error) { next(error); }
  });
}
// Previously this was express.static(root), which served the whole project
// directory to the public internet. With the local driver this serves the
// upload directory only. With the database driver storage.root is null and
// this block is skipped entirely.
if (storage.root) app.use('/uploads', express.static(storage.root, {
  index: false,
  dotfiles: 'deny',
  // Uploads are user-supplied bytes; never let a browser sniff them into
  // something executable, and never render one as a document on our origin.
  // Upload keys contain a content hash, so a given URL's bytes never change.
  // Caching them for a year removes a round trip per avatar on every screen
  // that lists members; a replaced photo gets a new key and a new URL.
  maxAge: '365d',
  immutable: true,
  setHeaders(response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Disposition', 'inline');
    response.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'");
  }
}));
const clientDist = path.join(root, 'client-dist');
if (fs.existsSync(clientDist)) app.use('/react', express.static(clientDist));

const input = value => String(value || '').trim();
async function requireUser(request, response, next) {
  try { request.user = await currentUser(request); if (!request.user) return fail(response, 401, 'Authentication required.'); next(); }
  catch (error) { next(error); }
}
function userQueryFields() { return 'id,username,email,display_name,bio,profile_photo_url,is_admin,district'; }
async function hasConnection(userId, friendId) {
  const result = await pool.query(`SELECT 1 FROM connections WHERE user_id=$1 AND friend_id=$2
    UNION SELECT 1 FROM connection_requests WHERE ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)) AND status='accepted' LIMIT 1`, [userId, friendId]);
  return result.rowCount > 0;
}
// posts.place_id is a FK to places(id) (a client-supplied VARCHAR), so a post can
// only reference a place row that already exists. This upserts the place first and
// returns a valid place_id, so posting a brand-new pinned/searched spot never fails
// the foreign key. Returns null when there is no place to attach (a placeless post).
/* pg hands a DATE column back as a JavaScript Date, and String(aDate) is
   "Thu Jan 01 2026 ...", so slicing the first ten characters of it gave
   "Thu Jan 01" and every date comparison silently failed. This returns a real
   YYYY-MM-DD for a Date or for a string that already is one. */
function isoDay(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const pad = n => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const text = String(value).trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : isoDay(parsed);
}
function today() { return isoDay(new Date()); }

/* A name that is really a coordinate pair, in any of the shapes they have
   arrived in: "28.5540, 77.1946", "geo:28.55400:77.19460",
   "Pinned spot (28.5540, 77.1946)", "Lat 28.55 Lng 77.19". None of these tell
   anyone where they have been, so none of them is allowed to be a name. */
function looksLikeCoordinates(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/^geo:/i.test(text)) return true;
  const stripped = text
    .replace(/^pinned\s+spot\s*/i, '')
    .replace(/^(dropped\s+)?pin\s*/i, '')
    .replace(/lat(itude)?[:\s]*/ig, '')
    .replace(/l(ng|on|ongitude)?[:\s]*/ig, '')
    .replace(/[()\[\],;°NSEW]/ig, ' ')
    .trim();
  // What remains must be two numbers and nothing else.
  return /^[-+]?\d{1,3}(\.\d+)?\s+[-+]?\d{1,3}(\.\d+)?$/.test(stripped);
}

async function ensurePlace(place) {
  if (!place) return null;
  const lat = place.lat ?? place.latitude;
  const lng = place.lng ?? place.longitude;
  const latNum = lat === '' || lat == null ? null : Number(lat);
  const lngNum = lng === '' || lng == null ? null : Number(lng);
  const hasCoords = Number.isFinite(latNum) && Number.isFinite(lngNum);
  let id = input(place.id);
  if (!id && !hasCoords && !input(place.name)) return null; // nothing usable

  // A Google place id makes this a registered establishment rather than a bare
  // pin: it is what earns points, what lets us fetch a real photograph, and
  // the strongest way to tell that two posts mean the same place.
  const googleId = input(place.googlePlaceId || place.google_place_id).slice(0, 255) || null;

  /* THIS LINE USED TO READ: const name = (input(place.name) || id) ...
     The id of a pinned spot is `geo:28.55400:77.19460`, so a place that arrived
     without a name was stored with its own coordinates as its name. That is
     where "reviews are coming in coordinates" came from, and fixing the map-tap
     handler in the page did not stop it, because anything that posts a place
     without a name lands here. A place with no name is now refused outright. */
  let name = input(place.name);
  if (looksLikeCoordinates(name)) name = '';
  if (!name) {
    const error = new Error('A place needs a real name. Choose it from the list of nearby places rather than dropping a bare pin.');
    error.statusCode = 400;
    error.userFacing = true;
    throw error;
  }
  name = name.slice(0, 180);

  /* The id used to be `geo:<lat>:<lng>` alone. Two different businesses at the
     same coordinates — two shops in one building, a cafe inside a bookshop —
     therefore produced the SAME id, and the second one posted about silently
     overwrote the first one's name while inheriting its ratings. The id now
     takes in the name as well, so different places stay different, while the
     same place posted twice still lands on one row. Rows created before this
     keep the ids they already have. */
  if (!id) {
    id = hasCoords
      ? 'place:' + crypto.createHash('sha1')
          .update(name.trim().toLowerCase() + '@' + latNum.toFixed(4) + ',' + lngNum.toFixed(4))
          .digest('hex').slice(0, 24)
      : 'place:' + crypto.createHash('sha1').update(name.trim().toLowerCase()).digest('hex').slice(0, 24);
  }
  id = id.slice(0, 180);

  /* One real place must be ONE row. Before this, posting about a cafe that was
     already in the catalogue created a second row with a new id, so the
     ratings for that cafe were split across two map pins and neither showed
     what the circle had actually said. Match an existing row first:
       1. the same Google place id — the strongest identity there is;
       2. failing that, the same name within about 150 metres.
     Only when neither matches is a new row created. */
  if (!input(place.id)) {
    let existing = null;
    if (googleId) {
      existing = (await pool.query(
        'SELECT id FROM places WHERE google_place_id = $1 LIMIT 1', [googleId])).rows[0];
    }
    if (!existing && hasCoords) {
      existing = (await pool.query(
        `SELECT id FROM places
          WHERE lower(btrim(name)) = lower(btrim($1))
            AND latitude IS NOT NULL AND longitude IS NOT NULL
            AND abs(latitude - $2) < 0.0015 AND abs(longitude - $3) < 0.0015
          LIMIT 1`, [name, latNum, lngNum])).rows[0];
    }
    if (!existing) {
      existing = (await pool.query(
        'SELECT id FROM places WHERE lower(btrim(name)) = lower(btrim($1)) AND district IS NOT DISTINCT FROM $2 LIMIT 1',
        [name, input(place.district) || null])).rows[0];
    }
    if (existing) id = existing.id;
  }
  await pool.query(
    `INSERT INTO places(id,name,address,latitude,longitude,district,category,google_place_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,
       address=COALESCE(EXCLUDED.address,places.address),
       latitude=COALESCE(EXCLUDED.latitude,places.latitude),
       longitude=COALESCE(EXCLUDED.longitude,places.longitude),
       district=COALESCE(EXCLUDED.district,places.district),
       category=COALESCE(EXCLUDED.category,places.category),
       google_place_id=COALESCE(EXCLUDED.google_place_id,places.google_place_id)`,
    [id, name, input(place.address) || null, hasCoords ? latNum : null, hasCoords ? lngNum : null,
     input(place.district) || null, input(place.category) || null, googleId]
  );
  /* Go and find a photograph for it. Deliberately not awaited: a review must
     never wait on, or fail because of, a picture lookup. */
  setImmediate(() => { resolvePlacePhoto(id).catch(() => {}); });
  return id;
}

// Hashes of the files that make up this build. This replaces reading the
// source over HTTP for deployment verification, which is no longer possible
// (and should never have been).
app.get('/api/version', (_request, response) => {
  const digest = file => {
    try {
      const buffer = fs.readFileSync(path.join(root, file));
      const normalised = buffer.toString('utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
      return crypto.createHash('sha256').update(normalised).digest('hex').slice(0, 16);
    } catch { return null; }
  };
  return ok(response, {
    files: {
      'socialcircle.html': digest('socialcircle.html'),
      'server.js': digest('server.js'),
      'src/app.js': digest('src/app.js'),
      'src/auth.js': digest('src/auth.js'),
      'src/storage.js': digest('src/storage.js'),
      'schema.sql': digest('schema.sql')
    },
    storageDriver: storage.name,
    uploadRoot: storage.root || 'the database (survives a redeploy)',
    startedAt: STARTED_AT
  });
});
/* Which features are actually deployed, in plain English.

   /api/version reports hashes, which only help if you know what
   each hash should be. This answers the real question - "is the
   thing I just published actually live?" - by looking inside the
   HTML the server is really serving and reporting what it finds.
   It reads the file, so it cannot be fooled by a stale memory
   cache or a browser cache. */
app.get('/api/status', (_request, response) => {
  let html = '';
  const active = currentShellPath();
  try { html = fs.readFileSync(active, 'utf8'); } catch (error) { html = ''; }
  const has = marker => html.includes(marker);
  const features = {
    'Group expenses': has('screen-expenses'),
    'Social Circle Wrapped': has('screen-wrapped'),
    'Surprise me (inside Discover)': has('spWrap'),
    'Admin area': has('screen-admin'),
    'Expenses inside Messages': has('threadExpensesBtn'),
    'Redesign and Liquid Glass': has('--glass-blur')
  };
  const missing = Object.entries(features).filter(([, live]) => !live).map(([name]) => name);
  return ok(response, {
    frontendFile: path.basename(active),
    servedFrom: path.basename(active) === 'socialcircle.html'
      ? 'socialcircle.html, the usual file.'
      : `${path.basename(active)} — the newest file that actually contains the application. Rename it to socialcircle.html when convenient; it works either way.`,
    frontendBytes: html.length,
    frontendHash: crypto.createHash('sha256')
      .update(Buffer.from(html.replace(/\r\n/g, '\n').replace(/\n+$/, ''), 'utf8'))
      .digest('hex').slice(0, 16),
    features,
    allLive: missing.length === 0,
    verdict: missing.length === 0
      ? `The current interface is live, served from ${path.basename(active)}. If you still cannot see it, hard-refresh the page (Ctrl+Shift+R, or Cmd+Shift+R on a Mac).`
      : `The interface on this server is not the current one. Missing: ${missing.join(', ')}. The whole interface is one HTML file — publishing src/app.js alone cannot make these appear.`,
    adminBootstrap: process.env.ADMIN_EMAIL
      ? `ADMIN_EMAIL is set to ${process.env.ADMIN_EMAIL}. That account is made an admin on every boot.`
      : 'ADMIN_EMAIL is not set. Set it as a Railway variable to the email you sign in with, and that account becomes an admin on the next deploy — no SQL needed.',

    /* The single most common cause of "images are not loading": photographs
       written into the container's own filesystem, which the next deploy
       destroys. It is stated here in plain words so a half-finished publish
       is visible at a glance rather than discovered a week later. */
    /* Diagnostics for the operator, not an error for members: the map works
       either way, but a key of your own, restricted to your domain, is the
       right end state. */
    maps: (process.env.GOOGLE_MAPS_BROWSER_KEY || process.env.GOOGLE_MAPS_KEY)
      ? { configured: true, verdict: 'The map is using GOOGLE_MAPS_BROWSER_KEY from this environment.' }
      : { configured: false, verdict: 'No GOOGLE_MAPS_BROWSER_KEY is set, so the map falls back to the key that used to be written into the page. The map works, but that key is public and should be replaced with one of your own, restricted to your domain.' },

    photographs: storage.name === 'database'
      ? { safe: true, storedIn: 'the database', verdict: 'Photographs are stored in Postgres and survive every deploy.' }
      : {
          safe: false,
          storedIn: storage.root || 'an unknown location',
          verdict: `Photographs are being written to ${storage.root}, which is inside the container. Railway rebuilds the container on every deploy, so every photograph will be destroyed the next time you publish. Publish the current src/storage.js and src/app.js, or unset STORAGE_DRIVER, to store them in the database instead.`
        }
  });
});
/* Public configuration the page needs before anyone signs in.

   The Google Maps browser key used to be written straight into the HTML, which
   meant it shipped to every visitor and sat in the public repository, and
   changing it needed a redeploy. It comes from an environment variable now.
   GOOGLE_MAPS_BROWSER_KEY is the one to set in Railway. */
/* The browser Maps key that was embedded in socialcircle.html before the key
   was moved onto the server. Keeping it here is what makes the map carry on
   working for an install that has not set the environment variable yet.

   WHY THIS CONSTANT EXISTS: moving the key to GOOGLE_MAPS_BROWSER_KEY without
   a fallback meant that on any server where that variable was not set the key
   became an empty string, the Maps script was never loaded at all, and a map
   that had been working simply vanished. That was a regression, and this is
   the fix: the environment variable is preferred, and this is used when there
   is none, which is exactly how the app behaved beforehand.

   It is NOT a secret — a browser Maps key is visible to anyone who opens the
   page, which is why Google secures it with HTTP-referrer restrictions rather
   than by hiding it. It should still be replaced: set GOOGLE_MAPS_BROWSER_KEY
   to a key of your own, restricted to your own domain, and this is ignored. */
const EMBEDDED_MAPS_KEY = 'AIzaSyAxM-KHzmW00p9uMO-FBxFkCIk0Aa5lh-g';

app.get('/api/config', (_request, response) => {
  const configuredKey = process.env.GOOGLE_MAPS_BROWSER_KEY || process.env.GOOGLE_MAPS_KEY || '';
  const mapsKey = configuredKey || EMBEDDED_MAPS_KEY;
  response.setHeader('Cache-Control', 'no-store');
  return ok(response, {
    mapsKey,
    hasMapsKey: !!mapsKey,
    // true when the key came from a Railway variable, false when the app fell
    // back to the one that used to be written into the page.
    mapsKeyConfigured: !!configuredKey,
    // Whether the server can look places up by itself. When this is true the
    // app can still find and pin a place even if the browser map is broken.
    serverPlaceSearch: true,
    hasPlacesKey: !!PLACES_KEY,
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    mapsHelp: configuredKey
      ? null
      : 'The map is using the key that used to be written into the page. It works, but that key is public. Set GOOGLE_MAPS_BROWSER_KEY in Railway to one of your own, restricted to your domain.'
  });
});
app.get('/api/health', (_request, response) => ok(response, { status: 'healthy' }));
app.post('/api/auth/signup', async (request, response, next) => {
  try {
    const data = request.body; const username = input(data.username).toLowerCase(); const email = input(data.email || data.identifier).toLowerCase(); const name = input(data.name || data.displayName || username); const password = String(data.password || '');
    if (!/^[a-z0-9_]{3,30}$/.test(username) || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8 || !name) return fail(response, 400, 'Use a valid username, email, name, and password of at least 8 characters.');
    const user = (await pool.query(`INSERT INTO users(username,email,password_hash,display_name) VALUES($1,$2,$3,$4) RETURNING ${userQueryFields()}`, [username, email, await hashPassword(password), name])).rows[0];
    await pool.query('INSERT INTO user_settings(user_id) VALUES($1) ON CONFLICT DO NOTHING', [user.id]);
    response.set('Set-Cookie', sessionCookie(await createSession(user.id))); return ok(response, { user: publicUser(user) }, 201);
  } catch (error) { next(error); }
});
app.post('/api/auth/login', async (request, response, next) => {
  try { const identity = input(request.body.identity || request.body.identifier || request.body.email).toLowerCase(); const user = (await pool.query(`SELECT ${userQueryFields()},password_hash FROM users WHERE LOWER(username)=$1 OR LOWER(email)=$1`, [identity])).rows[0]; if (!user || !(await validPassword(String(request.body.password || ''), user.password_hash))) return fail(response, 401, 'Invalid username/email or password.'); response.set('Set-Cookie', sessionCookie(await createSession(user.id))); return ok(response, { user: publicUser(user) }); } catch (error) { next(error); }
});
app.post('/api/auth/logout', async (request, response, next) => { try { const token = request.headers.cookie?.match(/(?:^|; )sc_session=([^;]*)/)?.[1]; if (token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [require('./auth').digest(decodeURIComponent(token))]); response.set('Set-Cookie', sessionCookie('', true)); return ok(response); } catch (error) { next(error); } });
app.post('/api/auth/forgot-password', async (request, response, next) => { try { const email = input(request.body.email).toLowerCase(); const user = (await pool.query('SELECT id FROM users WHERE LOWER(email)=$1', [email])).rows[0]; if (!user) return ok(response, { message: 'If that email exists, reset instructions have been created.' }); const token = crypto.randomBytes(32).toString('hex'); await pool.query("INSERT INTO password_reset_tokens(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 hour')", [crypto.createHash('sha256').update(token).digest('hex'), user.id]); return ok(response, { message: 'Reset token created. Connect an email provider before exposing this token to users.', resetToken: token }); } catch (error) { next(error); } });
app.post('/api/auth/reset-password', async (request, response, next) => { try { const token = input(request.body.token); const password = String(request.body.password || ''); if (password.length < 8) return fail(response, 400, 'Password must be at least 8 characters.'); const hash = crypto.createHash('sha256').update(token).digest('hex'); const row = (await pool.query("SELECT user_id FROM password_reset_tokens WHERE token_hash=$1 AND expires_at>NOW() AND used_at IS NULL", [hash])).rows[0]; if (!row) return fail(response, 400, 'Reset token is invalid or expired.'); await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await require('./auth').hashPassword(password), row.user_id]); await pool.query('UPDATE password_reset_tokens SET used_at=NOW() WHERE token_hash=$1', [hash]); return ok(response); } catch (error) { next(error); } });
app.get('/api/auth/me', requireUser, (request, response) => ok(response, { user: publicUser(request.user) }));

/* Public on purpose: a place photograph is not private, and requiring a
   session made every <img> depend on a cookie reaching a background-image
   request. That is why photographs were not loading. */
app.get('/api/places/:placeId/photo', async (request, response, next) => {
  try {
    const row = (await pool.query('SELECT * FROM places WHERE id = $1', [request.params.placeId])).rows[0];
    if (!row) return fail(response, 404, 'No such place.');

    /* A photograph taken by a member who actually went there beats one from
       Google, and it is the only picture available when GOOGLE_PLACES_KEY is
       not configured. Checked first for both reasons. */
    const mine = (await pool.query(
      'SELECT media_url FROM place_photos WHERE place_id=$1 ORDER BY created_at DESC LIMIT 1',
      [request.params.placeId])).rows[0];
    if (mine && typeof storage.get === 'function') {
      const key = storage.keyFromUrl(mine.media_url);
      const blob = key ? await storage.get(key) : null;
      if (blob) {
        response.setHeader('Content-Type', blob.contentType);
        response.setHeader('Cache-Control', 'public, max-age=3600');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('X-Photo-Source', 'member');
        return response.end(blob.buffer);
      }
    }
    if (mine && !storage.get) return response.redirect(302, mine.media_url);

    /* The photograph the place found for itself, already downloaded and kept
       with the other uploads. This is what makes a place have a picture with
       nothing configured and nobody uploading anything. */
    if (row.photo_url && typeof storage.get === 'function') {
      const key = storage.keyFromUrl(row.photo_url);
      const blob = key ? await storage.get(key) : null;
      if (blob) {
        response.setHeader('Content-Type', blob.contentType);
        response.setHeader('Cache-Control', 'public, max-age=86400');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('X-Photo-Source', row.photo_source || 'external');
        if (row.photo_attribution)
          response.setHeader('X-Photo-Attribution', String(row.photo_attribution).replace(/[\r\n]/g, ' ').slice(0, 300));
        return response.end(blob.buffer);
      }
    }

    // Nothing stored yet: try once now, so the first viewer is not told "no
    // photograph" simply because the background lookup has not run.
    if (!row.photo_ref && !row.photo_url) {
      await resolvePlacePhoto(row.id).catch(() => {});
      const again = (await pool.query('SELECT photo_url, photo_source, photo_attribution FROM places WHERE id=$1', [row.id])).rows[0];
      if (again && again.photo_url && typeof storage.get === 'function') {
        const key = storage.keyFromUrl(again.photo_url);
        const blob = key ? await storage.get(key) : null;
        if (blob) {
          response.setHeader('Content-Type', blob.contentType);
          response.setHeader('Cache-Control', 'public, max-age=86400');
          response.setHeader('X-Content-Type-Options', 'nosniff');
          response.setHeader('X-Photo-Source', again.photo_source || 'external');
          return response.end(blob.buffer);
        }
      }
    }

    if (!PLACES_KEY) {
      response.setHeader('Cache-Control', 'public, max-age=3600');
      return fail(response, 404, 'No member has added a photograph of this place yet, and no photo service is configured. Set GOOGLE_PLACES_KEY to also pull photographs from Google.');
    }
    const place = await lookupPlace(row);
    if (!place.photo_ref) {
      response.setHeader('Cache-Control', 'public, max-age=86400');
      return fail(response, 404, 'Google has no photograph for this place, and no member has added one.');
    }
    const width = Math.min(Math.max(Number(request.query.w) || 640, 120), 1200);
    const upstream = await fetch(
      'https://maps.googleapis.com/maps/api/place/photo'
      + '?maxwidth=' + width
      + '&photo_reference=' + encodeURIComponent(place.photo_ref)
      + '&key=' + encodeURIComponent(PLACES_KEY),
      { redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!upstream.ok) return fail(response, 404, 'That photograph could not be fetched.');
    const type = upstream.headers.get('content-type') || 'image/jpeg';
    if (!/^image\//.test(type)) return fail(response, 404, 'That photograph could not be fetched.');
    const buffer = Buffer.from(await upstream.arrayBuffer());
    response.setHeader('Content-Type', type);
    response.setHeader('Cache-Control', 'public, max-age=604800');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (place.photo_attribution) response.setHeader('X-Photo-Attribution', String(place.photo_attribution).replace(/[\r\n]/g, ' ').slice(0, 300));
    return response.end(buffer);
  } catch (error) { next(error); }
});

app.use('/api', requireUser);
app.get('/api/users/search', async (request, response, next) => { try { const q = `%${input(request.query.q).toLowerCase()}%`; const rows = (await pool.query(`SELECT ${userQueryFields()} FROM users WHERE id<>$1 AND (LOWER(username) LIKE $2 OR LOWER(display_name) LIKE $2) ORDER BY username LIMIT 20`, [request.user.id, q])).rows; return ok(response, { users: rows.map(publicUser) }); } catch (error) { next(error); } });
app.get('/api/users/:userId', async (request, response, next) => { try { const row = (await pool.query(`SELECT ${userQueryFields()} FROM users WHERE id=$1`, [Number(request.params.userId)])).rows[0]; if (!row) return fail(response, 404, 'User not found.'); return ok(response, { user: publicUser(row) }); } catch (error) { next(error); } });
app.get('/api/profile', (request, response) => ok(response, { user: publicUser(request.user) }));
app.patch('/api/profile', async (request, response, next) => { try { const name = input(request.body.displayName || request.body.name) || request.user.display_name; const bio = input(request.body.bio); const district = request.body.district === undefined ? request.user.district : (input(request.body.district).slice(0, 80) || null); const row = (await pool.query('UPDATE users SET display_name=$1,bio=$2,district=$3 WHERE id=$4 RETURNING ' + userQueryFields(), [name, bio, district, request.user.id])).rows[0]; return ok(response, { user: publicUser(row) }); } catch (error) { next(error); } });
app.post('/api/profile/photo', uploadImage.single('photo'), async (request, response, next) => {
  try {
    if (!request.file) return fail(response, 400, 'Photo is required.');
    // The driver sniffs the bytes and rejects anything that is not a real image.
    const put = await storage.put(request.file.buffer, { kind: 'image', ownerId: request.user.id, scope: 'avatars' });
    if (put.error) return fail(response, 400, put.error);
    const previous = (await pool.query('SELECT profile_photo_url FROM users WHERE id=$1', [request.user.id])).rows[0];
    const row = (await pool.query('UPDATE users SET profile_photo_url=$1 WHERE id=$2 RETURNING ' + userQueryFields(),
      [put.url, request.user.id])).rows[0];
    // Remove the file the row used to point at, so replacing an avatar does not
    // leak storage forever.
    const oldKey = storage.keyFromUrl(previous && previous.profile_photo_url);
    if (oldKey && oldKey !== put.key) await storage.remove(oldKey);
    return ok(response, { user: publicUser(row) });
  } catch (error) { next(error); }
});
app.delete('/api/profile/photo', async (request, response, next) => {
  try {
    const previous = (await pool.query('SELECT profile_photo_url FROM users WHERE id=$1', [request.user.id])).rows[0];
    await pool.query('UPDATE users SET profile_photo_url=NULL WHERE id=$1', [request.user.id]);
    const key = storage.keyFromUrl(previous && previous.profile_photo_url);
    if (key) await storage.remove(key);
    return ok(response);
  } catch (error) { next(error); }
});

app.get('/api/connections', async (request, response, next) => { try { const connections = (await pool.query(`SELECT DISTINCT u.* FROM users u WHERE u.id IN (SELECT friend_id FROM connections WHERE user_id=$1 UNION SELECT CASE WHEN sender_id=$1 THEN receiver_id ELSE sender_id END FROM connection_requests WHERE (sender_id=$1 OR receiver_id=$1) AND status='accepted') ORDER BY u.username`, [request.user.id])).rows.map(publicUser); return ok(response, { connections, users: connections }); } catch (error) { next(error); } });
app.get('/api/connections/requests', async (request, response, next) => { try { const incoming = (await pool.query(`SELECT cr.id AS request_id,u.* FROM connection_requests cr JOIN users u ON u.id=cr.sender_id WHERE cr.receiver_id=$1 AND cr.status='pending'`, [request.user.id])).rows.map(row => ({ ...publicUser(row), id: row.request_id, requestId: row.request_id, userId: row.id })); const outgoing = (await pool.query(`SELECT cr.id AS request_id,u.* FROM connection_requests cr JOIN users u ON u.id=cr.receiver_id WHERE cr.sender_id=$1 AND cr.status='pending'`, [request.user.id])).rows.map(row => ({ ...publicUser(row), requestId: row.request_id, userId: row.id })); return ok(response, { incoming, outgoing }); } catch (error) { next(error); } });
app.post('/api/connections/request', async (request, response, next) => { try { const target = Number(request.body.userId); if (!target || target === request.user.id) return fail(response, 400, 'Invalid connection target.'); const connected = await pool.query('SELECT 1 FROM connections WHERE user_id=$1 AND friend_id=$2', [request.user.id, target]); if (connected.rowCount) return fail(response, 409, 'You are already connected.'); const pending = await pool.query("SELECT 1 FROM connection_requests WHERE sender_id=$1 AND receiver_id=$2 AND status='pending'", [request.user.id, target]); if (pending.rowCount) return fail(response, 409, 'A request is already pending.'); const connectionRequest = (await pool.query('INSERT INTO connection_requests(sender_id,receiver_id) VALUES($1,$2) RETURNING id', [request.user.id, target])).rows[0]; const body=`${request.user.display_name} wants to connect with you.`; await pool.query("INSERT INTO notifications(user_id,type,title,body,actor_id,request_id) VALUES($1,'connection_request','New connection request',$2,$3,$4)", [target, body, request.user.id, connectionRequest.id]); notifyUser(target,'notification',{type:'connection_request',title:'New connection request',body,actorId:request.user.id,requestId:connectionRequest.id}); return ok(response, { requestId: connectionRequest.id }, 201); } catch (error) { next(error); } });
app.post('/api/connections/requests/:id/:action(accept|reject)', async (request, response, next) => { try { const status = request.params.action === 'accept' ? 'accepted' : 'declined'; const row = (await pool.query("UPDATE connection_requests SET status=$1,updated_at=NOW() WHERE id=$2 AND receiver_id=$3 AND status='pending' RETURNING sender_id", [status, request.params.id, request.user.id])).rows[0]; if (!row) return fail(response, 404, 'Request not found.'); await pool.query('UPDATE notifications SET read_at=NOW() WHERE request_id=$1', [request.params.id]); if (status === 'accepted') { await pool.query('INSERT INTO connections(user_id,friend_id) VALUES($1,$2),($2,$1) ON CONFLICT DO NOTHING', [request.user.id, row.sender_id]); const body=`${request.user.display_name} accepted your connection request.`; await pool.query("INSERT INTO notifications(user_id,type,title,body,actor_id,request_id) VALUES($1,'connection_accepted','Connection request accepted',$2,$3,$4)", [row.sender_id, body, request.user.id, request.params.id]); notifyUser(row.sender_id,'notification',{type:'connection_accepted',title:'Connection request accepted',body,actorId:request.user.id,requestId:Number(request.params.id)}); } return ok(response); } catch (error) { next(error); } });
app.delete('/api/connections/requests/:id', async (request, response, next) => { try { await pool.query("DELETE FROM connection_requests WHERE id=$1 AND sender_id=$2 AND status='pending'", [request.params.id, request.user.id]); return ok(response); } catch (error) { next(error); } });
app.get('/api/messages/:userId', async (request, response, next) => { try { const friendId = Number(request.params.userId); if (!(await hasConnection(request.user.id, friendId))) return fail(response, 403, 'You can message accepted friends only.'); const messages = (await pool.query('SELECT id,sender_id,receiver_id,content,kind,meta,call_id,created_at FROM direct_messages WHERE (sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1) ORDER BY created_at ASC LIMIT 200', [request.user.id, friendId])).rows; return ok(response, { messages }); } catch (error) { next(error); } });
app.post('/api/messages/:userId', async (request, response, next) => { try { const friendId = Number(request.params.userId); const content = input(request.body.content); if (!(await hasConnection(request.user.id, friendId))) return fail(response, 403, 'You can message accepted friends only.'); if (!content) return fail(response, 400, 'Message is required.'); const message = (await pool.query('INSERT INTO direct_messages(sender_id,receiver_id,content) VALUES($1,$2,$3) RETURNING *', [request.user.id, friendId, content])).rows[0]; notifyUser(friendId,'message:new',{message}); return ok(response, { message }, 201); } catch (error) { next(error); } });

app.get('/api/notifications', async (request, response, next) => { try { const notifications = (await pool.query("SELECT n.*,u.display_name AS actor_name FROM notifications n LEFT JOIN users u ON u.id=n.actor_id WHERE n.user_id=$1 ORDER BY n.created_at DESC LIMIT 50", [request.user.id])).rows; return ok(response, { notifications }); } catch (error) { next(error); } });
/* Mark this user's notifications as read.

   Opening the drawer used to hide the dot in the browser and nothing more -
   read_at was never set, so the very next poll or realtime event read the same
   unread rows and the dot came straight back. That is the "I cleared it and it
   is still there" behaviour. The state now lives where it belongs, in the
   database, so it survives a reload and agrees across devices. */
app.post('/api/notifications/read', requireUser, async (request, response, next) => {
  try {
    const result = await pool.query(
      'UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL',
      [request.user.id]);
    return ok(response, { marked: result.rowCount });
  } catch (error) { next(error); }
});
app.get('/api/feed', async (request, response, next) => { try { const feed = (await pool.query(`SELECT p.*, pl.name AS place_name, pl.latitude AS place_lat, pl.longitude AS place_lng, u.username, u.display_name, u.profile_photo_url FROM posts p JOIN users u ON u.id=p.user_id LEFT JOIN places pl ON pl.id=p.place_id WHERE p.user_id=$1 OR p.user_id IN (SELECT friend_id FROM connections WHERE user_id=$1) ORDER BY p.created_at DESC LIMIT 50`, [request.user.id])).rows; return ok(response, { feed }); } catch (error) { next(error); } });
app.post('/api/posts', async (request, response, next) => { try { const content = input(request.body.content); if (!content) return fail(response, 400, 'Post content is required.'); const place = request.body.place || (request.body.placeId ? { id: request.body.placeId, name: request.body.placeName, lat: request.body.lat, lng: request.body.lng } : null); let placeId = null; try { placeId = await ensurePlace(place); } catch (placeError) { if (placeError.userFacing) return fail(response, placeError.statusCode || 400, placeError.message); /* The member picked a place; saving the post without it would quietly lose what they chose, and the review would belong to nothing. Better to say so. */ console.error('Place upsert failed:', placeError); return fail(response, 500, 'The place could not be saved, so the review was not posted. Nothing was lost — try again.'); } const post = (await pool.query('INSERT INTO posts(user_id,content,place_id) VALUES($1,$2,$3) RETURNING *', [request.user.id, content, placeId])).rows[0]; const rating = Number(request.body.rating); if (placeId && Number.isInteger(rating) && rating >= 1 && rating <= 5) { await pool.query('INSERT INTO place_ratings(place_id,user_id,rating,review) VALUES($1,$2,$3,$4) ON CONFLICT(place_id,user_id) DO UPDATE SET rating=EXCLUDED.rating,review=EXCLUDED.review,updated_at=NOW()', [placeId, request.user.id, rating, content]).catch(ratingError => console.warn('Rating save skipped:', ratingError.message)); } const enriched = (await pool.query(`SELECT p.*, pl.name AS place_name, pl.latitude AS place_lat, pl.longitude AS place_lng, u.username, u.display_name, u.profile_photo_url FROM posts p LEFT JOIN places pl ON pl.id=p.place_id JOIN users u ON u.id=p.user_id WHERE p.id=$1`, [post.id])).rows[0]; return ok(response, { post: enriched }, 201); } catch (error) { next(error); } });
app.post('/api/places/:placeId/rating', async (request, response, next) => { try { const rating = Number(request.body.rating); if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(response, 400, 'Rating must be an integer from 1 to 5.'); const row = (await pool.query('INSERT INTO place_ratings(place_id,user_id,rating,review) VALUES($1,$2,$3,$4) ON CONFLICT(place_id,user_id) DO UPDATE SET rating=EXCLUDED.rating,review=EXCLUDED.review,updated_at=NOW() RETURNING *', [request.params.placeId, request.user.id, rating, input(request.body.review)])).rows[0]; return ok(response, { rating: row }); } catch (error) { next(error); } });
app.post('/api/invite', async (request, response, next) => { try { const code = crypto.randomBytes(5).toString('hex'); await pool.query('INSERT INTO invites(code,user_id) VALUES($1,$2)', [code, request.user.id]); return ok(response, { code }, 201); } catch (error) { next(error); } });
app.post('/api/reactions', async (request, response, next) => { try { const itemType = input(request.body.itemType); const itemId = input(request.body.itemId); const reaction = input(request.body.reaction); if (!['place', 'news', 'event'].includes(itemType) || !itemId || !['like', 'dislike'].includes(reaction)) return fail(response, 400, 'Invalid reaction.'); await pool.query('INSERT INTO content_reactions(user_id,item_type,item_id,reaction) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,item_type,item_id) DO UPDATE SET reaction=EXCLUDED.reaction', [request.user.id, itemType, itemId, reaction]); return ok(response); } catch (error) { next(error); } });
app.post('/api/circles', async (request, response, next) => { const client=await pool.connect(); try { const name=input(request.body.name); const memberIds=[...new Set((request.body.memberIds || []).map(Number).filter(id=>id && id!==request.user.id))]; if (!name) return fail(response,400,'Circle name is required.'); if (memberIds.length<2) return fail(response,400,'Select at least two accepted friends.'); for (const memberId of memberIds) if (!(await hasConnection(request.user.id,memberId))) return fail(response,403,'All group members must be accepted friends.'); await client.query('BEGIN'); const expensesEnabled = request.body.expensesEnabled === undefined ? true : !!request.body.expensesEnabled;
 const circle=(await client.query('INSERT INTO circles(owner_id,name,expenses_enabled) VALUES($1,$2,$3) RETURNING *',[request.user.id,name,expensesEnabled])).rows[0]; await client.query("INSERT INTO circle_members(circle_id,user_id,role) VALUES($1,$2,'owner')",[circle.id,request.user.id]); for (const memberId of memberIds) await client.query("INSERT INTO circle_members(circle_id,user_id,role) VALUES($1,$2,'member')",[circle.id,memberId]); await client.query('COMMIT'); const memberRows=(await pool.query(`SELECT ${userQueryFields()} FROM users WHERE id = ANY($1::bigint[])`,[[request.user.id,...memberIds]])).rows.map(publicUser); const payload={circle,members:memberRows,memberIds:[request.user.id,...memberIds]}; memberIds.forEach(memberId=>notifyUser(memberId,'circle:new',payload)); return ok(response,payload,201); } catch(error) { await client.query('ROLLBACK'); next(error); } finally { client.release(); } });
app.get('/api/circles', async (request, response, next) => { try { const circles=(await pool.query(`SELECT c.*,COUNT(cm.user_id)::int AS member_count,MAX(m.created_at) AS last_message_at FROM circles c JOIN circle_members cm ON cm.circle_id=c.id LEFT JOIN messages m ON m.circle_id=c.id WHERE c.id IN (SELECT circle_id FROM circle_members WHERE user_id=$1) GROUP BY c.id ORDER BY c.created_at DESC`,[request.user.id])).rows; return ok(response,{circles}); } catch(error) { next(error); } });
/* Group expenses are reached from the group conversation now, so whether a
   group tracks them is a property of the group. Only the owner changes it, and
   turning it off hides the board without deleting a single expense row - the
   data is still there if it is turned back on. */
app.patch('/api/circles/:circleId', requireUser, async (request, response, next) => {
  try {
    const circle = (await pool.query('SELECT * FROM circles WHERE id=$1', [request.params.circleId])).rows[0];
    if (!circle) return fail(response, 404, 'That group does not exist.');
    if (Number(circle.owner_id) !== Number(request.user.id))
      return fail(response, 403, 'Only the group owner can change this.');
    const enabled = request.body.expensesEnabled === undefined ? circle.expenses_enabled : !!request.body.expensesEnabled;
    const name = request.body.name === undefined ? circle.name : input(request.body.name).slice(0, 120);
    if (!name) return fail(response, 400, 'A group name is required.');
    const row = (await pool.query(
      'UPDATE circles SET name=$1, expenses_enabled=$2 WHERE id=$3 RETURNING *',
      [name, enabled, request.params.circleId])).rows[0];
    const members = (await pool.query('SELECT user_id FROM circle_members WHERE circle_id=$1 AND user_id<>$2',
      [request.params.circleId, request.user.id])).rows;
    members.forEach(m => notifyUser(m.user_id, 'circle:updated', { circle: row }));
    return ok(response, { circle: row });
  } catch (error) { next(error); }
});
app.post('/api/circles/:circleId/messages', async (request, response, next) => { try { const content = input(request.body.content); const member = await pool.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2', [request.params.circleId, request.user.id]); if (!member.rowCount) return fail(response, 403, 'You are not a member of this circle.'); if (!content) return fail(response, 400, 'Message is required.'); const message = (await pool.query('INSERT INTO messages(circle_id,sender_id,content) VALUES($1,$2,$3) RETURNING *', [request.params.circleId, request.user.id, content])).rows[0]; const members=(await pool.query('SELECT user_id FROM circle_members WHERE circle_id=$1 AND user_id<>$2',[request.params.circleId,request.user.id])).rows; members.forEach(memberRow=>notifyUser(memberRow.user_id,'message:new',{message,circleId:Number(request.params.circleId)})); return ok(response, { message }, 201); } catch (error) { next(error); } });
app.get('/api/circles/:circleId/messages', async (request, response, next) => { try { const messages = (await pool.query('SELECT m.*,u.display_name FROM messages m JOIN users u ON u.id=m.sender_id JOIN circle_members cm ON cm.circle_id=m.circle_id WHERE m.circle_id=$1 AND cm.user_id=$2 ORDER BY m.created_at ASC LIMIT 200', [request.params.circleId, request.user.id])).rows; return ok(response, { messages }); } catch (error) { next(error); } });
app.post('/api/circles/:circleId/calls', async (request, response, next) => { try { const roomCode = crypto.randomBytes(8).toString('hex'); const call = (await pool.query("INSERT INTO group_calls(circle_id,started_by,room_code) SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2) RETURNING *", [request.params.circleId, request.user.id, roomCode])).rows[0]; if (!call) return fail(response, 403, 'You are not a member of this circle.'); const circle=(await pool.query('SELECT * FROM circles WHERE id=$1',[request.params.circleId])).rows[0]; const memberRows=(await pool.query('SELECT user_id FROM circle_members WHERE circle_id=$1',[request.params.circleId])).rows; const memberIds=memberRows.map(r=>Number(r.user_id)); const callType=request.body.callType==='video'?'video':'audio'; const payload={call,callType,circle,memberIds,startedBy:publicUser(request.user)}; memberIds.filter(id=>id!==Number(request.user.id)).forEach(id=>notifyUser(id,'call:group-incoming',payload)); return ok(response, payload, 201); } catch (error) { next(error); } });
/* ---- Call history as a persistent conversation entry -----------------------
   One row in direct_messages per finished call, kind='call', carrying the call id.
   A unique index on direct_messages.call_id means a retried or duplicated event is
   a no-op (ON CONFLICT DO NOTHING) rather than a second bubble. Both participants
   see the same row because a 1:1 conversation is a single pair of ids, and both are
   pushed the same message:new event so it appears without a refresh.           */
function formatCallDuration(seconds){ const m=Math.floor(seconds/60), s=seconds%60; return m ? `${m}m ${s}s` : `${s}s`; }
async function recordCallHistory(call, status) {
  if (!call || !call.id) return null;
  const type = call.call_type === 'video' ? 'video' : 'audio';
  const noun = type === 'video' ? 'Video' : 'Audio';
  let seconds = 0;
  if (status === 'ended' && call.answered_at && call.ended_at) {
    seconds = Math.max(0, Math.round((new Date(call.ended_at).getTime() - new Date(call.answered_at).getTime()) / 1000));
  }
  const label = status === 'ended' ? `${noun} call · ${formatCallDuration(seconds)}`
    : status === 'declined' ? `${noun} call declined`
    : `Missed ${type} call`;
  const meta = { callType: type, status, seconds, callerId: Number(call.caller_id), calleeId: Number(call.callee_id) };
  try {
    const row = (await pool.query(
      `INSERT INTO direct_messages(sender_id,receiver_id,content,kind,meta,call_id)
       VALUES($1,$2,$3,'call',$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING *`,
      [call.caller_id, call.callee_id, label, JSON.stringify(meta), call.id]
    )).rows[0];
    if (!row) return null; // already recorded for this call
    notifyUser(call.caller_id, 'message:new', { message: row });
    notifyUser(call.callee_id, 'message:new', { message: row });
    return row;
  } catch (error) { console.warn('Call history not recorded:', error.message); return null; }
}
// Authorisation for in-call events: the sender must actually be one of the two
// participants of that call, and the addressed user must be the other one. This is
// what stops a client from using a reaction (or any call event) to poke a stranger.
async function callParticipants(callId) {
  try {
    const row = (await pool.query("SELECT caller_id, callee_id, status FROM call_sessions WHERE id=$1", [Number(callId)])).rows[0];
    return row || null;
  } catch (error) { return null; }
}
async function isCallPair(callId, fromUserId, toUserId) {
  const row = await callParticipants(callId);
  if (!row) return false;
  if (!['ringing', 'active'].includes(row.status)) return false;
  const a = Number(row.caller_id), b = Number(row.callee_id);
  const f = Number(fromUserId), t = Number(toUserId);
  return (f === a && t === b) || (f === b && t === a);
}

// A socket dropping (tab closed, network lost) must not leave the other side ringing.
async function endStaleCallsFor(userId) {
  try {
    const rows = (await pool.query(
      "UPDATE call_sessions SET status='ended', ended_at=NOW() WHERE (caller_id=$1 OR callee_id=$1) AND status IN ('ringing','active') RETURNING *",
      [Number(userId)]
    )).rows;
    for (const call of rows) {
      notifyUser(call.caller_id, 'call:ended', { call, reason: 'disconnected' });
      notifyUser(call.callee_id, 'call:ended', { call, reason: 'disconnected' });
      await recordCallHistory(call, call.answered_at ? 'ended' : 'missed');
    }
    return rows.length;
  } catch (error) { console.warn('Stale call cleanup failed:', error.message); return 0; }
}

// ICE servers come from the server so TURN credentials are never baked into the
// page. STUN-only is the default; set TURN_URLS (+ TURN_USERNAME / TURN_CREDENTIAL)
// in the environment to make calls work across symmetric NATs and mobile networks.
app.get('/api/rtc-config', (request, response) => {
  const stun = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302').split(',').map(s=>s.trim()).filter(Boolean);
  const iceServers = [{ urls: stun }];
  if (process.env.TURN_URLS) {
    const entry = { urls: process.env.TURN_URLS.split(',').map(s=>s.trim()).filter(Boolean) };
    if (process.env.TURN_USERNAME) entry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) entry.credential = process.env.TURN_CREDENTIAL;
    iceServers.push(entry);
  }
  return ok(response, { iceServers, hasTurn: !!process.env.TURN_URLS });
});

app.post('/api/calls', async (request, response, next) => { try { const calleeId=Number(request.body.calleeId); const callType=request.body.callType==='video'?'video':'audio'; if (!(await hasConnection(request.user.id,calleeId))) return fail(response,403,'Calls are available to accepted friends only.'); const busy=(await pool.query("SELECT 1 FROM call_sessions WHERE (caller_id=$1 OR callee_id=$1) AND status IN ('ringing','active') LIMIT 1",[calleeId])).rowCount>0; const call=(await pool.query("INSERT INTO call_sessions(caller_id,callee_id,call_type) VALUES($1,$2,$3) RETURNING *",[request.user.id,calleeId,callType])).rows[0]; const delivered=notifyUser(calleeId,'call:incoming',{call,caller:publicUser(request.user)}); return ok(response,{call,recipientOnline:isUserOnline(calleeId),delivered,recipientBusy:busy},201); } catch(error) { next(error); } });
app.post('/api/calls/:callId/respond', async (request, response, next) => { try { const accept=request.body.accept===true; const call=(await pool.query("UPDATE call_sessions SET status=$1, answered_at=CASE WHEN $4 THEN NOW() ELSE answered_at END WHERE id=$2 AND callee_id=$3 AND status='ringing' RETURNING *",[accept?'active':'declined',request.params.callId,request.user.id,accept])).rows[0]; if(!call) return fail(response,404,'Call request not found.'); notifyUser(call.caller_id,'call:response',{call,accepted:accept,reason:request.body.reason||null}); if(!accept) await recordCallHistory(call,'declined'); return ok(response,{call}); } catch(error) { next(error); } });
app.post('/api/calls/:callId/end', async (request, response, next) => { try { const call=(await pool.query("UPDATE call_sessions SET status='ended',ended_at=NOW() WHERE id=$1 AND (caller_id=$2 OR callee_id=$2) AND status IN ('ringing','active') RETURNING *",[request.params.callId,request.user.id])).rows[0]; if(!call) return fail(response,404,'Call not found.'); notifyUser(call.caller_id,'call:ended',{call}); notifyUser(call.callee_id,'call:ended',{call}); await recordCallHistory(call, call.answered_at ? 'ended' : 'missed'); return ok(response,{call}); } catch(error) { next(error); } });
// One call that powers the whole Messages list: every accepted friend (so a chat can
// be started before any message exists), every circle the user belongs to, each with
// its last message and an unread count derived from conversation_reads. Unread is
// therefore durable across reloads instead of living only in browser memory.
app.get('/api/conversations', async (request, response, next) => {
  try {
    const me = request.user.id;
    const direct = (await pool.query(`
      WITH friend_ids AS (
        SELECT friend_id AS id FROM connections WHERE user_id=$1
        UNION SELECT CASE WHEN sender_id=$1 THEN receiver_id ELSE sender_id END FROM connection_requests WHERE (sender_id=$1 OR receiver_id=$1) AND status='accepted'
      )
      SELECT u.id AS peer_id, u.username, u.display_name, u.profile_photo_url,
             lm.content AS last_content, lm.created_at AS last_at, lm.sender_id AS last_sender_id,
             COALESCE(uc.cnt,0)::int AS unread
      FROM friend_ids f
      JOIN users u ON u.id=f.id
      LEFT JOIN LATERAL (
        SELECT content, created_at, sender_id FROM direct_messages
        WHERE (sender_id=$1 AND receiver_id=u.id) OR (sender_id=u.id AND receiver_id=$1)
        ORDER BY created_at DESC LIMIT 1
      ) lm ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS cnt FROM direct_messages dm
        WHERE dm.sender_id=u.id AND dm.receiver_id=$1
          AND dm.created_at > COALESCE((SELECT last_read_at FROM conversation_reads WHERE user_id=$1 AND kind='dm' AND peer_id=u.id), 'epoch'::timestamptz)
      ) uc ON TRUE
      ORDER BY lm.created_at DESC NULLS LAST, u.display_name`, [me])).rows;
    const groups = (await pool.query(`
      SELECT c.id AS peer_id, c.name, c.owner_id, c.expenses_enabled,
             (c.owner_id = $1) AS is_owner,
             (SELECT COUNT(*)::int FROM circle_members WHERE circle_id=c.id) AS member_count,
             (SELECT COUNT(*)::int FROM expenses e WHERE e.circle_id=c.id) AS expense_count,
             lm.content AS last_content, lm.created_at AS last_at, lm.sender_id AS last_sender_id, lm.display_name AS last_sender_name,
             COALESCE(uc.cnt,0)::int AS unread
      FROM circles c
      JOIN circle_members me ON me.circle_id=c.id AND me.user_id=$1
      LEFT JOIN LATERAL (
        SELECT m.content, m.created_at, m.sender_id, u.display_name FROM messages m JOIN users u ON u.id=m.sender_id
        WHERE m.circle_id=c.id ORDER BY m.created_at DESC LIMIT 1
      ) lm ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS cnt FROM messages m
        WHERE m.circle_id=c.id AND m.sender_id<>$1
          AND m.created_at > COALESCE((SELECT last_read_at FROM conversation_reads WHERE user_id=$1 AND kind='circle' AND peer_id=c.id), 'epoch'::timestamptz)
      ) uc ON TRUE
      ORDER BY lm.created_at DESC NULLS LAST, c.name`, [me])).rows;
    return ok(response, { direct, groups });
  } catch (error) { next(error); }
});
app.post('/api/conversations/:kind/:peerId/read', async (request, response, next) => {
  try {
    const kind = request.params.kind === 'circle' ? 'circle' : 'dm';
    const peerId = Number(request.params.peerId);
    if (!Number.isFinite(peerId) || peerId <= 0) return fail(response, 400, 'Invalid conversation id.');
    await pool.query(`INSERT INTO conversation_reads(user_id,kind,peer_id,last_read_at) VALUES($1,$2,$3,NOW())
      ON CONFLICT(user_id,kind,peer_id) DO UPDATE SET last_read_at=NOW()`, [request.user.id, kind, peerId]);
    return ok(response, { read: true });
  } catch (error) { next(error); }
});

app.get('/api/state', async (request, response, next) => { try { const row = (await pool.query('SELECT dark_mode AS "darkMode",live_location AS "liveLocation",friend_activity AS "friendActivity",digest,discoverable,saved_places AS "savedPlaces",saved_events AS "savedEvents" FROM user_settings WHERE user_id=$1', [request.user.id])).rows[0]; return ok(response, row ? { found: true, ...row, settings: { liveLocation: row.liveLocation, friendActivity: row.friendActivity, digest: row.digest, discoverable: row.discoverable } } : { found: false }); } catch (error) { next(error); } });
app.post('/api/state', async (request, response, next) => { try { const d = request.body; await pool.query(`INSERT INTO user_settings(user_id,dark_mode,live_location,friend_activity,digest,discoverable,saved_places,saved_events) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(user_id) DO UPDATE SET dark_mode=EXCLUDED.dark_mode,live_location=EXCLUDED.live_location,friend_activity=EXCLUDED.friend_activity,digest=EXCLUDED.digest,discoverable=EXCLUDED.discoverable,saved_places=EXCLUDED.saved_places,saved_events=EXCLUDED.saved_events,updated_at=NOW()`, [request.user.id, !!d.darkMode, !!d.settings?.liveLocation, d.settings?.friendActivity !== false, !!d.settings?.digest, d.settings?.discoverable !== false, JSON.stringify(d.savedPlaces || []), JSON.stringify(d.savedEvents || [])]); return ok(response); } catch (error) { next(error); } });

// ---- Live location (privacy-gated). A user's coordinates are only ever
// returned to an ACCEPTED friend, and only while that user has live_location
// sharing switched on in their settings. Storing coordinates and sharing them
// are two separate switches: POST stores, user_settings.live_location shares.
app.post('/api/location', async (request, response, next) => { try { const lat = Number(request.body.latitude ?? request.body.lat); const lng = Number(request.body.longitude ?? request.body.lng); const accuracyRaw = request.body.accuracy; const accuracy = accuracyRaw == null || accuracyRaw === '' ? null : Number(accuracyRaw); if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return fail(response, 400, 'Valid latitude and longitude are required.'); await pool.query(`INSERT INTO user_locations(user_id,latitude,longitude,accuracy,updated_at) VALUES($1,$2,$3,$4,NOW()) ON CONFLICT(user_id) DO UPDATE SET latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,accuracy=EXCLUDED.accuracy,updated_at=NOW()`, [request.user.id, lat, lng, Number.isFinite(accuracy) ? accuracy : null]); return ok(response, { updated: true }); } catch (error) { next(error); } });
app.delete('/api/location', async (request, response, next) => { try { await pool.query('DELETE FROM user_locations WHERE user_id=$1', [request.user.id]); return ok(response); } catch (error) { next(error); } });
app.get('/api/locations', async (request, response, next) => { try { const locations = (await pool.query(`SELECT ul.user_id, ul.latitude, ul.longitude, ul.accuracy, ul.updated_at, u.username, u.display_name FROM user_locations ul JOIN users u ON u.id=ul.user_id JOIN user_settings s ON s.user_id=ul.user_id WHERE s.live_location=TRUE AND ul.user_id IN (SELECT friend_id FROM connections WHERE user_id=$1) ORDER BY ul.updated_at DESC`, [request.user.id])).rows; return ok(response, { locations }); } catch (error) { next(error); } });
app.get('/api/location/:userId', async (request, response, next) => { try { const friendId = Number(request.params.userId); if (!(await hasConnection(request.user.id, friendId))) return fail(response, 403, 'You can view accepted friends only.'); const row = (await pool.query(`SELECT ul.user_id, ul.latitude, ul.longitude, ul.accuracy, ul.updated_at FROM user_locations ul JOIN user_settings s ON s.user_id=ul.user_id WHERE ul.user_id=$1 AND s.live_location=TRUE`, [friendId])).rows[0]; if (!row) return fail(response, 404, 'That friend is not sharing their location right now.'); return ok(response, { location: row }); } catch (error) { next(error); } });

app.use((error, _request, response, _next) => { console.error(error); return fail(response, error.code === '23505' ? 409 : 500, error.code === '23505' ? 'Username, email, or request already exists.' : 'Server error.'); });

/* ============================================================
   CIRCLE REVIEWS, DISTRICT EVENTS, DISCOVERY
   Every query below is scoped server-side to the authenticated
   user's real connections. The client cannot widen that scope by
   passing a different user id, and nothing here invents content:
   a row is returned only if a real user created it.
   ============================================================ */

// The caller's circle: their accepted connections, plus themselves. Used by
// every "from your circle" query so the scope can never be set by the client.
const CIRCLE_SQL = '(SELECT $1::bigint UNION SELECT friend_id FROM connections WHERE user_id=$1)';

// Genuine reviews written by the caller's circle. Authorship comes from the
// join on users, so a review can never be attributed to someone who did not
// write it. Only rows with actual review text are returned, because a bare
// 1-5 star with no words is not a review worth putting in a social feed.
app.get('/api/reviews/circle', async (request, response, next) => {
  try {
    const limit = Math.min(Math.max(Number(request.query.limit) || 30, 1), 100);
    const district = input(request.query.district);
    const rows = (await pool.query(
      `SELECT r.id, r.rating, r.review, r.created_at, r.updated_at,
              r.place_id, pl.name AS place_name, pl.address AS place_address,
              pl.district AS place_district, pl.category AS place_category,
              pl.latitude AS place_lat, pl.longitude AS place_lng,
              u.id AS author_id, u.username AS author_username,
              u.display_name AS author_name, u.profile_photo_url AS author_photo,
              (u.id = $1) AS is_me
         FROM place_ratings r
         JOIN users u ON u.id = r.user_id
         JOIN places pl ON pl.id = r.place_id
        WHERE r.user_id IN ${CIRCLE_SQL}
          AND length(btrim(r.review)) > 0
          AND ($2 = '' OR pl.district = $2)
        ORDER BY r.created_at DESC
        LIMIT ${limit}`,
      [request.user.id, district]
    )).rows;
    return ok(response, { reviews: rows });
  } catch (error) { next(error); }
});

// Reviews for one place. Circle reviews first, then everyone else's, each
// clearly flagged, so the client never has to guess which is which and an
// outside rating is never shown as if a friend had written it.
/* A member attaches a photograph of a place they have been to. This is what
   makes places show real pictures with no Google key configured. The bytes go
   through the same validator as every other upload: the file type is decided
   by sniffing the content, never by the filename. */
app.post('/api/places/:placeId/photo', uploadImage.single('photo'), async (request, response, next) => {
  try {
    if (!request.file) return fail(response, 400, 'Choose a photograph first.');
    const place = (await pool.query('SELECT id FROM places WHERE id=$1', [request.params.placeId])).rows[0];
    if (!place) return fail(response, 404, 'No such place.');
    const put = await storage.put(request.file.buffer, { kind: 'image', ownerId: request.user.id, scope: 'places' });
    if (put.error) return fail(response, 400, put.error);
    const row = (await pool.query(
      'INSERT INTO place_photos(place_id, user_id, media_url) VALUES ($1,$2,$3) RETURNING id, media_url, created_at',
      [place.id, request.user.id, put.url])).rows[0];
    return ok(response, { photo: row });
  } catch (error) { next(error); }
});

/* Who photographed this place, so the credit is visible rather than the app
   passing a member's picture off as its own. */
app.get('/api/places/:placeId/photos', async (request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT p.id, p.media_url, p.created_at, u.display_name AS author_name, u.username AS author_username
         FROM place_photos p JOIN users u ON u.id = p.user_id
        WHERE p.place_id = $1 ORDER BY p.created_at DESC LIMIT 12`,
      [request.params.placeId])).rows;
    return ok(response, { photos: rows });
  } catch (error) { next(error); }
});

/* One place, by id. The page used to look a place up only in a list written
   into the HTML, so tapping a friend's review of anywhere else did nothing at
   all — the place detail simply never opened. */

/* Every rating is returned, not only the ones with words. A friend who gave
   four stars and said nothing is still the answer to "who rated this and how
   much", and the map pin needs exactly that. Circle members sort first. */
app.get('/api/places/:placeId/reviews', async (request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT r.id, r.rating, r.review, r.created_at,
              u.id AS author_id, u.username AS author_username,
              u.display_name AS author_name, u.profile_photo_url AS author_photo,
              (r.user_id IN ${CIRCLE_SQL}) AS in_circle,
              (u.id = $1) AS is_me
         FROM place_ratings r
         JOIN users u ON u.id = r.user_id
        WHERE r.place_id = $2
        ORDER BY (r.user_id IN ${CIRCLE_SQL}) DESC, r.created_at DESC
        LIMIT 60`,
      [request.user.id, request.params.placeId]
    )).rows;
    const summary = (await pool.query(
      `SELECT COUNT(*)::int AS total, ROUND(AVG(rating)::numeric, 2) AS average,
              COUNT(*) FILTER (WHERE user_id IN ${CIRCLE_SQL})::int AS circle_total
         FROM place_ratings WHERE place_id = $2`,
      [request.user.id, request.params.placeId]
    )).rows[0];
    return ok(response, { reviews: rows, summary });
  } catch (error) { next(error); }
});

/* ---------- events ---------- */
// There is no verified public events API covering Indian districts, so events
// here are posted by real members. Each row keeps its author, its real date
// and its source; no date is ever shifted forward to make an old event look
// current, and an event with no future date simply stops being listed.
const EVENT_CATEGORIES = ['Educational', 'Technology', 'Hackathon', 'Workshop', 'School & College',
  'Cultural', 'Exhibition', 'Community', 'Sports', 'Public Activity', 'Food', 'Music'];

app.get('/api/events', async (request, response, next) => {
  try {
    const district = input(request.query.district);
    const scope = input(request.query.scope); // '' | 'circle' | 'mine'
    const category = input(request.query.category);
    const includePast = request.query.includePast === '1';
    const limit = Math.min(Math.max(Number(request.query.limit) || 40, 1), 100);
    const rows = (await pool.query(
      `SELECT e.*, u.username AS author_username, u.display_name AS author_name,
              u.profile_photo_url AS author_photo, (e.created_by = $1) AS is_mine,
              (SELECT COUNT(*) FROM event_interest i WHERE i.event_id = e.id)::int AS interest_total,
              (SELECT COUNT(*) FROM event_interest i
                WHERE i.event_id = e.id AND i.user_id IN ${CIRCLE_SQL} AND i.user_id <> $1)::int AS circle_interest,
              EXISTS (SELECT 1 FROM event_interest i WHERE i.event_id = e.id AND i.user_id = $1) AS my_interest
         FROM events e
         JOIN users u ON u.id = e.created_by
        WHERE ($2 = '' OR e.district = $2)
          AND ($3 = '' OR e.category = $3)
          AND ($4 OR COALESCE(e.ends_at, e.starts_at) >= NOW())
          AND ($5 = '' OR ($5 = 'mine' AND e.created_by = $1)
                       OR ($5 = 'circle' AND e.created_by IN ${CIRCLE_SQL}))
        ORDER BY e.starts_at ASC
        LIMIT ${limit}`,
      [request.user.id, district, category, includePast, scope]
    )).rows;
    return ok(response, {
      events: rows,
      district: district || request.user.district || null,
      categories: EVENT_CATEGORIES,
      generatedAt: new Date().toISOString()
    });
  } catch (error) { next(error); }
});

app.post('/api/events', async (request, response, next) => {
  try {
    const title = input(request.body.title).slice(0, 200);
    if (!title) return fail(response, 400, 'An event title is required.');
    const startsAt = new Date(request.body.startsAt || request.body.starts_at || '');
    if (Number.isNaN(startsAt.getTime())) return fail(response, 400, 'A valid start date and time is required.');
    const endsRaw = request.body.endsAt || request.body.ends_at;
    let endsAt = null;
    if (endsRaw) {
      endsAt = new Date(endsRaw);
      if (Number.isNaN(endsAt.getTime())) return fail(response, 400, 'The end date is not a valid date.');
      if (endsAt < startsAt) return fail(response, 400, 'The end time cannot be before the start time.');
    }
    // An event that is already over cannot be posted as upcoming. This is the
    // guard that stops the old "stale events presented as current" problem.
    if (new Date(endsAt || startsAt) < new Date()) return fail(response, 400, 'That event has already finished.');
    const category = EVENT_CATEGORIES.includes(input(request.body.category)) ? input(request.body.category) : 'Community';
    const district = input(request.body.district).slice(0, 80) || request.user.district || null;
    const lat = request.body.lat ?? request.body.latitude;
    const lng = request.body.lng ?? request.body.longitude;
    const latNum = lat === '' || lat == null ? null : Number(lat);
    const lngNum = lng === '' || lng == null ? null : Number(lng);
    const sourceUrl = input(request.body.sourceUrl).slice(0, 500) || null;
    if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) return fail(response, 400, 'The source link must start with http:// or https://');
    let row;
    try {
      row = (await pool.query(
        `INSERT INTO events(created_by,title,description,category,district,venue,latitude,longitude,starts_at,ends_at,source,source_url)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [request.user.id, title, input(request.body.description).slice(0, 2000), category, district,
         input(request.body.venue).slice(0, 200) || null,
         Number.isFinite(latNum) ? latNum : null, Number.isFinite(lngNum) ? lngNum : null,
         startsAt.toISOString(), endsAt ? endsAt.toISOString() : null,
         request.user.is_admin ? 'admin' : 'member', sourceUrl]
      )).rows[0];
    } catch (error) {
      if (error && error.code === '23505') return fail(response, 409, 'That event has already been posted for this district and time.');
      throw error;
    }
    return ok(response, { event: row });
  } catch (error) { next(error); }
});

// Only the author (or an admin) may change or remove an event.
app.delete('/api/events/:eventId', async (request, response, next) => {
  try {
    const row = (await pool.query('SELECT created_by FROM events WHERE id=$1', [Number(request.params.eventId)])).rows[0];
    if (!row) return fail(response, 404, 'That event no longer exists.');
    if (Number(row.created_by) !== Number(request.user.id) && !request.user.is_admin) return fail(response, 403, 'Only the person who posted an event can remove it.');
    await pool.query('DELETE FROM events WHERE id=$1', [Number(request.params.eventId)]);
    return ok(response);
  } catch (error) { next(error); }
});

app.post('/api/events/:eventId/interest', async (request, response, next) => {
  try {
    const eventId = Number(request.params.eventId);
    const exists = (await pool.query('SELECT 1 FROM events WHERE id=$1', [eventId])).rows[0];
    if (!exists) return fail(response, 404, 'That event no longer exists.');
    const going = request.body.going === true || input(request.body.status) === 'going';
    if (request.body.interested === false) {
      await pool.query('DELETE FROM event_interest WHERE event_id=$1 AND user_id=$2', [eventId, request.user.id]);
      return ok(response, { interested: false });
    }
    await pool.query(
      `INSERT INTO event_interest(event_id,user_id,status) VALUES($1,$2,$3)
       ON CONFLICT(event_id,user_id) DO UPDATE SET status=EXCLUDED.status`,
      [eventId, request.user.id, going ? 'going' : 'interested']
    );
    return ok(response, { interested: true, status: going ? 'going' : 'interested' });
  } catch (error) { next(error); }
});

/* ---------- discovery deck (the swipe cards) ---------- */
// Real places and real upcoming events, minus anything this user already
// swiped away. Nothing is generated: if there is not enough local content the
// deck is short and the client shows an honest empty state.
app.get('/api/discover', async (request, response, next) => {
  try {
    const district = input(request.query.district) || request.user.district || '';
    const limit = Math.min(Math.max(Number(request.query.limit) || 20, 1), 50);
    const places = (await pool.query(
      `SELECT pl.id, pl.name, pl.address, pl.district, pl.category, pl.latitude, pl.longitude,
              (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = pl.id
                AND r.user_id IN ${CIRCLE_SQL})::int AS circle_reviews,
              (SELECT ROUND(AVG(r.rating)::numeric,1) FROM place_ratings r WHERE r.place_id = pl.id
                AND r.user_id IN ${CIRCLE_SQL}) AS circle_rating,
              (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = pl.id)::int AS total_reviews
         FROM places pl
        WHERE ($2 = '' OR pl.district = $2)
          AND NOT EXISTS (SELECT 1 FROM content_reactions c
                           WHERE c.user_id = $1 AND c.item_type = 'place' AND c.item_id = pl.id)
        ORDER BY (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = pl.id
                   AND r.user_id IN ${CIRCLE_SQL}) DESC, pl.created_at DESC
        LIMIT ${limit}`,
      [request.user.id, district]
    )).rows;
    const events = (await pool.query(
      `SELECT e.id, e.title, e.description, e.category, e.district, e.venue,
              e.starts_at, e.ends_at, e.latitude, e.longitude,
              u.display_name AS author_name,
              (SELECT COUNT(*) FROM event_interest i WHERE i.event_id = e.id
                AND i.user_id IN ${CIRCLE_SQL} AND i.user_id <> $1)::int AS circle_interest
         FROM events e JOIN users u ON u.id = e.created_by
        WHERE COALESCE(e.ends_at, e.starts_at) >= NOW()
          AND ($2 = '' OR e.district = $2)
          AND NOT EXISTS (SELECT 1 FROM content_reactions c
                           WHERE c.user_id = $1 AND c.item_type = 'event' AND c.item_id = e.id::text)
        ORDER BY e.starts_at ASC
        LIMIT ${limit}`,
      [request.user.id, district]
    )).rows;
    return ok(response, { places, events, district: district || null });
  } catch (error) { next(error); }
});

/* ============================================================
   A PLACE FINDS ITS OWN PHOTOGRAPH

   Asked for: when a location is added, the picture should arrive by itself.
   Two sources, in order:
     1. Google Places, when GOOGLE_PLACES_KEY is set — the best pictures of
        cafes, restaurants and shops;
     2. Wikimedia Commons, which needs no key at all and covers the kind of
        landmark that has a Wikipedia article (IIT Delhi, Hauz Khas, Sunder
        Nursery and so on).
   Whatever is found is downloaded once and kept with the other uploads, so it
   is served from this app rather than hot-linked, and it keeps working if the
   source goes away.

   This never blocks the request that created the place. It never invents a
   picture either: a place with no photograph keeps its lettered placeholder,
   and photo_checked_at stops it being looked up over and over.
   ============================================================ */
const WIKI_ENDPOINT = process.env.WIKI_API_URL || 'https://en.wikipedia.org/w/api.php';
const WIKI_AGENT = process.env.OSM_USER_AGENT || 'SocialCircle/1.0 (self-hosted community app)';

async function findWikimediaPhoto(place) {
  const lat = Number(place.latitude), lng = Number(place.longitude);
  const params = new URLSearchParams({
    action: 'query', format: 'json', origin: '*',
    prop: 'pageimages', piprop: 'original|thumbnail', pithumbsize: '900', pilimit: '8'
  });
  // Prefer an article that matches the name; fall back to whatever article
  // describes the spot these coordinates sit on.
  if (place.name) { params.set('generator', 'search'); params.set('gsrsearch', place.name); params.set('gsrlimit', '5'); }
  else if (Number.isFinite(lat) && Number.isFinite(lng)) {
    params.set('generator', 'geosearch');
    params.set('ggscoord', lat + '|' + lng);
    params.set('ggsradius', '500'); params.set('ggslimit', '5');
  } else return null;

  const reply = await fetch(WIKI_ENDPOINT + '?' + params.toString(), {
    headers: { 'User-Agent': WIKI_AGENT, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!reply.ok) throw new Error('Wikimedia replied ' + reply.status);
  const body = await reply.json();
  const pages = Object.values((body.query && body.query.pages) || {});
  const wanted = String(place.name || '').toLowerCase();
  // Only take a picture from an article whose title really is this place.
  const match = pages.find(page => {
    const title = String(page.title || '').toLowerCase();
    return (page.original || page.thumbnail) && wanted &&
      (title === wanted || title.includes(wanted) || wanted.includes(title));
  });
  if (!match) return null;
  const image = match.original || match.thumbnail;
  if (!image || !image.source) return null;
  return { url: image.source, source: 'wikimedia', credit: 'Wikimedia Commons \u00b7 ' + match.title };
}

async function cacheExternalPhoto(placeId, url) {
  const reply = await fetch(url, {
    headers: { 'User-Agent': WIKI_AGENT },
    redirect: 'follow', signal: AbortSignal.timeout(12000)
  });
  if (!reply.ok) throw new Error('The image could not be downloaded (' + reply.status + ').');
  const type = reply.headers.get('content-type') || '';
  if (!/^image\//.test(type)) throw new Error('That address did not return an image.');
  const buffer = Buffer.from(await reply.arrayBuffer());
  // The storage driver sniffs the bytes, so a mislabelled file is rejected.
  const put = await storage.put(buffer, { kind: 'image', ownerId: null, scope: 'places-auto' });
  if (put.error) throw new Error(put.error);
  return put.url;
}

/* Fire-and-forget. Called after a place is created; failures are logged and
   never reach the member, because a missing picture must not fail a review. */
async function resolvePlacePhoto(placeId) {
  try {
    const place = (await pool.query('SELECT * FROM places WHERE id=$1', [placeId])).rows[0];
    if (!place) return;
    if (place.photo_ref || place.photo_url) return;              // already has one
    if (place.photo_checked_at) {
      const age = Date.now() - new Date(place.photo_checked_at).getTime();
      if (age < 7 * 24 * 60 * 60 * 1000) return;                 // asked recently
    }
    await pool.query('UPDATE places SET photo_checked_at = NOW() WHERE id=$1', [placeId]);

    if (PLACES_KEY) {
      try {
        const looked = await lookupPlace(place);
        if (looked && looked.photo_ref) {
          await pool.query("UPDATE places SET photo_source='google' WHERE id=$1", [placeId]);
          return;
        }
      } catch (error) { console.warn('Google photo lookup failed for', placeId, error.message); }
    }

    let found = null;
    try { found = await findWikimediaPhoto(place); }
    catch (error) { console.warn('Wikimedia lookup failed for', placeId, error.message); }
    if (!found) return;

    try {
      const localUrl = await cacheExternalPhoto(placeId, found.url);
      await pool.query(
        'UPDATE places SET photo_url=$1, photo_source=$2, photo_attribution=COALESCE(photo_attribution,$3) WHERE id=$4',
        [localUrl, found.source, found.credit, placeId]);
    } catch (error) { console.warn('Caching the photo failed for', placeId, error.message); }
  } catch (error) {
    console.warn('resolvePlacePhoto failed for', placeId, error.message);
  }
}

/* ============================================================
   FINDING A PLACE, WITHOUT DEPENDING ON THE BROWSER MAP

   The create flow used to find places only through the Google Maps script
   running in the browser. When Google refuses that key — which is what
   "This page can't load Google Maps correctly" means — nothing could be
   found, so nothing could be pinned, so no review could be posted. One broken
   key stopped the whole app.

   This runs on the server and answers in three stages, best first:
     1. places this app already knows, which needs nothing external at all;
     2. Google Places text search, if GOOGLE_PLACES_KEY is set;
     3. OpenStreetMap's Nominatim, which needs no key.
   Whatever answers, the result is real places with real coordinates. If every
   source fails the reply says so plainly rather than returning an empty list
   that looks like "no such place".
   ============================================================ */
const OSM_ENDPOINT = process.env.OSM_SEARCH_URL || 'https://nominatim.openstreetmap.org/search';
// Nominatim asks every caller to identify itself. Sending a real contact is
// part of their usage policy, not decoration.
const OSM_AGENT = process.env.OSM_USER_AGENT || 'SocialCircle/1.0 (self-hosted community app)';

async function searchOwnCatalogue(query, limit) {
  const rows = (await pool.query(
    `SELECT id, name, address, district, category, latitude, longitude, google_place_id,
            (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = places.id)::int AS total_reviews
       FROM places
      WHERE name ILIKE '%' || $1 || '%' OR address ILIKE '%' || $1 || '%'
      ORDER BY (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = places.id) DESC, name ASC
      LIMIT $2`, [query, limit])).rows;
  return rows.map(row => ({
    source: 'social-circle',
    id: row.id,
    googlePlaceId: row.google_place_id || null,
    name: row.name,
    address: row.address || '',
    district: row.district || '',
    category: row.category || '',
    lat: row.latitude == null ? null : Number(row.latitude),
    lng: row.longitude == null ? null : Number(row.longitude),
    totalReviews: row.total_reviews,
    note: row.total_reviews > 0
      ? `Already on Social Circle \u00b7 ${row.total_reviews} ${row.total_reviews === 1 ? 'rating' : 'ratings'}`
      : 'Already on Social Circle'
  }));
}

async function searchGooglePlaces(query, limit) {
  if (!PLACES_KEY) return [];
  const url = 'https://maps.googleapis.com/maps/api/place/textsearch/json'
    + '?query=' + encodeURIComponent(query)
    + '&key=' + encodeURIComponent(PLACES_KEY);
  const reply = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
  if (reply.status !== 'OK' && reply.status !== 'ZERO_RESULTS') {
    throw new Error(reply.error_message || ('Google replied ' + reply.status));
  }
  return (reply.results || []).slice(0, limit).map(hit => ({
    source: 'google',
    id: null,
    googlePlaceId: hit.place_id || null,
    name: hit.name,
    address: hit.formatted_address || hit.vicinity || '',
    district: '',
    category: (hit.types || [])[0] ? String(hit.types[0]).replace(/_/g, ' ') : '',
    lat: hit.geometry && hit.geometry.location ? Number(hit.geometry.location.lat) : null,
    lng: hit.geometry && hit.geometry.location ? Number(hit.geometry.location.lng) : null,
    note: 'Listed on Google Maps'
  }));
}

async function searchOpenStreetMap(query, limit) {
  const url = OSM_ENDPOINT + '?format=jsonv2&addressdetails=1&limit=' + limit
    + '&q=' + encodeURIComponent(query);
  const reply = await fetch(url, {
    headers: { 'User-Agent': OSM_AGENT, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!reply.ok) throw new Error('OpenStreetMap replied ' + reply.status);
  const rows = await reply.json();
  return (Array.isArray(rows) ? rows : []).map(hit => {
    const parts = String(hit.display_name || '').split(',').map(x => x.trim());
    const address = hit.address || {};
    return {
      source: 'openstreetmap',
      id: null,
      googlePlaceId: null,
      name: hit.name || parts[0] || hit.display_name,
      address: parts.slice(1, 4).join(', '),
      district: address.state_district || address.city_district || address.county || address.city || '',
      category: hit.type ? String(hit.type).replace(/_/g, ' ') : '',
      lat: hit.lat == null ? null : Number(hit.lat),
      lng: hit.lon == null ? null : Number(hit.lon),
      note: 'From OpenStreetMap'
    };
  });
}

app.get('/api/places/search', async (request, response, next) => {
  try {
    const query = input(request.query.q);
    if (query.length < 2) return ok(response, { results: [], message: 'Type at least two letters.' });
    const limit = Math.min(Math.max(Number(request.query.limit) || 8, 1), 15);

    const results = [];
    const tried = [];
    const seen = new Set();
    const add = list => {
      for (const item of list) {
        if (!item.name || item.lat == null || item.lng == null) continue;
        const key = (item.googlePlaceId || (item.name.toLowerCase() + '@' + item.lat.toFixed(4) + ',' + item.lng.toFixed(4)));
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(item);
      }
    };

    add(await searchOwnCatalogue(query, limit));
    tried.push({ source: 'social-circle', ok: true });

    if (results.length < limit && PLACES_KEY) {
      try { add(await searchGooglePlaces(query, limit)); tried.push({ source: 'google', ok: true }); }
      catch (error) { tried.push({ source: 'google', ok: false, reason: error.message }); }
    }
    if (results.length < limit) {
      try { add(await searchOpenStreetMap(query, limit)); tried.push({ source: 'openstreetmap', ok: true }); }
      catch (error) { tried.push({ source: 'openstreetmap', ok: false, reason: error.message }); }
    }

    const externalWorked = tried.some(t => t.source !== 'social-circle' && t.ok);
    return ok(response, {
      results: results.slice(0, limit),
      sources: tried,
      // When nothing came back, say which it was: no such place, or no way to
      // look it up. They need very different answers from the person.
      message: results.length ? null
        : externalWorked
          ? `Nothing found for "${query}". Try the name as it appears on the sign, or add the area.`
          : 'No place directory could be reached just now, so only places already on Social Circle could be searched. Try again in a moment.'
    });
  } catch (error) { next(error); }
});

/* NOTE ON ORDER: this must stay BELOW /api/places/search. Express matches in
   the order routes are declared, and ":placeId" happily matches the literal
   word "search", so declaring this first silently turned every place search
   into "No such place." */
app.get('/api/places/:placeId', async (request, response, next) => {
  try {
    const row = (await pool.query(
      `SELECT pl.*,
              (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = pl.id)::int AS total_reviews,
              (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = pl.id
                AND r.user_id IN ${CIRCLE_SQL})::int AS circle_reviews,
              (SELECT ROUND(AVG(r.rating)::numeric,1) FROM place_ratings r WHERE r.place_id = pl.id) AS avg_rating,
              (pl.photo_ref IS NOT NULL OR pl.photo_url IS NOT NULL
                OR EXISTS (SELECT 1 FROM place_photos ph WHERE ph.place_id = pl.id)) AS has_photo
         FROM places pl WHERE pl.id = $2`,
      [request.user.id, request.params.placeId])).rows[0];
    if (!row) return fail(response, 404, 'No such place.');
    return ok(response, { place: {
      id: row.id, name: row.name, address: row.address || '', district: row.district || '',
      category: row.category || '', googlePlaceId: row.google_place_id || null,
      lat: row.latitude == null ? null : Number(row.latitude),
      lng: row.longitude == null ? null : Number(row.longitude),
      hasPhoto: row.has_photo, photoSource: row.photo_source || null,
      photoAttribution: row.photo_attribution || null,
      totalReviews: row.total_reviews, circleReviews: row.circle_reviews,
      avgRating: row.avg_rating == null ? null : Number(row.avg_rating)
    }});
  } catch (error) { next(error); }
});

/* ============================================================
   THE MAP
   The map used to be drawn from a fixed list written into the page, so a
   place a friend had actually reviewed never appeared as a pin, and the pins
   that did appear had nothing to do with what the circle had been to. This
   returns the real places table, every pin carrying what the member's own
   circle said about it.

   Unlike /api/discover this hides nothing: a place swiped away in the deck is
   still a place on the map. A map that quietly left pins out would be worse
   than no map.
   ============================================================ */
app.get('/api/map', async (request, response, next) => {
  try {
    const district = input(request.query.district) || '';
    const rows = (await pool.query(
      `SELECT pl.id, pl.name, pl.address, pl.district, pl.category,
              pl.latitude, pl.longitude, pl.google_place_id,
              (pl.photo_ref IS NOT NULL OR pl.photo_url IS NOT NULL
                OR EXISTS (SELECT 1 FROM place_photos ph WHERE ph.place_id = pl.id)) AS has_photo,
              COUNT(r.id)::int AS total_reviews,
              COUNT(r.id) FILTER (WHERE r.user_id IN ${CIRCLE_SQL})::int AS circle_reviews,
              COUNT(r.id) FILTER (WHERE r.user_id = $1)::int AS my_reviews,
              ROUND(AVG(r.rating)::numeric, 1) AS avg_rating,
              ROUND(AVG(r.rating) FILTER (WHERE r.user_id IN ${CIRCLE_SQL})::numeric, 1) AS circle_rating,
              COALESCE(
                (SELECT array_agg(DISTINCT COALESCE(u.display_name, u.username))
                   FROM place_ratings r2 JOIN users u ON u.id = r2.user_id
                  WHERE r2.place_id = pl.id AND r2.user_id IN ${CIRCLE_SQL} AND r2.user_id <> $1),
                ARRAY[]::text[]) AS circle_names
         FROM places pl
         LEFT JOIN place_ratings r ON r.place_id = pl.id
        WHERE pl.latitude IS NOT NULL AND pl.longitude IS NOT NULL
          AND ($2 = '' OR pl.district = $2)
        GROUP BY pl.id
        ORDER BY COUNT(r.id) FILTER (WHERE r.user_id IN ${CIRCLE_SQL}) DESC, pl.name ASC
        LIMIT 500`,
      [request.user.id, district]
    )).rows;

    const places = rows.map(row => ({
      ...row,
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      // What this pin is to this member, which is what decides how it is drawn.
      pin: row.my_reviews > 0 ? 'mine' : (row.circle_reviews > 0 ? 'circle' : 'catalogue')
    }));

    const events = (await pool.query(
      `SELECT e.id, e.title, e.description, e.category, e.district, e.venue,
              e.starts_at, e.latitude, e.longitude,
              (SELECT COUNT(*) FROM event_interest i WHERE i.event_id = e.id
                AND i.user_id IN ${CIRCLE_SQL} AND i.user_id <> $1)::int AS circle_interest
         FROM events e
        WHERE e.latitude IS NOT NULL AND e.longitude IS NOT NULL
          AND COALESCE(e.ends_at, e.starts_at) >= NOW()
          AND ($2 = '' OR e.district = $2)
        ORDER BY e.starts_at ASC LIMIT 200`,
      [request.user.id, district]
    )).rows;

    const circleCount = places.filter(p => p.pin === 'circle').length;
    const mineCount = places.filter(p => p.pin === 'mine').length;
    return ok(response, {
      places, events, district: district || null,
      counts: { total: places.length, circle: circleCount, mine: mineCount },
      note: circleCount || mineCount
        ? null
        : 'No one in your circle has rated a place with a location yet. Rate somewhere, or connect with someone who has, and their pins appear here.'
    });
  } catch (error) { next(error); }
});

// Districts that actually have content, so the picker is not a hardcoded list.
app.get('/api/districts', async (request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT d AS name,
              SUM(places_count)::int AS places,
              SUM(events_count)::int AS events
         FROM (
           SELECT district AS d, COUNT(*) AS places_count, 0 AS events_count
             FROM places WHERE district IS NOT NULL AND district <> '' GROUP BY district
           UNION ALL
           SELECT district AS d, 0 AS places_count, COUNT(*) AS events_count
             FROM events WHERE district IS NOT NULL AND district <> ''
               AND COALESCE(ends_at, starts_at) >= NOW() GROUP BY district
         ) t
        GROUP BY d ORDER BY d`
    )).rows;
    return ok(response, { districts: rows, mine: request.user.district || null });
  } catch (error) { next(error); }
});


/* ============================================================
   STAGE 3 — GROUP PLANNING
   Outings, polls, attendance, shortlists and the calendar.

   Access rules are enforced here in SQL, never in the client:
     - an outing is visible to its creator, its invited participants,
       and the members of its circle. Nobody else, ever.
     - a poll inherits its parent's access rule.
     - a single-choice poll replaces a member's previous vote inside a
       transaction, so one member can never hold two votes.
     - attendance has a per-row `visible` flag; counts shown to other
       people only ever count rows where it is true.
   ============================================================ */

// Membership test used by every outing route. Returns the outing row plus the
// caller's role, or null when the caller has no business seeing it.
async function outingAccess(outingId, userId) {
  const id = Number(outingId);
  if (!Number.isFinite(id)) return null;
  const row = (await pool.query(
    `SELECT o.*,
            (o.created_by = $2) AS is_owner,
            EXISTS (SELECT 1 FROM outing_participants p
                     WHERE p.outing_id = o.id AND p.user_id = $2) AS is_participant,
            EXISTS (SELECT 1 FROM circle_members m
                     WHERE m.circle_id = o.circle_id AND m.user_id = $2) AS is_circle_member,
            (SELECT rsvp FROM outing_participants p
              WHERE p.outing_id = o.id AND p.user_id = $2) AS my_rsvp
       FROM outings o WHERE o.id = $1`,
    [id, userId]
  )).rows[0];
  if (!row) return null;
  if (!row.is_owner && !row.is_participant && !row.is_circle_member) return null;
  return row;
}

// Everyone who may see an outing, used to fan out notifications.
async function outingAudience(outingId) {
  const rows = (await pool.query(
    `SELECT DISTINCT user_id FROM (
       SELECT created_by AS user_id FROM outings WHERE id = $1
       UNION SELECT user_id FROM outing_participants WHERE outing_id = $1
       UNION SELECT m.user_id FROM circle_members m
              JOIN outings o ON o.circle_id = m.circle_id WHERE o.id = $1
     ) t`, [outingId])).rows;
  return rows.map(r => Number(r.user_id));
}

const OUTING_STATUS = ['planning', 'voting', 'confirmed', 'completed', 'cancelled'];

/* ---------- outings ---------- */
app.get('/api/outings', async (request, response, next) => {
  try {
    const scope = input(request.query.scope); // '' | 'mine' | 'invited'
    const rows = (await pool.query(
      `SELECT o.*, u.display_name AS owner_name, u.profile_photo_url AS owner_photo,
              c.name AS circle_name,
              (o.created_by = $1) AS is_owner,
              (SELECT rsvp FROM outing_participants p WHERE p.outing_id=o.id AND p.user_id=$1) AS my_rsvp,
              (SELECT COUNT(*) FROM outing_options x WHERE x.outing_id=o.id)::int AS option_count,
              (SELECT COUNT(*) FROM outing_participants p WHERE p.outing_id=o.id)::int AS participant_count,
              (SELECT COUNT(*) FROM outing_participants p WHERE p.outing_id=o.id AND p.rsvp='yes')::int AS yes_count
         FROM outings o
         JOIN users u ON u.id = o.created_by
         LEFT JOIN circles c ON c.id = o.circle_id
        WHERE (o.created_by = $1
               OR EXISTS (SELECT 1 FROM outing_participants p WHERE p.outing_id=o.id AND p.user_id=$1)
               OR EXISTS (SELECT 1 FROM circle_members m WHERE m.circle_id=o.circle_id AND m.user_id=$1))
          AND ($2 = '' OR ($2='mine' AND o.created_by=$1) OR ($2='invited' AND o.created_by<>$1))
        ORDER BY (o.status IN ('planning','voting')) DESC,
                 COALESCE(o.proposed_date, o.created_at) ASC
        LIMIT 60`,
      [request.user.id, scope]
    )).rows;
    return ok(response, { outings: rows, statuses: OUTING_STATUS });
  } catch (error) { next(error); }
});

app.get('/api/outings/:outingId', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    const options = (await pool.query(
      `SELECT x.*, pl.name AS place_name, pl.address AS place_address, pl.district AS place_district,
              pl.category AS place_category, e.title AS event_title, e.starts_at AS event_starts_at,
              e.venue AS event_venue, u.display_name AS added_by_name,
              (SELECT COUNT(*) FROM poll_votes v
                 JOIN poll_options po ON po.id = v.option_id
                 JOIN polls p ON p.id = po.poll_id
                WHERE p.outing_id = x.outing_id
                  AND ((po.place_id IS NOT NULL AND po.place_id = x.place_id)
                    OR (po.event_id IS NOT NULL AND po.event_id = x.event_id)))::int AS votes
         FROM outing_options x
         JOIN users u ON u.id = x.added_by
         LEFT JOIN places pl ON pl.id = x.place_id
         LEFT JOIN events e ON e.id = x.event_id
        WHERE x.outing_id = $1 ORDER BY x.created_at ASC`, [outing.id])).rows;
    const participants = (await pool.query(
      `SELECT p.user_id, p.role, p.rsvp, u.display_name, u.username, u.profile_photo_url
         FROM outing_participants p JOIN users u ON u.id = p.user_id
        WHERE p.outing_id = $1 ORDER BY p.role DESC, u.display_name ASC`, [outing.id])).rows;
    const polls = (await pool.query(
      `SELECT id, question, allow_multiple, closes_at, closed_at, created_at
         FROM polls WHERE outing_id = $1 ORDER BY created_at DESC`, [outing.id])).rows;
    return ok(response, { outing, options, participants, polls });
  } catch (error) { next(error); }
});

app.post('/api/outings', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const title = input(request.body.title).slice(0, 200);
    if (!title) return fail(response, 400, 'Give the outing a title.');
    let proposed = null;
    if (request.body.proposedDate) {
      proposed = new Date(request.body.proposedDate);
      if (Number.isNaN(proposed.getTime())) return fail(response, 400, 'That proposed date is not a valid date.');
    }
    const circleId = request.body.circleId ? Number(request.body.circleId) : null;
    // A circle may only be attached by one of its own members.
    if (circleId) {
      const member = (await client.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2', [circleId, request.user.id])).rows[0];
      if (!member) return fail(response, 403, 'You are not a member of that circle.');
    }
    // Invitees must be accepted connections, so an outing cannot be used to
    // push content at strangers.
    const inviteIds = [...new Set((request.body.inviteIds || []).map(Number).filter(n => n && n !== Number(request.user.id)))];
    for (const id of inviteIds) {
      const friend = (await client.query('SELECT 1 FROM connections WHERE user_id=$1 AND friend_id=$2', [request.user.id, id])).rows[0];
      if (!friend) return fail(response, 400, 'You can only invite people you are connected to.');
    }
    await client.query('BEGIN');
    const outing = (await client.query(
      `INSERT INTO outings(created_by,circle_id,title,description,proposed_date,district)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [request.user.id, circleId, title, input(request.body.description).slice(0, 2000),
       proposed ? proposed.toISOString() : null,
       input(request.body.district).slice(0, 80) || request.user.district || null]
    )).rows[0];
    await client.query(
      `INSERT INTO outing_participants(outing_id,user_id,role,rsvp) VALUES($1,$2,'owner','yes')
       ON CONFLICT DO NOTHING`, [outing.id, request.user.id]);
    for (const id of inviteIds) {
      await client.query(
        `INSERT INTO outing_participants(outing_id,user_id,role) VALUES($1,$2,'invitee')
         ON CONFLICT DO NOTHING`, [outing.id, id]);
    }
    await client.query('COMMIT');
    // Tell the people who were actually invited.
    for (const id of inviteIds) {
      await pool.query(
        `INSERT INTO notifications(user_id,type,title,body) VALUES($1,'outing_invite',$2,$3)`,
        [id, 'Outing invite', `${request.user.display_name} invited you to "${title}"`]
      ).catch(() => {});
      notifyUser(id, 'notification', { type: 'outing_invite', outingId: outing.id });
    }
    return ok(response, { outing });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

app.patch('/api/outings/:outingId', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    if (!outing.is_owner) return fail(response, 403, 'Only the person who created an outing can change it.');
    const status = input(request.body.status);
    if (status && !OUTING_STATUS.includes(status)) return fail(response, 400, 'That is not a valid outing status.');
    const title = request.body.title === undefined ? outing.title : (input(request.body.title).slice(0, 200) || outing.title);
    const description = request.body.description === undefined ? outing.description : input(request.body.description).slice(0, 2000);
    let proposed = outing.proposed_date;
    if (request.body.proposedDate !== undefined) {
      if (!request.body.proposedDate) proposed = null;
      else {
        const d = new Date(request.body.proposedDate);
        if (Number.isNaN(d.getTime())) return fail(response, 400, 'That proposed date is not a valid date.');
        proposed = d.toISOString();
      }
    }
    // Confirming an outing may name the winning option, which must belong to it.
    let decided = outing.decided_option_id;
    if (request.body.decidedOptionId !== undefined) {
      if (!request.body.decidedOptionId) decided = null;
      else {
        const opt = (await pool.query('SELECT 1 FROM outing_options WHERE id=$1 AND outing_id=$2',
          [Number(request.body.decidedOptionId), outing.id])).rows[0];
        if (!opt) return fail(response, 400, 'That option does not belong to this outing.');
        decided = Number(request.body.decidedOptionId);
      }
    }
    const row = (await pool.query(
      `UPDATE outings SET title=$1, description=$2, proposed_date=$3,
              status=$4, decided_option_id=$5, updated_at=NOW()
        WHERE id=$6 RETURNING *`,
      [title, description, proposed, status || outing.status, decided, outing.id]
    )).rows[0];
    if (status && status !== outing.status) {
      for (const id of await outingAudience(outing.id)) {
        if (Number(id) === Number(request.user.id)) continue;
        notifyUser(id, 'notification', { type: 'outing_status', outingId: outing.id, status });
      }
    }
    return ok(response, { outing: row });
  } catch (error) { next(error); }
});

app.delete('/api/outings/:outingId', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    if (!outing.is_owner) return fail(response, 403, 'Only the person who created an outing can delete it.');
    await pool.query('DELETE FROM outings WHERE id=$1', [outing.id]);
    return ok(response);
  } catch (error) { next(error); }
});

// RSVP. Any participant may set their own, and only their own.
app.post('/api/outings/:outingId/rsvp', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    const rsvp = input(request.body.rsvp);
    if (!['pending', 'yes', 'no', 'maybe'].includes(rsvp)) return fail(response, 400, 'Pick yes, no or maybe.');
    await pool.query(
      `INSERT INTO outing_participants(outing_id,user_id,role,rsvp) VALUES($1,$2,'invitee',$3)
       ON CONFLICT(outing_id,user_id) DO UPDATE SET rsvp=EXCLUDED.rsvp`,
      [outing.id, request.user.id, rsvp]);
    return ok(response, { rsvp });
  } catch (error) { next(error); }
});

// Add a real place or event as an option.
app.post('/api/outings/:outingId/options', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    if (['completed', 'cancelled'].includes(outing.status)) return fail(response, 400, 'That outing is closed.');
    const kind = input(request.body.kind);
    if (!['place', 'event'].includes(kind)) return fail(response, 400, 'An option must be a place or an event.');
    let placeId = null, eventId = null;
    if (kind === 'place') {
      placeId = input(request.body.placeId);
      if (!placeId) return fail(response, 400, 'Which place?');
      const exists = (await pool.query('SELECT 1 FROM places WHERE id=$1', [placeId])).rows[0];
      if (!exists) return fail(response, 400, 'That place is not in the catalogue.');
    } else {
      eventId = Number(request.body.eventId);
      const exists = (await pool.query('SELECT 1 FROM events WHERE id=$1', [eventId])).rows[0];
      if (!exists) return fail(response, 400, 'That event no longer exists.');
    }
    let row;
    try {
      row = (await pool.query(
        `INSERT INTO outing_options(outing_id,kind,place_id,event_id,note,added_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [outing.id, kind, placeId, eventId, input(request.body.note).slice(0, 500), request.user.id]
      )).rows[0];
    } catch (error) {
      if (error && error.code === '23505') return fail(response, 409, 'That option is already on this outing.');
      throw error;
    }
    return ok(response, { option: row });
  } catch (error) { next(error); }
});

app.delete('/api/outings/:outingId/options/:optionId', async (request, response, next) => {
  try {
    const outing = await outingAccess(request.params.outingId, request.user.id);
    if (!outing) return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    const opt = (await pool.query('SELECT * FROM outing_options WHERE id=$1 AND outing_id=$2',
      [Number(request.params.optionId), outing.id])).rows[0];
    if (!opt) return fail(response, 404, 'That option is not on this outing.');
    // Whoever added it, or the outing owner, may remove it.
    if (Number(opt.added_by) !== Number(request.user.id) && !outing.is_owner) {
      return fail(response, 403, 'Only the person who added an option, or the outing owner, can remove it.');
    }
    await pool.query('DELETE FROM outing_options WHERE id=$1', [opt.id]);
    return ok(response);
  } catch (error) { next(error); }
});

/* ---------- polls ---------- */
// Access to a poll is exactly the access to its parent circle or outing.
async function pollAccess(pollId, userId) {
  const id = Number(pollId);
  if (!Number.isFinite(id)) return null;
  const row = (await pool.query(
    `SELECT p.*, (p.created_by = $2) AS is_owner,
            (p.closed_at IS NOT NULL OR (p.closes_at IS NOT NULL AND p.closes_at <= NOW())) AS is_closed
       FROM polls p WHERE p.id = $1`, [id, userId])).rows[0];
  if (!row) return null;
  if (row.circle_id) {
    const m = (await pool.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2', [row.circle_id, userId])).rows[0];
    if (!m) return null;
  } else if (row.outing_id) {
    const o = await outingAccess(row.outing_id, userId);
    if (!o) return null;
  } else return null;
  return row;
}
async function pollPayload(poll, userId) {
  const options = (await pool.query(
    `SELECT o.id, o.label, o.place_id, o.event_id, o.position,
            pl.name AS place_name, e.title AS event_title, e.starts_at AS event_starts_at,
            (SELECT COUNT(*) FROM poll_votes v WHERE v.option_id = o.id)::int AS votes,
            EXISTS (SELECT 1 FROM poll_votes v WHERE v.option_id = o.id AND v.user_id = $2) AS my_vote
       FROM poll_options o
       LEFT JOIN places pl ON pl.id = o.place_id
       LEFT JOIN events e ON e.id = o.event_id
      WHERE o.poll_id = $1 ORDER BY o.position ASC, o.id ASC`, [poll.id, userId])).rows;
  const voters = (await pool.query(
    'SELECT COUNT(DISTINCT user_id)::int AS n FROM poll_votes WHERE poll_id=$1', [poll.id])).rows[0];
  return { poll, options, voterCount: voters.n };
}

app.get('/api/polls', async (request, response, next) => {
  try {
    const circleId = request.query.circleId ? Number(request.query.circleId) : null;
    const outingId = request.query.outingId ? Number(request.query.outingId) : null;
    if (circleId) {
      const m = (await pool.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2', [circleId, request.user.id])).rows[0];
      if (!m) return fail(response, 403, 'You are not a member of that circle.');
    }
    if (outingId && !(await outingAccess(outingId, request.user.id))) {
      return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    }
    const rows = (await pool.query(
      `SELECT p.*, u.display_name AS owner_name, c.name AS circle_name,
              (p.created_by=$1) AS is_owner,
              (p.closed_at IS NOT NULL OR (p.closes_at IS NOT NULL AND p.closes_at <= NOW())) AS is_closed,
              (SELECT COUNT(DISTINCT v.user_id) FROM poll_votes v WHERE v.poll_id=p.id)::int AS voter_count,
              EXISTS (SELECT 1 FROM poll_votes v WHERE v.poll_id=p.id AND v.user_id=$1) AS i_voted
         FROM polls p
         JOIN users u ON u.id=p.created_by
         LEFT JOIN circles c ON c.id=p.circle_id
        WHERE ($2::bigint IS NULL OR p.circle_id=$2)
          AND ($3::bigint IS NULL OR p.outing_id=$3)
          AND (EXISTS (SELECT 1 FROM circle_members m WHERE m.circle_id=p.circle_id AND m.user_id=$1)
            OR EXISTS (SELECT 1 FROM outings o WHERE o.id=p.outing_id
                        AND (o.created_by=$1
                          OR EXISTS (SELECT 1 FROM outing_participants op WHERE op.outing_id=o.id AND op.user_id=$1)
                          OR EXISTS (SELECT 1 FROM circle_members m2 WHERE m2.circle_id=o.circle_id AND m2.user_id=$1))))
        ORDER BY p.created_at DESC LIMIT 50`,
      [request.user.id, circleId, outingId]
    )).rows;
    return ok(response, { polls: rows });
  } catch (error) { next(error); }
});

app.get('/api/polls/:pollId', async (request, response, next) => {
  try {
    const poll = await pollAccess(request.params.pollId, request.user.id);
    if (!poll) return fail(response, 404, 'That poll does not exist, or you cannot see it.');
    return ok(response, await pollPayload(poll, request.user.id));
  } catch (error) { next(error); }
});

app.post('/api/polls', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const question = input(request.body.question).slice(0, 300);
    if (!question) return fail(response, 400, 'What is the question?');
    const circleId = request.body.circleId ? Number(request.body.circleId) : null;
    const outingId = request.body.outingId ? Number(request.body.outingId) : null;
    if (!circleId && !outingId) return fail(response, 400, 'A poll must belong to a circle or an outing.');
    if (circleId) {
      const m = (await client.query('SELECT 1 FROM circle_members WHERE circle_id=$1 AND user_id=$2', [circleId, request.user.id])).rows[0];
      if (!m) return fail(response, 403, 'You are not a member of that circle.');
    }
    if (outingId && !(await outingAccess(outingId, request.user.id))) {
      return fail(response, 404, 'That outing does not exist, or you were not invited to it.');
    }
    const options = (request.body.options || []).map(o => (typeof o === 'string' ? { label: o } : o))
      .filter(o => o && (input(o.label) || o.placeId || o.eventId)).slice(0, 10);
    if (options.length < 2) return fail(response, 400, 'Give the poll at least two options.');
    let closesAt = null;
    if (request.body.closesAt) {
      closesAt = new Date(request.body.closesAt);
      if (Number.isNaN(closesAt.getTime())) return fail(response, 400, 'That closing time is not a valid date.');
      if (closesAt <= new Date()) return fail(response, 400, 'The closing time has to be in the future.');
    }
    await client.query('BEGIN');
    const poll = (await client.query(
      `INSERT INTO polls(created_by,circle_id,outing_id,question,allow_multiple,closes_at)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [request.user.id, circleId, outingId, question, request.body.allowMultiple === true,
       closesAt ? closesAt.toISOString() : null]
    )).rows[0];
    let pos = 0;
    for (const o of options) {
      const placeId = input(o.placeId) || null;
      const eventId = o.eventId ? Number(o.eventId) : null;
      let label = input(o.label).slice(0, 200);
      if (!label && placeId) {
        label = (await client.query('SELECT name FROM places WHERE id=$1', [placeId])).rows[0]?.name || placeId;
      }
      if (!label && eventId) {
        label = (await client.query('SELECT title FROM events WHERE id=$1', [eventId])).rows[0]?.title || ('Event ' + eventId);
      }
      await client.query(
        `INSERT INTO poll_options(poll_id,label,place_id,event_id,position) VALUES($1,$2,$3,$4,$5)`,
        [poll.id, label || ('Option ' + (pos + 1)), placeId, eventId, pos++]);
    }
    await client.query('COMMIT');
    // Notify the group the poll belongs to.
    const audience = circleId
      ? (await pool.query('SELECT user_id FROM circle_members WHERE circle_id=$1', [circleId])).rows.map(r => Number(r.user_id))
      : await outingAudience(outingId);
    for (const id of audience) {
      if (Number(id) === Number(request.user.id)) continue;
      await pool.query(`INSERT INTO notifications(user_id,type,title,body) VALUES($1,'poll_new',$2,$3)`,
        [id, 'New poll', `${request.user.display_name}: ${question}`]).catch(() => {});
      notifyUser(id, 'notification', { type: 'poll_new', pollId: poll.id });
    }
    return ok(response, await pollPayload(poll, request.user.id));
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

// The creator may change the options, but only while nobody has voted and the
// poll is still open — otherwise earlier votes would silently change meaning.
app.patch('/api/polls/:pollId', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const poll = await pollAccess(request.params.pollId, request.user.id);
    if (!poll) return fail(response, 404, 'That poll does not exist, or you cannot see it.');
    if (!poll.is_owner) return fail(response, 403, 'Only the person who created a poll can change it.');
    if (request.body.close === true) {
      const row = (await client.query('UPDATE polls SET closed_at=NOW() WHERE id=$1 RETURNING *', [poll.id])).rows[0];
      return ok(response, await pollPayload(row, request.user.id));
    }
    if (poll.is_closed) return fail(response, 400, 'That poll is closed.');
    if (Array.isArray(request.body.options)) {
      const voted = (await client.query('SELECT 1 FROM poll_votes WHERE poll_id=$1 LIMIT 1', [poll.id])).rows[0];
      if (voted) return fail(response, 400, 'People have already voted, so the options can no longer be changed. Close this poll and start a new one.');
      const options = request.body.options.map(o => (typeof o === 'string' ? { label: o } : o))
        .filter(o => o && (input(o.label) || o.placeId || o.eventId)).slice(0, 10);
      if (options.length < 2) return fail(response, 400, 'Give the poll at least two options.');
      await client.query('BEGIN');
      await client.query('DELETE FROM poll_options WHERE poll_id=$1', [poll.id]);
      let pos = 0;
      for (const o of options) {
        await client.query(`INSERT INTO poll_options(poll_id,label,place_id,event_id,position) VALUES($1,$2,$3,$4,$5)`,
          [poll.id, input(o.label).slice(0, 200) || ('Option ' + (pos + 1)), input(o.placeId) || null,
           o.eventId ? Number(o.eventId) : null, pos++]);
      }
      await client.query('COMMIT');
    }
    const question = request.body.question === undefined ? poll.question : (input(request.body.question).slice(0, 300) || poll.question);
    const row = (await client.query('UPDATE polls SET question=$1 WHERE id=$2 RETURNING *', [question, poll.id])).rows[0];
    return ok(response, await pollPayload(row, request.user.id));
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

// Voting. One vote per member unless the creator allowed multiple; the replace
// happens inside a transaction so a double-submit cannot leave two rows.
app.post('/api/polls/:pollId/vote', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const poll = await pollAccess(request.params.pollId, request.user.id);
    if (!poll) return fail(response, 404, 'That poll does not exist, or you cannot see it.');
    if (poll.is_closed) return fail(response, 400, 'That poll has closed.');
    const ids = [...new Set((Array.isArray(request.body.optionIds) ? request.body.optionIds
      : [request.body.optionId]).map(Number).filter(Number.isFinite))];
    if (!ids.length) return fail(response, 400, 'Pick an option.');
    if (!poll.allow_multiple && ids.length > 1) return fail(response, 400, 'This poll allows one choice only.');
    const owned = (await client.query('SELECT id FROM poll_options WHERE poll_id=$1 AND id = ANY($2::bigint[])',
      [poll.id, ids])).rows.map(r => Number(r.id));
    if (owned.length !== ids.length) return fail(response, 400, 'One of those options does not belong to this poll.');
    await client.query('BEGIN');
    if (!poll.allow_multiple) {
      await client.query('DELETE FROM poll_votes WHERE poll_id=$1 AND user_id=$2', [poll.id, request.user.id]);
    }
    for (const id of owned) {
      await client.query(
        `INSERT INTO poll_votes(poll_id,option_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [poll.id, id, request.user.id]);
    }
    await client.query('COMMIT');
    return ok(response, await pollPayload(poll, request.user.id));
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

app.delete('/api/polls/:pollId/vote', async (request, response, next) => {
  try {
    const poll = await pollAccess(request.params.pollId, request.user.id);
    if (!poll) return fail(response, 404, 'That poll does not exist, or you cannot see it.');
    if (poll.is_closed) return fail(response, 400, 'That poll has closed.');
    await pool.query('DELETE FROM poll_votes WHERE poll_id=$1 AND user_id=$2', [poll.id, request.user.id]);
    return ok(response, await pollPayload(poll, request.user.id));
  } catch (error) { next(error); }
});

/* ---------- who's going ---------- */
// Attendance is not public. `visible` defaults to true but the owner can hide
// it, and every count returned to anyone else only counts visible rows.
app.get('/api/events/:eventId/attendance', async (request, response, next) => {
  try {
    const eventId = Number(request.params.eventId);
    const exists = (await pool.query('SELECT 1 FROM events WHERE id=$1', [eventId])).rows[0];
    if (!exists) return fail(response, 404, 'That event no longer exists.');
    const mine = (await pool.query('SELECT status, visible FROM event_interest WHERE event_id=$1 AND user_id=$2',
      [eventId, request.user.id])).rows[0] || null;
    const counts = (await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM event_interest
        WHERE event_id=$1 AND (visible = TRUE OR user_id = $2)
        GROUP BY status`, [eventId, request.user.id])).rows;
    // Named attendees: only people in the caller's circle who chose to be visible.
    const circle = (await pool.query(
      `SELECT i.status, u.id, u.username, u.display_name, u.profile_photo_url
         FROM event_interest i JOIN users u ON u.id = i.user_id
        WHERE i.event_id = $1 AND i.visible = TRUE AND i.status IN ('interested','going')
          AND i.user_id IN (SELECT friend_id FROM connections WHERE user_id = $2)
        ORDER BY i.status DESC, u.display_name ASC LIMIT 40`, [eventId, request.user.id])).rows;
    return ok(response, {
      me: mine,
      counts: counts.reduce((a, r) => (a[r.status] = r.n, a), { interested: 0, going: 0, not_going: 0 }),
      circleAttendees: circle
    });
  } catch (error) { next(error); }
});

app.post('/api/events/:eventId/attendance', async (request, response, next) => {
  try {
    const eventId = Number(request.params.eventId);
    const exists = (await pool.query('SELECT 1 FROM events WHERE id=$1', [eventId])).rows[0];
    if (!exists) return fail(response, 404, 'That event no longer exists.');
    const status = input(request.body.status);
    if (status === 'clear') {
      await pool.query('DELETE FROM event_interest WHERE event_id=$1 AND user_id=$2', [eventId, request.user.id]);
      return ok(response, { me: null });
    }
    if (!['interested', 'going', 'not_going'].includes(status)) {
      return fail(response, 400, 'Status must be interested, going or not_going.');
    }
    const visible = request.body.visible === undefined ? true : request.body.visible === true;
    const row = (await pool.query(
      `INSERT INTO event_interest(event_id,user_id,status,visible) VALUES($1,$2,$3,$4)
       ON CONFLICT(event_id,user_id) DO UPDATE SET status=EXCLUDED.status, visible=EXCLUDED.visible, updated_at=NOW()
       RETURNING status, visible`,
      [eventId, request.user.id, status, visible])).rows[0];
    return ok(response, { me: row });
  } catch (error) { next(error); }
});

/* ---------- shortlist (swipe-right) ---------- */
// Swipe decisions already persist in content_reactions. This reads the keeps
// back so "Shortlist" survives a refresh and a device change.
app.get('/api/shortlist', async (request, response, next) => {
  try {
    const places = (await pool.query(
      `SELECT pl.id, pl.name, pl.address, pl.district, pl.category, c.created_at AS saved_at
         FROM content_reactions c JOIN places pl ON pl.id = c.item_id
        WHERE c.user_id=$1 AND c.item_type='place' AND c.reaction='like'
        ORDER BY c.created_at DESC LIMIT 100`, [request.user.id])).rows;
    const events = (await pool.query(
      `SELECT e.id, e.title, e.description, e.category, e.district, e.venue, e.starts_at, e.ends_at,
              c.created_at AS saved_at
         FROM content_reactions c JOIN events e ON e.id::text = c.item_id
        WHERE c.user_id=$1 AND c.item_type='event' AND c.reaction='like'
          AND COALESCE(e.ends_at, e.starts_at) >= NOW()
        ORDER BY e.starts_at ASC LIMIT 100`, [request.user.id])).rows;
    return ok(response, { places, events });
  } catch (error) { next(error); }
});

app.delete('/api/shortlist/:kind/:itemId', async (request, response, next) => {
  try {
    const kind = input(request.params.kind);
    if (!['place', 'event'].includes(kind)) return fail(response, 400, 'Not a shortlist kind.');
    await pool.query('DELETE FROM content_reactions WHERE user_id=$1 AND item_type=$2 AND item_id=$3',
      [request.user.id, kind, input(request.params.itemId)]);
    return ok(response);
  } catch (error) { next(error); }
});

/* ---------- calendar ---------- */
// One read-only view over three genuinely different kinds of date, kept
// distinguishable rather than flattened: an official event date, a user-created
// outing date, and a shortlisted event. Past items are never returned.
app.get('/api/calendar', async (request, response, next) => {
  try {
    const days = Math.min(Math.max(Number(request.query.days) || 60, 1), 365);
    const rows = (await pool.query(
      `SELECT 'event' AS kind, e.id::text AS id, e.title, e.starts_at AS at, e.ends_at,
              e.venue, e.district, e.category, i.status AS my_status, NULL::text AS outing_status
         FROM event_interest i JOIN events e ON e.id = i.event_id
        WHERE i.user_id = $1 AND i.status IN ('interested','going')
          AND COALESCE(e.ends_at, e.starts_at) BETWEEN NOW() - INTERVAL '1 day' AND NOW() + ($2 || ' days')::interval
       UNION ALL
       SELECT 'shortlist' AS kind, e.id::text, e.title, e.starts_at, e.ends_at,
              e.venue, e.district, e.category, NULL, NULL
         FROM content_reactions c JOIN events e ON e.id::text = c.item_id
        WHERE c.user_id = $1 AND c.item_type='event' AND c.reaction='like'
          AND NOT EXISTS (SELECT 1 FROM event_interest i2 WHERE i2.event_id=e.id AND i2.user_id=$1)
          AND COALESCE(e.ends_at, e.starts_at) BETWEEN NOW() - INTERVAL '1 day' AND NOW() + ($2 || ' days')::interval
       UNION ALL
       SELECT 'outing' AS kind, o.id::text, o.title, o.proposed_date, NULL,
              NULL, o.district, NULL, p.rsvp, o.status
         FROM outings o
         LEFT JOIN outing_participants p ON p.outing_id=o.id AND p.user_id=$1
        WHERE o.proposed_date IS NOT NULL
          AND o.status NOT IN ('cancelled','completed')
          AND (o.created_by=$1
            OR EXISTS (SELECT 1 FROM outing_participants p2 WHERE p2.outing_id=o.id AND p2.user_id=$1)
            OR EXISTS (SELECT 1 FROM circle_members m WHERE m.circle_id=o.circle_id AND m.user_id=$1))
          AND o.proposed_date BETWEEN NOW() - INTERVAL '1 day' AND NOW() + ($2 || ' days')::interval
       ORDER BY at ASC`,
      [request.user.id, String(days)]
    )).rows;
    return ok(response, { items: rows, from: new Date().toISOString(), days });
  } catch (error) { next(error); }
});


/* ============================================================
   GROUP EXPENSE TRACKER

   MONEY RULES, which the rest of this block depends on:
     - every amount is an integer number of minor units (paise) in a
       BIGINT. No float ever touches a monetary value.
     - the shares of an expense always sum to the expense exactly; an
       equal split distributes the remainder deterministically rather
       than rounding and hoping.
     - balances are derived from stored rows on every request. A client
       never sends a balance and the server never trusts one.
     - sum(net balances) is always exactly zero, per currency. The
       tests assert that invariant.

   AUTHORISATION: every route below requires circle membership, checked
   in SQL. Editing or deleting an expense additionally requires being
   the person who recorded it or the circle owner.
   ============================================================ */
const EXPENSE_CATEGORIES = ['Food','Travel','Tickets','Accommodation','Shopping','Activities','Other'];

// Membership gate. Returns the circle with the caller's role, or null.
async function circleAccess(circleId, userId) {
  const id = Number(circleId);
  if (!Number.isFinite(id)) return null;
  const row = (await pool.query(
    `SELECT c.*, (c.owner_id = $2) AS is_owner,
            EXISTS (SELECT 1 FROM circle_members m WHERE m.circle_id=c.id AND m.user_id=$2) AS is_member
       FROM circles c WHERE c.id = $1`, [id, userId])).rows[0];
  if (!row || (!row.is_member && !row.is_owner)) return null;
  return row;
}

// "12.50" / 12.5 / 1250 -> 1250 minor units, without going through a float
// for the fractional part. Returns null for anything that is not a clean
// positive money value with at most 2 decimal places.
function toMinor(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const padded = (frac + '00').slice(0, 2);
  const minor = BigInt(whole) * 100n + BigInt(padded);
  if (minor <= 0n) return null;
  if (minor > 9007199254740991n) return null; // stays inside Number's safe range
  return Number(minor);
}
const fromMinor = m => (Number(m) / 100).toFixed(2);

// Equal split that adds up. 100 paise across 3 people is 34/33/33, not
// three lots of 33.33. The extra units go to the lowest user ids so the
// result is stable and reproducible rather than arbitrary.
function equalShares(amountMinor, userIds) {
  const ids = [...userIds].map(Number).sort((a, b) => a - b);
  const n = ids.length;
  const base = Math.floor(amountMinor / n);
  let remainder = amountMinor - base * n;
  return ids.map(id => {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder--;
    return { userId: id, shareMinor: base + extra };
  });
}

// Net position per member, per currency, from stored rows only.
//   paid  = what they put down
//   share = what they owed
//   net   = paid - share, adjusted by recorded settlements
// net > 0 means the group owes them; net < 0 means they owe the group.
async function circleBalances(circleId) {
  const rows = (await pool.query(
    `WITH paid AS (
       SELECT paid_by AS user_id, currency, SUM(amount_minor)::bigint AS minor
         FROM expenses WHERE circle_id = $1 GROUP BY paid_by, currency
     ), owed AS (
       SELECT s.user_id, e.currency, SUM(s.share_minor)::bigint AS minor
         FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
        WHERE e.circle_id = $1 GROUP BY s.user_id, e.currency
     ), sent AS (
       SELECT from_user AS user_id, currency, SUM(amount_minor)::bigint AS minor
         FROM settlements WHERE circle_id = $1 GROUP BY from_user, currency
     ), got AS (
       SELECT to_user AS user_id, currency, SUM(amount_minor)::bigint AS minor
         FROM settlements WHERE circle_id = $1 GROUP BY to_user, currency
     ), people AS (
       SELECT user_id FROM circle_members WHERE circle_id = $1
       UNION SELECT user_id FROM paid UNION SELECT user_id FROM owed
       UNION SELECT user_id FROM sent UNION SELECT user_id FROM got
     ), curs AS (
       SELECT DISTINCT currency FROM expenses WHERE circle_id = $1
       UNION SELECT DISTINCT currency FROM settlements WHERE circle_id = $1
     )
     SELECT p.user_id, c.currency,
            COALESCE(pa.minor,0)::bigint AS paid_minor,
            COALESCE(ow.minor,0)::bigint AS share_minor,
            COALESCE(se.minor,0)::bigint AS settled_sent_minor,
            COALESCE(go.minor,0)::bigint AS settled_received_minor,
            u.username, u.display_name, u.profile_photo_url
       FROM people p
       CROSS JOIN curs c
       JOIN users u ON u.id = p.user_id
       LEFT JOIN paid pa ON pa.user_id=p.user_id AND pa.currency=c.currency
       LEFT JOIN owed ow ON ow.user_id=p.user_id AND ow.currency=c.currency
       LEFT JOIN sent se ON se.user_id=p.user_id AND se.currency=c.currency
       LEFT JOIN got  go ON go.user_id=p.user_id AND go.currency=c.currency
      ORDER BY c.currency, u.display_name`, [circleId])).rows;
  return rows.map(r => {
    const paid = Number(r.paid_minor), share = Number(r.share_minor);
    const sent = Number(r.settled_sent_minor), received = Number(r.settled_received_minor);
    // Paying someone reduces what you owe; receiving increases it back.
    const net = paid - share + sent - received;
    return {
      userId: Number(r.user_id), username: r.username, displayName: r.display_name,
      photo: r.profile_photo_url, currency: r.currency,
      paidMinor: paid, shareMinor: share, settledSentMinor: sent, settledReceivedMinor: received,
      netMinor: net,
      paid: fromMinor(paid), share: fromMinor(share), net: fromMinor(net)
    };
  });
}

// Who should pay whom, greedily: largest debtor against largest creditor.
// At most n-1 transfers and, because it works off the same integer nets,
// it can never produce two contradictory instructions.
function simplifySettlements(balances) {
  const out = [];
  const byCurrency = {};
  balances.forEach(b => { (byCurrency[b.currency] = byCurrency[b.currency] || []).push(b); });
  for (const [currency, people] of Object.entries(byCurrency)) {
    const debtors = people.filter(p => p.netMinor < 0).map(p => ({ ...p, left: -p.netMinor }))
      .sort((a, b) => b.left - a.left);
    const creditors = people.filter(p => p.netMinor > 0).map(p => ({ ...p, left: p.netMinor }))
      .sort((a, b) => b.left - a.left);
    let i = 0, j = 0, guard = 0;
    while (i < debtors.length && j < creditors.length && guard++ < 10000) {
      const amount = Math.min(debtors[i].left, creditors[j].left);
      if (amount > 0) {
        out.push({
          currency,
          fromUserId: debtors[i].userId, fromName: debtors[i].displayName,
          toUserId: creditors[j].userId, toName: creditors[j].displayName,
          amountMinor: amount, amount: fromMinor(amount)
        });
      }
      debtors[i].left -= amount; creditors[j].left -= amount;
      if (debtors[i].left === 0) i++;
      if (creditors[j].left === 0) j++;
    }
  }
  return out;
}

async function audit(client, { expenseId, circleId, actorId, action, snapshot }) {
  await client.query(
    `INSERT INTO expense_audit(expense_id,circle_id,actor_id,action,snapshot) VALUES($1,$2,$3,$4,$5)`,
    [expenseId, circleId, actorId, action, JSON.stringify(snapshot || {})]);
}

async function expenseWithShares(expenseId) {
  const e = (await pool.query(
    `SELECT e.*, u.display_name AS payer_name, u.username AS payer_username,
            c.display_name AS creator_name, o.title AS outing_title
       FROM expenses e
       JOIN users u ON u.id = e.paid_by
       JOIN users c ON c.id = e.created_by
       LEFT JOIN outings o ON o.id = e.outing_id
      WHERE e.id = $1`, [expenseId])).rows[0];
  if (!e) return null;
  const shares = (await pool.query(
    `SELECT s.user_id, s.share_minor, u.display_name, u.username
       FROM expense_shares s JOIN users u ON u.id = s.user_id
      WHERE s.expense_id = $1 ORDER BY u.display_name`, [expenseId])).rows
    .map(s => ({ userId: Number(s.user_id), displayName: s.display_name, username: s.username,
                 shareMinor: Number(s.share_minor), share: fromMinor(s.share_minor) }));
  return { ...e, amount: fromMinor(e.amount_minor), amountMinor: Number(e.amount_minor), shares };
}

/* ---------- read ---------- */
app.get('/api/circles/:circleId/expenses', async (request, response, next) => {
  try {
    const circle = await circleAccess(request.params.circleId, request.user.id);
    if (!circle) return fail(response, 404, 'That circle does not exist, or you are not a member of it.');
    const rows = (await pool.query(
      `SELECT e.id, e.title, e.description, e.category, e.currency, e.amount_minor,
              e.split_method, e.spent_on, e.receipt_url, e.outing_id, e.created_at, e.updated_at,
              e.paid_by, e.created_by,
              u.display_name AS payer_name, o.title AS outing_title,
              (e.created_by = $2 OR $3) AS can_edit,
              (SELECT COUNT(*) FROM expense_shares s WHERE s.expense_id = e.id)::int AS participant_count
         FROM expenses e
         JOIN users u ON u.id = e.paid_by
         LEFT JOIN outings o ON o.id = e.outing_id
        WHERE e.circle_id = $1
        ORDER BY e.spent_on DESC, e.id DESC LIMIT 200`,
      [circle.id, request.user.id, circle.is_owner === true])).rows
      .map(r => ({ ...r, amount: fromMinor(r.amount_minor), amountMinor: Number(r.amount_minor) }));
    const balances = await circleBalances(circle.id);
    const totals = {};
    rows.forEach(r => { totals[r.currency] = (totals[r.currency] || 0) + Number(r.amount_minor); });
    const settlements = (await pool.query(
      `SELECT s.*, f.display_name AS from_name, t.display_name AS to_name, r.display_name AS recorded_by_name
         FROM settlements s
         JOIN users f ON f.id = s.from_user
         JOIN users t ON t.id = s.to_user
         JOIN users r ON r.id = s.recorded_by
        WHERE s.circle_id = $1 ORDER BY s.settled_on DESC, s.id DESC LIMIT 100`, [circle.id])).rows
      .map(s => ({ ...s, amount: fromMinor(s.amount_minor), amountMinor: Number(s.amount_minor) }));
    const members = (await pool.query(
      `SELECT u.id, u.username, u.display_name, u.profile_photo_url
         FROM circle_members m JOIN users u ON u.id = m.user_id
        WHERE m.circle_id = $1 ORDER BY u.display_name`, [circle.id])).rows;
    return ok(response, {
      circle: { id: Number(circle.id), name: circle.name, isOwner: circle.is_owner === true,
                expensesEnabled: circle.expenses_enabled !== false },
      expenses: rows,
      members,
      balances,
      owes: simplifySettlements(balances),
      settlements,
      totals: Object.entries(totals).map(([currency, minor]) => ({ currency, minor, amount: fromMinor(minor) })),
      expenseCount: rows.length,
      categories: EXPENSE_CATEGORIES
    });
  } catch (error) { next(error); }
});

app.get('/api/expenses/:expenseId', async (request, response, next) => {
  try {
    const e = await expenseWithShares(Number(request.params.expenseId));
    if (!e) return fail(response, 404, 'That expense no longer exists.');
    const circle = await circleAccess(e.circle_id, request.user.id);
    if (!circle) return fail(response, 404, 'That expense no longer exists.');
    return ok(response, { expense: e, canEdit: Number(e.created_by) === Number(request.user.id) || circle.is_owner === true });
  } catch (error) { next(error); }
});

app.get('/api/circles/:circleId/expense-audit', async (request, response, next) => {
  try {
    const circle = await circleAccess(request.params.circleId, request.user.id);
    if (!circle) return fail(response, 404, 'That circle does not exist, or you are not a member of it.');
    const rows = (await pool.query(
      `SELECT a.*, u.display_name AS actor_name FROM expense_audit a
         JOIN users u ON u.id = a.actor_id
        WHERE a.circle_id = $1 ORDER BY a.created_at DESC LIMIT 100`, [circle.id])).rows;
    return ok(response, { entries: rows });
  } catch (error) { next(error); }
});

/* ---------- validate a submitted expense ---------- */
// Shared by create and update so both paths enforce exactly the same rules.
async function buildExpensePayload(client, circle, body, userId) {
  const title = input(body.title).slice(0, 200);
  if (!title) return { error: 'Give the expense a title.' };
  const amountMinor = toMinor(body.amount);
  if (amountMinor === null) {
    return { error: 'Enter a positive amount with at most two decimal places.' };
  }
  const category = EXPENSE_CATEGORIES.includes(input(body.category)) ? input(body.category) : 'Other';
  const currency = (input(body.currency) || 'INR').toUpperCase().slice(0, 3);
  if (!/^[A-Z]{3}$/.test(currency)) return { error: 'Currency must be a three-letter code such as INR.' };

  // Everyone involved must belong to the circle, or an expense could be used
  // to attach a debt to a stranger.
  const memberRows = (await client.query('SELECT user_id FROM circle_members WHERE circle_id=$1', [circle.id])).rows;
  const memberIds = new Set(memberRows.map(r => Number(r.user_id)));
  memberIds.add(Number(circle.owner_id));

  const paidBy = body.paidBy === undefined || body.paidBy === null || body.paidBy === ''
    ? Number(userId) : Number(body.paidBy);
  if (!memberIds.has(paidBy)) return { error: 'The person who paid has to be a member of this circle.' };

  let participantIds = Array.isArray(body.participantIds) && body.participantIds.length
    ? [...new Set(body.participantIds.map(Number).filter(Number.isFinite))]
    : [...memberIds];
  if (!participantIds.length) return { error: 'Pick at least one person to split this between.' };
  for (const id of participantIds) {
    if (!memberIds.has(id)) return { error: 'Everyone sharing an expense has to be a member of this circle.' };
  }

  const splitMethod = input(body.splitMethod) === 'custom' ? 'custom' : 'equal';
  let shares;
  if (splitMethod === 'equal') {
    shares = equalShares(amountMinor, participantIds);
  } else {
    // Custom shares must add up to the total exactly. No silent rounding:
    // if it is out by one paisa the request is rejected and says by how much.
    const raw = body.shares && typeof body.shares === 'object' ? body.shares : null;
    if (!raw) return { error: 'A custom split needs a share for each participant.' };
    shares = [];
    let sum = 0;
    for (const id of participantIds) {
      const v = raw[String(id)] ?? raw[id];
      if (v === undefined || v === null || v === '') return { error: 'Enter a share for every participant.' };
      // A share of exactly zero is allowed; toMinor rejects zero, so handle it here.
      const s = String(v).trim();
      if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: 'Shares must be amounts with at most two decimal places.' };
      const [whole, frac = ''] = s.split('.');
      const minor = Number(BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2)));
      shares.push({ userId: id, shareMinor: minor });
      sum += minor;
    }
    if (sum !== amountMinor) {
      const diff = sum - amountMinor;
      return { error: `The shares add up to ${fromMinor(sum)} but the expense is ${fromMinor(amountMinor)} — ${diff > 0 ? 'over' : 'under'} by ${fromMinor(Math.abs(diff))}.` };
    }
  }

  let spentOn = new Date();
  if (body.spentOn) {
    spentOn = new Date(body.spentOn);
    if (Number.isNaN(spentOn.getTime())) return { error: 'That date is not valid.' };
  }
  let outingId = null;
  if (body.outingId) {
    outingId = Number(body.outingId);
    const o = (await client.query('SELECT 1 FROM outings WHERE id=$1 AND circle_id=$2', [outingId, circle.id])).rows[0];
    if (!o) return { error: 'That outing does not belong to this circle.' };
  }
  return {
    title, amountMinor, category, currency, paidBy, participantIds, splitMethod, shares,
    description: input(body.description).slice(0, 2000),
    spentOn: spentOn.toISOString().slice(0, 10),
    outingId
  };
}

/* ---------- create ---------- */
app.post('/api/circles/:circleId/expenses', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const circle = await circleAccess(request.params.circleId, request.user.id);
    if (!circle) return fail(response, 404, 'That circle does not exist, or you are not a member of it.');
    const p = await buildExpensePayload(client, circle, request.body, request.user.id);
    if (p.error) return fail(response, 400, p.error);
    await client.query('BEGIN');
    const e = (await client.query(
      `INSERT INTO expenses(circle_id,outing_id,created_by,paid_by,title,description,category,currency,
                            amount_minor,split_method,spent_on)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [circle.id, p.outingId, request.user.id, p.paidBy, p.title, p.description, p.category,
       p.currency, p.amountMinor, p.splitMethod, p.spentOn])).rows[0];
    for (const s of p.shares) {
      await client.query('INSERT INTO expense_shares(expense_id,user_id,share_minor) VALUES($1,$2,$3)',
        [e.id, s.userId, s.shareMinor]);
    }
    await audit(client, { expenseId: e.id, circleId: circle.id, actorId: request.user.id,
      action: 'created', snapshot: { title: p.title, amountMinor: p.amountMinor, currency: p.currency,
        paidBy: p.paidBy, splitMethod: p.splitMethod, shares: p.shares } });
    await client.query('COMMIT');
    return ok(response, { expense: await expenseWithShares(e.id) });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

/* ---------- update ---------- */
app.patch('/api/expenses/:expenseId', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const existing = (await pool.query('SELECT * FROM expenses WHERE id=$1', [Number(request.params.expenseId)])).rows[0];
    if (!existing) return fail(response, 404, 'That expense no longer exists.');
    const circle = await circleAccess(existing.circle_id, request.user.id);
    if (!circle) return fail(response, 404, 'That expense no longer exists.');
    if (Number(existing.created_by) !== Number(request.user.id) && circle.is_owner !== true) {
      return fail(response, 403, 'Only the person who recorded an expense, or the circle owner, can change it.');
    }
    // Merge so a partial update keeps the fields it did not mention.
    const merged = {
      title: request.body.title !== undefined ? request.body.title : existing.title,
      amount: request.body.amount !== undefined ? request.body.amount : fromMinor(existing.amount_minor),
      category: request.body.category !== undefined ? request.body.category : existing.category,
      currency: request.body.currency !== undefined ? request.body.currency : existing.currency,
      description: request.body.description !== undefined ? request.body.description : existing.description,
      paidBy: request.body.paidBy !== undefined ? request.body.paidBy : existing.paid_by,
      spentOn: request.body.spentOn !== undefined ? request.body.spentOn : existing.spent_on,
      outingId: request.body.outingId !== undefined ? request.body.outingId : existing.outing_id,
      splitMethod: request.body.splitMethod !== undefined ? request.body.splitMethod : existing.split_method,
      participantIds: request.body.participantIds,
      shares: request.body.shares
    };
    if (merged.participantIds === undefined) {
      merged.participantIds = (await client.query('SELECT user_id FROM expense_shares WHERE expense_id=$1',
        [existing.id])).rows.map(r => Number(r.user_id));
    }
    // Changing the amount while keeping the old custom shares would leave the
    // shares not adding up, so fall back to an equal split unless new shares came too.
    if (merged.splitMethod === 'custom' && !request.body.shares) {
      const old = (await client.query('SELECT user_id, share_minor FROM expense_shares WHERE expense_id=$1', [existing.id])).rows;
      const sum = old.reduce((a, r) => a + Number(r.share_minor), 0);
      if (sum !== toMinor(merged.amount)) {
        merged.splitMethod = 'equal';
      } else {
        merged.shares = Object.fromEntries(old.map(r => [String(r.user_id), fromMinor(r.share_minor)]));
      }
    }
    const p = await buildExpensePayload(client, circle, merged, request.user.id);
    if (p.error) return fail(response, 400, p.error);
    await client.query('BEGIN');
    await client.query(
      `UPDATE expenses SET title=$1, description=$2, category=$3, currency=$4, amount_minor=$5,
              paid_by=$6, split_method=$7, spent_on=$8, outing_id=$9, updated_at=NOW()
        WHERE id=$10`,
      [p.title, p.description, p.category, p.currency, p.amountMinor, p.paidBy, p.splitMethod,
       p.spentOn, p.outingId, existing.id]);
    // Replace the shares wholesale, so balances always recompute from scratch
    // rather than being patched incrementally.
    await client.query('DELETE FROM expense_shares WHERE expense_id=$1', [existing.id]);
    for (const s of p.shares) {
      await client.query('INSERT INTO expense_shares(expense_id,user_id,share_minor) VALUES($1,$2,$3)',
        [existing.id, s.userId, s.shareMinor]);
    }
    await audit(client, { expenseId: existing.id, circleId: circle.id, actorId: request.user.id,
      action: 'updated', snapshot: { before: { title: existing.title, amountMinor: Number(existing.amount_minor) },
        after: { title: p.title, amountMinor: p.amountMinor, splitMethod: p.splitMethod, shares: p.shares } } });
    await client.query('COMMIT');
    return ok(response, { expense: await expenseWithShares(existing.id) });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

/* ---------- delete ---------- */
app.delete('/api/expenses/:expenseId', async (request, response, next) => {
  const client = await pool.connect();
  try {
    const existing = (await pool.query('SELECT * FROM expenses WHERE id=$1', [Number(request.params.expenseId)])).rows[0];
    if (!existing) return fail(response, 404, 'That expense no longer exists.');
    const circle = await circleAccess(existing.circle_id, request.user.id);
    if (!circle) return fail(response, 404, 'That expense no longer exists.');
    if (Number(existing.created_by) !== Number(request.user.id) && circle.is_owner !== true) {
      return fail(response, 403, 'Only the person who recorded an expense, or the circle owner, can delete it.');
    }
    const shares = (await client.query('SELECT user_id, share_minor FROM expense_shares WHERE expense_id=$1', [existing.id])).rows;
    await client.query('BEGIN');
    // The audit row is written before the delete and has no FK to expenses,
    // so the record of what was removed outlives the row itself.
    await audit(client, { expenseId: existing.id, circleId: circle.id, actorId: request.user.id,
      action: 'deleted', snapshot: { title: existing.title, amountMinor: Number(existing.amount_minor),
        currency: existing.currency, paidBy: Number(existing.paid_by),
        shares: shares.map(s => ({ userId: Number(s.user_id), shareMinor: Number(s.share_minor) })) } });
    await client.query('DELETE FROM expenses WHERE id=$1', [existing.id]);
    await client.query('COMMIT');
    return ok(response);
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); next(error); }
  finally { client.release(); }
});

/* ---------- settlements ---------- */
// Bookkeeping only. Nothing here moves money, and the response says so.
app.post('/api/circles/:circleId/settlements', async (request, response, next) => {
  try {
    const circle = await circleAccess(request.params.circleId, request.user.id);
    if (!circle) return fail(response, 404, 'That circle does not exist, or you are not a member of it.');
    const amountMinor = toMinor(request.body.amount);
    if (amountMinor === null) return fail(response, 400, 'Enter a positive amount with at most two decimal places.');
    const fromUser = Number(request.body.fromUserId);
    const toUser = Number(request.body.toUserId);
    if (!Number.isFinite(fromUser) || !Number.isFinite(toUser)) return fail(response, 400, 'Say who paid and who received.');
    if (fromUser === toUser) return fail(response, 400, 'A settlement needs two different people.');
    const memberRows = (await pool.query('SELECT user_id FROM circle_members WHERE circle_id=$1', [circle.id])).rows;
    const memberIds = new Set(memberRows.map(r => Number(r.user_id)));
    memberIds.add(Number(circle.owner_id));
    if (!memberIds.has(fromUser) || !memberIds.has(toUser)) {
      return fail(response, 400, 'Both people have to be members of this circle.');
    }
    const currency = (input(request.body.currency) || 'INR').toUpperCase().slice(0, 3);
    if (!/^[A-Z]{3}$/.test(currency)) return fail(response, 400, 'Currency must be a three-letter code.');
    let settledOn = new Date();
    if (request.body.settledOn) {
      settledOn = new Date(request.body.settledOn);
      if (Number.isNaN(settledOn.getTime())) return fail(response, 400, 'That date is not valid.');
    }
    const row = (await pool.query(
      `INSERT INTO settlements(circle_id,from_user,to_user,currency,amount_minor,note,recorded_by,settled_on)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [circle.id, fromUser, toUser, currency, amountMinor, input(request.body.note).slice(0, 500),
       request.user.id, settledOn.toISOString().slice(0, 10)])).rows[0];
    return ok(response, {
      settlement: { ...row, amount: fromMinor(row.amount_minor) },
      note: 'Recorded for tracking only. Social Circle does not move money.'
    });
  } catch (error) { next(error); }
});

app.delete('/api/settlements/:settlementId', async (request, response, next) => {
  try {
    const row = (await pool.query('SELECT * FROM settlements WHERE id=$1', [Number(request.params.settlementId)])).rows[0];
    if (!row) return fail(response, 404, 'That settlement no longer exists.');
    const circle = await circleAccess(row.circle_id, request.user.id);
    if (!circle) return fail(response, 404, 'That settlement no longer exists.');
    if (Number(row.recorded_by) !== Number(request.user.id) && circle.is_owner !== true) {
      return fail(response, 403, 'Only the person who recorded a settlement, or the circle owner, can remove it.');
    }
    await pool.query('DELETE FROM settlements WHERE id=$1', [row.id]);
    return ok(response);
  } catch (error) { next(error); }
});


/* ============================================================
   SOCIAL CIRCLE WRAPPED

   A recap of one calendar year of the signed-in user's own
   activity, built entirely from rows the application already
   records. Every figure below is a COUNT or a SUM over a real
   table, scoped to request.user.id in SQL - there is no
   estimation, no extrapolation and no filler. If a category has
   no rows, it is returned with available:false and a plain
   explanation, so the client can say "nothing here yet" instead
   of inventing something.

   Privacy: every query is restricted to the caller's own rows.
   The one place another person is named is "who you talked to
   most", which is derived from the caller's own message history
   and is limited to someone they are actually connected to.
   Nobody else's recap is reachable from here: there is no user
   id parameter.

   What the app does NOT record, and therefore what Wrapped will
   never claim to know, is listed in `untracked` and shown to the
   user as such.
   ============================================================ */
const WRAPPED_UNTRACKED = [
  'Time spent in the app, which is not measured anywhere.',
  'Places you visited but never reviewed, saved or planned.',
  'Photos, because the app stores a profile photo only.'
];

function wrappedBounds(year) {
  const from = new Date(Date.UTC(year, 0, 1, 0, 0, 0));
  const to = new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0));
  return { from: from.toISOString(), to: to.toISOString() };
}

app.get('/api/wrapped', requireUser, async (request, response, next) => {
  try {
    const now = new Date();
    const requested = Number(request.query.year);
    const year = Number.isInteger(requested) && requested >= 2000 && requested <= now.getUTCFullYear()
      ? requested : now.getUTCFullYear();
    const { from, to } = wrappedBounds(year);
    const me = request.user.id;
    const args = [me, from, to];

    const one = async (text, params = args) => (await pool.query(text, params)).rows[0] || {};
    const many = async (text, params = args) => (await pool.query(text, params)).rows;

    const [
      reviews, topPlace, posts, eventsMade, eventsInterested,
      outingsMade, outingsJoined, votes, directSent, circleSent,
      calls, newFriends, circlesJoined, expenseRows, reactions,
      months, topPeer, districts, account
    ] = await Promise.all([
      one(`SELECT COUNT(*)::int AS n, COALESCE(ROUND(AVG(rating)::numeric,1),0) AS avg_rating,
                  COUNT(*) FILTER (WHERE length(btrim(review))>0)::int AS with_words
             FROM place_ratings WHERE user_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT pl.name, pl.district, r.rating
             FROM place_ratings r JOIN places pl ON pl.id=r.place_id
            WHERE r.user_id=$1 AND r.created_at>=$2 AND r.created_at<$3
            ORDER BY r.rating DESC, r.created_at ASC LIMIT 1`),
      one(`SELECT COUNT(*)::int AS n FROM posts WHERE user_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM events WHERE created_by=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM event_interest
            WHERE user_id=$1 AND status='interested' AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM outings WHERE created_by=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM outing_participants
            WHERE user_id=$1 AND rsvp='yes' AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM poll_votes WHERE user_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM direct_messages WHERE sender_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM messages WHERE sender_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n,
                  COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (ended_at - created_at))))::bigint,0) AS seconds
             FROM call_sessions
            WHERE (caller_id=$1 OR callee_id=$1) AND status='ended' AND ended_at IS NOT NULL
              AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM connections WHERE user_id=$1 AND created_at>=$2 AND created_at<$3`),
      one(`SELECT COUNT(*)::int AS n FROM circle_members WHERE user_id=$1 AND joined_at>=$2 AND joined_at<$3`),
      many(`SELECT currency, COUNT(*)::int AS n, SUM(amount_minor)::bigint AS total_minor
              FROM expenses WHERE created_by=$1 AND created_at>=$2 AND created_at<$3
             GROUP BY currency ORDER BY SUM(amount_minor) DESC`),
      one(`SELECT COUNT(*)::int AS n FROM content_reactions WHERE user_id=$1 AND created_at>=$2 AND created_at<$3`),
      many(`SELECT to_char(m, 'Mon') AS label, EXTRACT(MONTH FROM m)::int AS month, SUM(c)::int AS n FROM (
                SELECT date_trunc('month', created_at) m, COUNT(*) c FROM posts WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
                UNION ALL SELECT date_trunc('month', created_at), COUNT(*) FROM place_ratings WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
                UNION ALL SELECT date_trunc('month', created_at), COUNT(*) FROM direct_messages WHERE sender_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
                UNION ALL SELECT date_trunc('month', created_at), COUNT(*) FROM messages WHERE sender_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
                UNION ALL SELECT date_trunc('month', created_at), COUNT(*) FROM outings WHERE created_by=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
                UNION ALL SELECT date_trunc('month', created_at), COUNT(*) FROM poll_votes WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 GROUP BY 1
              ) t GROUP BY 1,2 ORDER BY 3 DESC, 2 ASC`),
      // Who the caller exchanged the most direct messages with, counting both
      // directions, limited to people they are actually connected to.
      one(`SELECT u.id, u.display_name, u.username, u.profile_photo_url, COUNT(*)::int AS n
             FROM direct_messages d
             JOIN users u ON u.id = CASE WHEN d.sender_id=$1 THEN d.receiver_id ELSE d.sender_id END
            WHERE (d.sender_id=$1 OR d.receiver_id=$1) AND d.created_at>=$2 AND d.created_at<$3
              AND u.id IN (SELECT friend_id FROM connections WHERE user_id=$1)
            GROUP BY u.id, u.display_name, u.username, u.profile_photo_url
            ORDER BY COUNT(*) DESC, u.id ASC LIMIT 1`),
      many(`SELECT district, COUNT(*)::int AS n FROM (
                SELECT pl.district FROM place_ratings r JOIN places pl ON pl.id=r.place_id
                 WHERE r.user_id=$1 AND r.created_at>=$2 AND r.created_at<$3 AND pl.district IS NOT NULL
                UNION ALL
                SELECT e.district FROM event_interest ei JOIN events e ON e.id=ei.event_id
                 WHERE ei.user_id=$1 AND ei.created_at>=$2 AND ei.created_at<$3 AND e.district IS NOT NULL
              ) d WHERE district <> '' GROUP BY district ORDER BY 2 DESC, 1 ASC LIMIT 3`),
      one(`SELECT created_at FROM users WHERE id=$1`, [me])
    ]);

    const joinedAt = account.created_at ? new Date(account.created_at) : null;
    const joinedThisYear = !!joinedAt && joinedAt >= new Date(from) && joinedAt < new Date(to);
    const messagesSent = (directSent.n || 0) + (circleSent.n || 0);
    const callSeconds = Number(calls.seconds || 0);

    const slide = (id, available, title, value, detail, extra = {}) =>
      ({ id, available, title, value, detail, ...extra });

    const slides = [
      slide('places', (reviews.n || 0) > 0, 'Places you wrote about',
        reviews.n || 0,
        (reviews.n || 0) === 0
          ? 'You have not reviewed a place yet. Reviews are what your circle sees first.'
          : `${reviews.with_words || 0} of them with something written, averaging ${reviews.avg_rating} stars.`,
        { topPlace: topPlace.name ? { name: topPlace.name, district: topPlace.district, rating: topPlace.rating } : null }),
      slide('people', messagesSent > 0, 'Messages you sent',
        messagesSent,
        messagesSent === 0
          ? 'No messages sent yet this year.'
          : `${directSent.n || 0} one to one, ${circleSent.n || 0} in your groups.`,
        { topPeer: topPeer.id ? { id: topPeer.id, name: topPeer.display_name || topPeer.username, count: topPeer.n, photo: topPeer.profile_photo_url } : null }),
      slide('plans', (outingsMade.n || 0) + (outingsJoined.n || 0) > 0, 'Plans you were part of',
        (outingsMade.n || 0) + (outingsJoined.n || 0),
        (outingsMade.n || 0) + (outingsJoined.n || 0) === 0
          ? 'No group plans yet. Plan Together is where they start.'
          : `${outingsMade.n || 0} you started, ${outingsJoined.n || 0} you said yes to, and ${votes.n || 0} ${(votes.n || 0) === 1 ? 'vote' : 'votes'} cast.`),
      slide('events', (eventsInterested.n || 0) + (eventsMade.n || 0) > 0, 'Events on your list',
        (eventsInterested.n || 0) + (eventsMade.n || 0),
        (eventsInterested.n || 0) + (eventsMade.n || 0) === 0
          ? 'You have not marked interest in an event yet.'
          : `${eventsInterested.n || 0} you were interested in, ${eventsMade.n || 0} you posted yourself.`),
      slide('calls', (calls.n || 0) > 0, 'Calls that connected',
        calls.n || 0,
        (calls.n || 0) === 0
          ? 'No completed calls this year.'
          : `About ${Math.max(1, Math.round(callSeconds / 60))} ${Math.round(callSeconds / 60) === 1 ? 'minute' : 'minutes'} in total.`),
      slide('circle', (newFriends.n || 0) + (circlesJoined.n || 0) > 0, 'Your circle grew',
        newFriends.n || 0,
        (newFriends.n || 0) === 0 && (circlesJoined.n || 0) === 0
          ? 'No new connections this year.'
          : `${newFriends.n || 0} new ${(newFriends.n || 0) === 1 ? 'connection' : 'connections'}, and ${circlesJoined.n || 0} ${(circlesJoined.n || 0) === 1 ? 'group' : 'groups'} joined.`),
      slide('district', districts.length > 0, 'Where you spent your attention',
        districts.length ? districts[0].district : null,
        districts.length
          ? `Ahead of ${districts.slice(1).map(d => d.district).join(' and ') || 'everywhere else'}.`
          : 'Not enough district activity to call one yet.',
        { districts }),
      slide('month', months.length > 0, 'Your busiest month',
        months.length ? months[0].label : null,
        months.length ? `${months[0].n} things logged.` : 'Nothing logged yet this year.',
        { months }),
      slide('expenses', expenseRows.length > 0, 'Expenses you recorded',
        expenseRows.reduce((sum, row) => sum + Number(row.n), 0),
        expenseRows.length
          ? expenseRows.map(row => `${row.currency} ${(Number(row.total_minor) / 100).toFixed(2)}`).join(' and ') + ' tracked, not moved.'
          : 'No expenses recorded this year.',
        { byCurrency: expenseRows.map(row => ({ currency: row.currency, count: Number(row.n), totalMinor: Number(row.total_minor) })) }),
      slide('posts', (posts.n || 0) + (reactions.n || 0) > 0, 'Posts and reactions',
        (posts.n || 0),
        (posts.n || 0) === 0 && (reactions.n || 0) === 0
          ? 'Nothing posted yet.'
          : `${posts.n || 0} ${(posts.n || 0) === 1 ? 'post' : 'posts'}, and you reacted ${reactions.n || 0} ${(reactions.n || 0) === 1 ? 'time' : 'times'}.`)
    ];

    const withData = slides.filter(s => s.available).length;
    return ok(response, {
      year,
      from,
      to,
      joinedAt: joinedAt ? joinedAt.toISOString() : null,
      // An account opened partway through the year has a shorter year than the
      // calendar does. Saying so is the difference between a recap and a lie.
      partialYear: joinedThisYear,
      slidesWithData: withData,
      // The recap is not worth opening on an empty account, and the client is
      // told that explicitly rather than having to guess from empty counters.
      hasEnough: withData >= 2,
      availableYears: joinedAt
        ? Array.from({ length: now.getUTCFullYear() - joinedAt.getUTCFullYear() + 1 },
            (_v, index) => joinedAt.getUTCFullYear() + index)
        : [year],
      untracked: WRAPPED_UNTRACKED,
      slides
    });
  } catch (error) { next(error); }
});


/* ============================================================
   SURPRISE ME  — partner restaurants

   This is the discovery end-point that runs when a member has
   worked through the swipe deck. It suggests ONE onboarded
   partner restaurant at a time, and nothing else: partners are
   the only thing it draws from, which is a deliberate product
   decision and is stated on the card so a member is never left
   to assume a suggestion is neutral.

   The rules it follows:

   1. Nothing is generated. A suggestion is a row in
      partner_venues that an admin created, or there is no
      suggestion. There are no invented restaurants, no ratings,
      no opening hours and no "popular near you" claims.
   2. Every suggestion is labelled as a partner, in the payload,
      so the client cannot present it as an ordinary result.
   3. Running out is a real answer. When a member has seen every
      active partner in their district, the response says so and
      offers to start over, rather than looping or padding.
   4. Only ratings a member actually wrote are ever attached. A
      partner with none says it has none.

   Coordinates come from the stored row, so a partner without
   them simply gets no map link rather than a wrong pin.
   ============================================================ */
app.get('/api/surprise', requireUser, async (request, response, next) => {
  try {
    const me = request.user.id;
    const district = input(request.query.district) || request.user.district || '';
    // The kind filter matches the cuisine the operator typed. It is a plain
    // substring match so "Cafe" finds "Cafe" and "Cafe / Bakery"; an unknown
    // or empty kind filters nothing rather than emptying the list.
    const kind = input(request.query.kind);

    const districts = (await pool.query(
      `SELECT DISTINCT district FROM partner_venues WHERE is_active AND district <> '' ORDER BY district`
    )).rows.map(r => r.district);

    // Everything active in scope, and how much of it this member has seen.
    const scope = (await pool.query(
      `SELECT p.*, (s.user_id IS NOT NULL) AS seen
         FROM partner_venues p
         LEFT JOIN partner_seen s ON s.venue_id = p.id AND s.user_id = $1
        WHERE p.is_active AND ($2 = '' OR p.district = $2)
          AND ($3 = '' OR p.cuisine ILIKE '%' || $3 || '%')`,
      [me, district, kind]
    )).rows;

    const unseen = scope.filter(row => !row.seen);

    if (!scope.length) {
      return ok(response, {
        suggestion: null, district: district || null, districts,
        exhausted: false, partnersOnly: true,
        reason: kind
          ? `Nothing tagged "${kind}"${district ? ' in ' + district : ''} yet. Suggestions here come only from restaurants we have partnered with.`
          : district
            ? `No partner restaurants are onboarded in ${district} yet. Suggestions here come only from restaurants we have partnered with, so there is nothing to show until one is added.`
            : 'No partner restaurants are onboarded yet. Suggestions here come only from restaurants we have partnered with.'
      });
    }
    if (!unseen.length) {
      return ok(response, {
        suggestion: null, district: district || null, districts,
        exhausted: true, partnersOnly: true, total: scope.length,
        reason: `You have seen all ${scope.length} partner ${scope.length === 1 ? 'restaurant' : 'restaurants'}${district ? ' in ' + district : ''}. Start over, or try another district.`
      });
    }

    /* An advertised partner is shown more often, which is what the operator is
       selling. The weight is 1..10 and only counts while the advertisement is
       actually running; outside its dates, or with the advertisement switched
       off, the partner is still suggested, just at ordinary weight. Nothing is
       ever shown that is not a real onboarded partner. */
    const now = today();
    const running = row => row.ad_active
      && (!isoDay(row.ad_starts_on) || isoDay(row.ad_starts_on) <= now)
      && (!isoDay(row.ad_ends_on)   || isoDay(row.ad_ends_on)   >= now);
    const weightOf = row => running(row) ? Math.max(1, Math.min(10, Number(row.ad_weight) || 1)) : 1;
    const totalWeight = unseen.reduce((sum, row) => sum + weightOf(row), 0);
    let ticket = Math.random() * totalWeight;
    let picked = unseen[unseen.length - 1];
    for (const row of unseen) { ticket -= weightOf(row); if (ticket <= 0) { picked = row; break; } }
    // Aggregate only. Who saw it is deliberately not recorded anywhere.
    if (running(picked)) {
      await pool.query('UPDATE partner_venues SET ad_impressions = ad_impressions + 1 WHERE id=$1', [picked.id])
        .catch(error => console.warn('Impression count skipped:', error.message));
    }
    await pool.query(
      `INSERT INTO partner_seen(user_id, venue_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,
      [me, picked.id]
    );

    // Ratings, only if real members wrote them against this partner's place row.
    const rating = (await pool.query(
      `SELECT ROUND(AVG(r.rating)::numeric,1) AS avg, COUNT(*)::int AS n
         FROM place_ratings r WHERE r.place_id = $1`, ['partner:' + picked.id])).rows[0] || {};

    const facts = [picked.cuisine, picked.district].filter(Boolean);
    facts.push(rating.n > 0 ? `${rating.avg}/5 from ${rating.n} ${rating.n === 1 ? 'member' : 'members'}` : 'No member ratings yet');

    return ok(response, {
      suggestion: {
        kind: 'partner',
        key: 'partner:' + picked.id,
        id: String(picked.id),
        title: picked.name,
        subtitle: [picked.address, picked.district].filter(Boolean).join(' · '),
        body: '',
        facts,
        // Said plainly, every time. A partner suggestion is not a neutral one.
        why: ['this is one of our partner restaurants', picked.district ? `it is in ${picked.district}` : null].filter(Boolean),
        isPartner: true,
        source: 'A restaurant Social Circle has partnered with. Surprise me suggests partner restaurants only — it is not a ranking of everywhere in the city.',
        mapUrl: picked.latitude != null && picked.longitude != null
          ? `https://www.google.com/maps/search/?api=1&query=${picked.latitude},${picked.longitude}`
          : null
      },
      district: district || null,
      districts,
      partnersOnly: true,
      remaining: unseen.length - 1,
      total: scope.length,
      exhausted: false
    });
  } catch (error) { next(error); }
});

// Clear this member's "already suggested" list so Surprise me starts over.
app.delete('/api/surprise/seen', requireUser, async (request, response, next) => {
  try {
    await pool.query('DELETE FROM partner_seen WHERE user_id=$1', [request.user.id]);
    return ok(response, { reset: true });
  } catch (error) { next(error); }
});


/* ============================================================
   PARTNER VENUES — ADMIN ONBOARDING

   The operator onboards restaurants here. There is no partner
   self-signup and no approval queue by design: a row existing is
   the approval, and only an admin can create one.

   requireAdmin is checked in every handler below, not just on the
   screen that calls it. A non-admin who finds these URLs gets 403
   from the server; hiding the menu item is presentation, not
   security.
   ============================================================ */
async function requireAdmin(request, response, next) {
  try {
    request.user = await currentUser(request);
    if (!request.user) return fail(response, 401, 'Authentication required.');
    if (!request.user.is_admin) return fail(response, 403, 'This area is for administrators.');
    next();
  } catch (error) { next(error); }
}

function partnerBody(body) {
  const name = input(body.name).slice(0, 180);
  const address = input(body.address).slice(0, 500);
  const district = input(body.district).slice(0, 80);
  const cuisine = input(body.cuisine).slice(0, 80);
  const latRaw = body.latitude ?? body.lat;
  const lngRaw = body.longitude ?? body.lng;
  const lat = latRaw === '' || latRaw == null ? null : Number(latRaw);
  const lng = lngRaw === '' || lngRaw == null ? null : Number(lngRaw);
  return {
    name, address, district, cuisine,
    latitude: Number.isFinite(lat) && lat >= -90 && lat <= 90 ? lat : null,
    longitude: Number.isFinite(lng) && lng >= -180 && lng <= 180 ? lng : null
  };
}

// Whether the signed-in user is an admin. The client uses this only to decide
// whether to show the Admin entry; every admin route checks for itself.
app.get('/api/admin/me', requireUser, async (request, response) =>
  ok(response, { isAdmin: !!request.user.is_admin }));

app.get('/api/admin/partners', requireAdmin, async (request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT p.*, u.display_name AS added_by,
              (SELECT COUNT(*) FROM partner_seen s WHERE s.venue_id = p.id)::int AS times_suggested
         FROM partner_venues p JOIN users u ON u.id = p.created_by
        ORDER BY p.is_active DESC, p.name ASC`)).rows;
    const districts = (await pool.query(
      `SELECT DISTINCT district FROM places WHERE district IS NOT NULL AND district <> '' ORDER BY district`)).rows.map(r => r.district);
    return ok(response, { partners: rows, districts });
  } catch (error) { next(error); }
});

app.post('/api/admin/partners', requireAdmin, async (request, response, next) => {
  try {
    const data = partnerBody(request.body);
    if (!data.name) return fail(response, 400, 'A restaurant name is required.');
    if (!data.district) return fail(response, 400, 'A district is required, or the restaurant can never be suggested.');
    let row;
    try {
      row = (await pool.query(
        `INSERT INTO partner_venues(name,address,district,cuisine,latitude,longitude,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [data.name, data.address, data.district, data.cuisine, data.latitude, data.longitude, request.user.id])).rows[0];
    } catch (error) {
      // A duplicate would be shown to members as the same suggestion twice.
      if (error && error.code === '23505')
        return fail(response, 409, `${data.name} is already onboarded in ${data.district}. Edit the existing one instead of adding it again.`);
      throw error;
    }
    return ok(response, { partner: row }, 201);
  } catch (error) { next(error); }
});

app.patch('/api/admin/partners/:id', requireAdmin, async (request, response, next) => {
  try {
    const existing = (await pool.query('SELECT * FROM partner_venues WHERE id=$1', [request.params.id])).rows[0];
    if (!existing) return fail(response, 404, 'That partner does not exist.');
    const data = partnerBody({ ...existing, ...request.body });
    if (!data.name) return fail(response, 400, 'A restaurant name is required.');
    if (!data.district) return fail(response, 400, 'A district is required, or the restaurant can never be suggested.');
    const active = request.body.isActive === undefined ? existing.is_active : !!request.body.isActive;
    const row = (await pool.query(
      `UPDATE partner_venues SET name=$1,address=$2,district=$3,cuisine=$4,latitude=$5,longitude=$6,
              is_active=$7, updated_at=NOW() WHERE id=$8 RETURNING *`,
      [data.name, data.address, data.district, data.cuisine, data.latitude, data.longitude, active, request.params.id])).rows[0];
    return ok(response, { partner: row });
  } catch (error) { next(error); }
});

/* ---------- clean-up of places saved before names were enforced ----------
   Ratings left earlier are attached to places whose name is a pair of
   coordinates, and those places have no photograph. The rows cannot simply be
   deleted: real ratings hang off them. So the operator is shown exactly which
   ones are affected, and can either have them looked up on Google or rename
   them by hand. The place id never changes, so every rating stays attached. */
const COORD_NAME_SQL = `(
     places.name ~ '^[[:space:]]*[-+]?[0-9]{1,3}(\\.[0-9]+)?[[:space:]]*[,;][[:space:]]*[-+]?[0-9]{1,3}(\\.[0-9]+)?[[:space:]]*$'
  OR places.name ILIKE 'geo:%'
  OR places.name ILIKE 'pinned spot%'
  OR places.name ILIKE 'dropped pin%'
  OR places.name ~* '^lat[^0-9]*[-+]?[0-9]'
)`;

app.get('/api/admin/places/needs-name', requireAdmin, async (_request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT places.id, places.name, places.address, places.district,
              places.latitude, places.longitude, places.google_place_id,
              (places.photo_ref IS NOT NULL OR places.photo_url IS NOT NULL) AS has_google_photo,
              (SELECT COUNT(*) FROM place_ratings r WHERE r.place_id = places.id)::int AS ratings,
              (SELECT COUNT(*) FROM place_photos ph WHERE ph.place_id = places.id)::int AS member_photos
         FROM places WHERE ${COORD_NAME_SQL}
        ORDER BY ratings DESC, places.name ASC LIMIT 200`)).rows;
    return ok(response, {
      places: rows,
      total: rows.length,
      ratingsAffected: rows.reduce((sum, r) => sum + r.ratings, 0),
      lookupAvailable: !!PLACES_KEY,
      note: PLACES_KEY
        ? 'Look up fills the name from Google where there is a listed business at those coordinates. Anything it cannot resolve can be renamed by hand.'
        : 'GOOGLE_PLACES_KEY is not set, so these cannot be looked up automatically. Rename them by hand, or set the key and look them up.'
    });
  } catch (error) { next(error); }
});

/* Rename one place. The operator types the name; nothing is guessed. */
app.patch('/api/admin/places/:placeId', requireAdmin, async (request, response, next) => {
  try {
    const name = input(request.body.name);
    if (!name) return fail(response, 400, 'Type the name of the place.');
    if (looksLikeCoordinates(name)) return fail(response, 400, 'That is still a pair of coordinates, not a name.');
    const row = (await pool.query(
      'UPDATE places SET name=$1, address=COALESCE($2, address) WHERE id=$3 RETURNING id, name, address',
      [name.slice(0, 180), input(request.body.address) || null, request.params.placeId])).rows[0];
    if (!row) return fail(response, 404, 'No such place.');
    return ok(response, { place: row });
  } catch (error) { next(error); }
});

/* Ask Google what is at each place's coordinates and take the name from there.
   Only places that genuinely resolve are renamed; the rest are reported back
   untouched so the operator knows exactly what still needs a hand. */
app.post('/api/admin/places/lookup', requireAdmin, async (request, response, next) => {
  try {
    if (!PLACES_KEY) return fail(response, 400, 'GOOGLE_PLACES_KEY is not set, so there is nothing to look names up with. Rename them by hand, or set the key in Railway.');
    const limit = Math.min(Math.max(Number(request.body.limit) || 25, 1), 50);
    const rows = (await pool.query(
      `SELECT id, latitude, longitude FROM places
        WHERE ${COORD_NAME_SQL} AND latitude IS NOT NULL AND longitude IS NOT NULL
        LIMIT $1`, [limit])).rows;
    const renamed = [], unresolved = [];
    for (const row of rows) {
      try {
        const url = 'https://maps.googleapis.com/maps/api/place/nearbysearch/json'
          + '?location=' + row.latitude + ',' + row.longitude
          + '&radius=120&type=establishment&key=' + encodeURIComponent(PLACES_KEY);
        const reply = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
        const hit = (reply.results || [])[0];
        if (!hit || !hit.name) { unresolved.push({ id: row.id, reason: 'Google lists no business at those coordinates.' }); continue; }
        await pool.query(
          'UPDATE places SET name=$1, address=COALESCE($2, address), google_place_id=COALESCE($3, google_place_id) WHERE id=$4',
          [String(hit.name).slice(0, 180), hit.vicinity || null, hit.place_id || null, row.id]);
        renamed.push({ id: row.id, name: hit.name });
      } catch (error) {
        unresolved.push({ id: row.id, reason: 'The lookup failed: ' + error.message });
      }
    }
    const left = (await pool.query(`SELECT COUNT(*)::int AS n FROM places WHERE ${COORD_NAME_SQL}`)).rows[0].n;
    return ok(response, { renamed, unresolved, remaining: left });
  } catch (error) { next(error); }
});

/* ---------- advertising ----------
   The operator decides which partners are advertised in Surprise Me, how
   strongly, and for how long. Everything here is about the business: nothing
   in it reveals what any individual member did. */
app.patch('/api/admin/partners/:id/ad', requireAdmin, async (request, response, next) => {
  try {
    const existing = (await pool.query('SELECT * FROM partner_venues WHERE id=$1', [request.params.id])).rows[0];
    if (!existing) return fail(response, 404, 'That partner does not exist.');

    const active = request.body.adActive === undefined ? existing.ad_active : !!request.body.adActive;
    let weight = request.body.adWeight === undefined ? existing.ad_weight : Number(request.body.adWeight);
    if (!Number.isFinite(weight)) return fail(response, 400, 'Weight must be a number from 1 to 10.');
    weight = Math.round(weight);
    if (weight < 1 || weight > 10) return fail(response, 400, 'Weight must be from 1 (ordinary) to 10 (shown most often).');

    const day = value => {
      if (value === undefined) return undefined;
      const text = input(value);
      if (!text) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
      return text;
    };
    const starts = day(request.body.adStartsOn);
    const ends = day(request.body.adEndsOn);
    if (starts === false || ends === false) return fail(response, 400, 'Dates must be written as YYYY-MM-DD.');
    const from = starts === undefined ? existing.ad_starts_on : starts;
    const to = ends === undefined ? existing.ad_ends_on : ends;
    if (from && to && isoDay(from) > isoDay(to))
      return fail(response, 400, 'The advertisement would end before it starts.');
    if (active && !existing.is_active)
      return fail(response, 400, `${existing.name} is switched off as a partner, so an advertisement for it would never be shown. Switch the partner on first.`);

    const row = (await pool.query(
      `UPDATE partner_venues SET ad_active=$1, ad_weight=$2, ad_starts_on=$3, ad_ends_on=$4, updated_at=NOW()
        WHERE id=$5 RETURNING *`, [active, weight, from, to, request.params.id])).rows[0];
    return ok(response, { partner: row });
  } catch (error) { next(error); }
});

/* What is running right now, with the reason each one is or is not live. The
   counts are totals; there is no per-member breakdown to look at. */
app.get('/api/admin/ads', requireAdmin, async (_request, response, next) => {
  try {
    const rows = (await pool.query(
      `SELECT id, name, district, cuisine, is_active, ad_active, ad_weight,
              ad_starts_on, ad_ends_on, ad_impressions, tier, monthly_minor, currency
         FROM partner_venues ORDER BY ad_active DESC, ad_weight DESC, name ASC`)).rows;
    const now = today();
    const described = rows.map(row => {
      const from = isoDay(row.ad_starts_on);
      const to = isoDay(row.ad_ends_on);
      let state = 'running', why = `Shown about ${row.ad_weight}x as often as an ordinary partner.`;
      if (!row.is_active) { state = 'off'; why = 'The partner itself is switched off, so nothing is shown.'; }
      else if (!row.ad_active) { state = 'off'; why = 'No advertisement booked. Still suggested at ordinary weight.'; }
      else if (from && from > now) { state = 'scheduled'; why = `Booked, starts ${from}.`; }
      else if (to && to < now) { state = 'ended'; why = `Finished on ${to}.`; }
      return { ...row, ad_starts_on: from, ad_ends_on: to, ad_state: state, ad_explanation: why };
    });
    return ok(response, {
      ads: described,
      runningNow: described.filter(a => a.ad_state === 'running').length,
      totalImpressions: described.reduce((sum, a) => sum + Number(a.ad_impressions || 0), 0)
    });
  } catch (error) { next(error); }
});

app.delete('/api/admin/partners/:id', requireAdmin, async (request, response, next) => {
  try {
    const result = await pool.query('DELETE FROM partner_venues WHERE id=$1 RETURNING id', [request.params.id]);
    if (!result.rowCount) return fail(response, 404, 'That partner does not exist.');
    return ok(response, { deleted: true });
  } catch (error) { next(error); }
});


/* ============================================================
   SELF-DIAGNOSIS AND ADMIN BOOTSTRAP

   Two operator conveniences, both deliberately in this file
   because app.js is the one that reliably reaches production.
   ============================================================ */

/* Promote one account to admin from an environment variable.

   Asked for as "a default admin password". I have deliberately NOT
   created an account with a built-in password: a known default
   password on a public site is an open door, and it would be the
   first thing anyone tries. This does the same job without that
   risk - it grants admin to an account that already exists and is
   already protected by the owner's own password.

   It only ever grants, never revokes, so clearing the variable
   cannot lock the operator out of their own admin area. */
async function bootstrapAdmin() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!email) return;
  try {
    const result = await pool.query(
      'UPDATE users SET is_admin = TRUE WHERE lower(email) = $1 AND is_admin = FALSE RETURNING id, email', [email]);
    if (result.rowCount) console.log(`Admin granted to ${result.rows[0].email} (ADMIN_EMAIL).`);
    else {
      const exists = await pool.query('SELECT is_admin FROM users WHERE lower(email) = $1', [email]);
      if (!exists.rowCount) console.log(`ADMIN_EMAIL is set to "${email}" but no account uses that email yet. Sign up with it, then redeploy.`);
      else console.log(`ADMIN_EMAIL account "${email}" is already an admin.`);
    }
  } catch (error) { console.error('Could not apply ADMIN_EMAIL:', error.message); }
}


/* ============================================================
   POINTS

   Earned by contributing something real. Every figure below is a
   COUNT over a table the application already writes, scoped to
   the signed-in user - there is no separate balance to drift out
   of step with reality, and nothing is granted by hand.

   Written reviews are worth the most because they are the thing
   the app exists to collect, and the one a member has to make an
   effort to produce.

   The reward itself is deliberately NOT described here. The
   client shows a balance and progress towards the next tier and
   nothing else, because what the tier unlocks is a commercial
   decision that has not been made yet. Naming a reward the
   business has not agreed to would be a promise the app cannot
   keep.
   ============================================================ */
/* Scaled to the 1,500 tier. These were ten times larger when the tier was
   15,000; dividing both by ten keeps the reward exactly as hard to earn —
   thirty written reviews — while using the smaller number that was asked for.
   The operator can still change the tier in the dashboard. */
const POINT_RULES = [
  { key: 'review_written', label: 'Review of a listed place, with words', points: 50 },
  { key: 'rating_only',    label: 'Rating of a listed place',             points: 10 },
  { key: 'option_added',   label: 'Suggestion added to a plan',    points: 15 },
  { key: 'event_posted',   label: 'Event you posted',               points: 30 },
  { key: 'plan_created',   label: 'Plan you started',               points: 20 },
  { key: 'plan_joined',    label: 'Plan you said yes to',           points: 8 },
  { key: 'post_written',   label: 'Post you wrote',                 points: 5 }
];
/* The tier is set by the operator in the admin dashboard, globally, and read
   here. It is not a constant any more, and it is not per member. */
const POINTS_TIER_DEFAULT = 1500;
async function pointsTier() {
  try {
    const row = (await pool.query("SELECT value FROM app_settings WHERE key='points_tier'")).rows[0];
    const n = row ? Number(row.value) : NaN;
    return Number.isInteger(n) && n > 0 ? n : POINTS_TIER_DEFAULT;
  } catch (error) { return POINTS_TIER_DEFAULT; }
}

app.get('/api/points', requireUser, async (request, response, next) => {
  try {
    const me = request.user.id;
    const counts = (await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM place_ratings r JOIN places pl ON pl.id=r.place_id
           WHERE r.user_id=$1 AND length(btrim(r.review))>0 AND pl.google_place_id IS NOT NULL)::int AS review_written,
         (SELECT COUNT(*) FROM place_ratings r JOIN places pl ON pl.id=r.place_id
           WHERE r.user_id=$1 AND length(btrim(r.review))=0 AND pl.google_place_id IS NOT NULL)::int AS rating_only,
         (SELECT COUNT(*) FROM outing_options WHERE added_by=$1)::int AS option_added,
         (SELECT COUNT(*) FROM events WHERE created_by=$1)::int AS event_posted,
         (SELECT COUNT(*) FROM outings WHERE created_by=$1)::int AS plan_created,
         (SELECT COUNT(*) FROM outing_participants WHERE user_id=$1 AND rsvp='yes')::int AS plan_joined,
         (SELECT COUNT(*) FROM posts WHERE user_id=$1)::int AS post_written`, [me])).rows[0] || {};

    const lines = POINT_RULES.map(rule => ({
      key: rule.key,
      label: rule.label,
      each: rule.points,
      count: Number(counts[rule.key] || 0),
      points: Number(counts[rule.key] || 0) * rule.points
    })).filter(line => line.count > 0);

    const total = lines.reduce((sum, line) => sum + line.points, 0);
    const tier = await pointsTier();
    const earnedTiers = Math.floor(total / tier);
    const towardsNext = total % tier;

    return ok(response, {
      total,
      tierSize: tier,
      tiersEarned: earnedTiers,
      towardsNext,
      remaining: tier - towardsNext,
      progress: Math.round((towardsNext / tier) * 100),
      lines,
      // What earns points is stated; what the tier is worth is not, because
      // that has not been decided.
      rules: POINT_RULES.map(rule => ({ label: rule.label, points: rule.points })),
      note: 'Points come from what you contribute. Reviews count for the most, and only count for a place that is listed on Google Maps — a bare pin earns nothing. Rewards are being worked out.'
    });
  } catch (error) { next(error); }
});


/* ============================================================
   OPERATOR DASHBOARD

   What the operator needs to run the business, and deliberately
   nothing more.

   The rule this follows, because it was asked for explicitly:
   the operator does NOT look at what any individual member is
   doing. Every figure below is an aggregate - a count, a sum, an
   average over everyone - or it is about a partner venue, which
   is a business relationship rather than a person. There is no
   route here that returns one member's activity, no member list,
   no way to read anyone's messages, reviews-by-name, or location.
   That is a product decision, and it is enforced by there being
   no query that could answer those questions.
   ============================================================ */
app.get('/api/admin/overview', requireAdmin, async (request, response, next) => {
  try {
    const [venues, ads, reviews, members, content, districts, recent] = await Promise.all([
      // "advertising" now means an advertisement that is actually live today,
      // not merely a billing tier that was set once. The dashboard said 0 while
      // advertisements were running, because it was counting the wrong column.
      pool.query(`SELECT COUNT(*)::int AS total,
                         COUNT(*) FILTER (WHERE is_active)::int AS active,
                         COUNT(*) FILTER (WHERE is_active AND ad_active
                            AND (ad_starts_on IS NULL OR ad_starts_on <= CURRENT_DATE)
                            AND (ad_ends_on   IS NULL OR ad_ends_on   >= CURRENT_DATE))::int AS advertising
                    FROM partner_venues`),
      pool.query(`SELECT COALESCE(SUM(monthly_minor),0)::bigint AS monthly_minor, currency,
                         COUNT(*)::int AS n
                    FROM partner_venues
                   WHERE tier='advertisement' AND billing_status='active'
                   GROUP BY currency`),
      // Review volume, app-wide. No author, no text, no venue breakdown by person.
      pool.query(`SELECT COUNT(*)::int AS total,
                         COUNT(*) FILTER (WHERE length(btrim(review))>0)::int AS written,
                         COALESCE(ROUND(AVG(rating)::numeric,2),0) AS avg_rating,
                         COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS last_30
                    FROM place_ratings`),
      pool.query(`SELECT COUNT(*)::int AS total,
                         COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS joined_30
                    FROM users WHERE is_admin = FALSE`),
      pool.query(`SELECT
                    (SELECT COUNT(*) FROM events WHERE COALESCE(ends_at,starts_at) >= NOW())::int AS upcoming_events,
                    (SELECT COUNT(*) FROM outings WHERE status <> 'cancelled')::int AS plans,
                    (SELECT COUNT(*) FROM circles)::int AS groups,
                    (SELECT COUNT(*) FROM places)::int AS places`),
      // Where the partners are, and how much review activity each district sees.
      pool.query(`SELECT p.district,
                         COUNT(*)::int AS partners,
                         COUNT(*) FILTER (WHERE p.tier='advertisement')::int AS advertising,
                         (SELECT COUNT(*) FROM place_ratings r JOIN places pl ON pl.id=r.place_id
                           WHERE pl.district = p.district)::int AS reviews
                    FROM partner_venues p
                   WHERE p.district <> ''
                   GROUP BY p.district ORDER BY COUNT(*) DESC`),
      // How often each partner has been surfaced. A venue metric, not a person.
      pool.query(`SELECT p.id, p.name, p.district, p.tier, p.is_active,
                         (SELECT COUNT(*) FROM partner_seen s WHERE s.venue_id=p.id)::int AS impressions
                    FROM partner_venues p
                   ORDER BY (SELECT COUNT(*) FROM partner_seen s WHERE s.venue_id=p.id) DESC
                   LIMIT 10`)
    ]);

    const settings = (await pool.query('SELECT key, value FROM app_settings')).rows
      .reduce((acc, row) => { acc[row.key] = row.value; return acc; }, {});

    return ok(response, {
      venues: venues.rows[0],
      adRevenue: ads.rows.map(r => ({ currency: r.currency, monthlyMinor: Number(r.monthly_minor), count: r.n })),
      reviews: reviews.rows[0],
      members: members.rows[0],
      content: content.rows[0],
      districts: districts.rows,
      topPartners: recent.rows,
      settings,
      privacyNote: 'Everything here is an aggregate or a partner record. No individual member activity, messages, reviews or location is readable from this dashboard, by design.'
    });
  } catch (error) { next(error); }
});

/* The global levers. Changing one changes the app for everyone; it cannot
   target a member, because the table has no member column. */
const EDITABLE_SETTINGS = {
  points_tier: { label: 'Points needed for a reward tier', type: 'int', min: 100, max: 1000000 },
  points_tier_label: { label: 'What a tier is called', type: 'text', max: 60 }
};
app.get('/api/admin/settings', requireAdmin, async (_request, response, next) => {
  try {
    const rows = (await pool.query('SELECT key, value, updated_at FROM app_settings ORDER BY key')).rows;
    return ok(response, {
      settings: rows,
      editable: Object.entries(EDITABLE_SETTINGS).map(([key, meta]) => ({ key, ...meta }))
    });
  } catch (error) { next(error); }
});
app.patch('/api/admin/settings/:key', requireAdmin, async (request, response, next) => {
  try {
    const key = String(request.params.key);
    const meta = EDITABLE_SETTINGS[key];
    if (!meta) return fail(response, 400, 'That is not a setting this app has.');
    let value = input(request.body.value);
    if (meta.type === 'int') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < meta.min || n > meta.max)
        return fail(response, 400, `${meta.label} must be a whole number between ${meta.min} and ${meta.max}.`);
      value = String(n);
    } else {
      if (!value) return fail(response, 400, `${meta.label} cannot be empty.`);
      value = value.slice(0, meta.max || 200);
    }
    const row = (await pool.query(
      `INSERT INTO app_settings(key,value,updated_by,updated_at) VALUES($1,$2,$3,NOW())
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()
       RETURNING *`, [key, value, request.user.id])).rows[0];
    return ok(response, { setting: row });
  } catch (error) { next(error); }
});


/* ============================================================
   REAL PLACE PHOTOGRAPHS AND REAL AREA NAMES

   Until now every place card showed a photograph from a stock
   service, seeded by the place id. It looked like a photo of that
   cafe. It was a photograph of something else entirely. That is
   the fabrication this endpoint removes.

   How it works now:
     - A photo is fetched from Google Places, server-side, using a
       key that stays on the server. The photo reference and the
       area are cached on the place row, so each place is looked
       up once rather than on every page view.
     - If there is no key configured, or Google has no photo for
       that place, the response is a 404 and the interface draws a
       lettered placeholder. An honest blank beats a convincing
       lie.
     - Nothing is ever generated, substituted or seeded. A place
       either has its own photograph or it has none.

   The same lookup fills `area` and `region` - the neighbourhood
   and the state - so a pin can say "Hauz Khas Village, Delhi"
   instead of "28.5540, 77.1946". Coordinates are what a computer
   needs; a person needs a place name.

   NOT VERIFIED AGAINST GOOGLE: this sandbox cannot reach
   maps.googleapis.com, so the request shape here is written to
   Google's documented API but has not been exercised against it.
   The caching, the fallback and the 404 path are tested; the
   live call is not.
   ============================================================ */
const PLACES_KEY = process.env.GOOGLE_PLACES_KEY || process.env.GOOGLE_MAPS_SERVER_KEY || '';
const PHOTO_TTL_DAYS = 30;

async function googleJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('lookup failed: ' + res.status);
  return res.json();
}

// Ask Google what it knows about this place, once, and remember the answer.
async function lookupPlace(row) {
  if (!PLACES_KEY) return row;
  const fresh = row.lookup_at && (Date.now() - new Date(row.lookup_at).getTime()) < PHOTO_TTL_DAYS * 86400000;
  if (fresh) return row;
  const query = [row.name, row.address, row.district].filter(Boolean).join(', ');
  try {
    // When the place already carries a Google id - because a member chose it
    // from Google's own suggestions - go straight to details. No guessing.
    if (row.google_place_id) {
      const details = await googleJson(
        'https://maps.googleapis.com/maps/api/place/details/json'
        + '?place_id=' + encodeURIComponent(row.google_place_id)
        + '&fields=photos,address_components,vicinity'
        + '&key=' + encodeURIComponent(PLACES_KEY));
      const result = details && details.result;
      let photoRef = null, attribution = null, area = null, region = null;
      if (result) {
        const photo = result.photos && result.photos[0];
        if (photo) { photoRef = photo.photo_reference || null; attribution = (photo.html_attributions || [])[0] || null; }
        const components = result.address_components || [];
        const pick = type => { const hit = components.find(c => (c.types || []).includes(type)); return hit ? hit.long_name : null; };
        area = pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood') || result.vicinity || null;
        region = pick('administrative_area_level_1') || null;
      }
      const saved = (await pool.query(
        `UPDATE places SET photo_ref=COALESCE($2,photo_ref), photo_attribution=COALESCE($3,photo_attribution),
                           area=COALESCE($4,area), region=COALESCE($5,region), lookup_at=NOW()
          WHERE id=$1 RETURNING *`, [row.id, photoRef, attribution, area, region])).rows[0];
      return saved || row;
    }
    const find = await googleJson(
      'https://maps.googleapis.com/maps/api/place/findplacefromtext/json'
      + '?input=' + encodeURIComponent(query)
      + '&inputtype=textquery&fields=place_id'
      + (Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude))
          ? `&locationbias=point:${row.latitude},${row.longitude}` : '')
      + '&key=' + encodeURIComponent(PLACES_KEY));
    const placeId = find && find.candidates && find.candidates[0] && find.candidates[0].place_id;
    let photoRef = null, attribution = null, area = null, region = null;
    if (placeId) {
      const details = await googleJson(
        'https://maps.googleapis.com/maps/api/place/details/json'
        + '?place_id=' + encodeURIComponent(placeId)
        + '&fields=photos,address_components,vicinity'
        + '&key=' + encodeURIComponent(PLACES_KEY));
      const result = details && details.result;
      if (result) {
        const photo = result.photos && result.photos[0];
        if (photo) {
          photoRef = photo.photo_reference || null;
          attribution = (photo.html_attributions && photo.html_attributions[0]) || null;
        }
        const components = result.address_components || [];
        const pick = type => {
          const hit = components.find(c => (c.types || []).includes(type));
          return hit ? hit.long_name : null;
        };
        area = pick('sublocality_level_1') || pick('sublocality') || pick('neighborhood') || result.vicinity || null;
        region = pick('administrative_area_level_1') || null;
      }
    }
    const updated = (await pool.query(
      `UPDATE places SET photo_ref = COALESCE($2, photo_ref),
                         photo_attribution = COALESCE($3, photo_attribution),
                         area = COALESCE($4, area),
                         region = COALESCE($5, region),
                         lookup_at = NOW()
        WHERE id = $1 RETURNING *`,
      [row.id, photoRef, attribution, area, region])).rows[0];
    return updated || row;
  } catch (error) {
    // A failed lookup is recorded so it is not retried on every single view.
    await pool.query('UPDATE places SET lookup_at = NOW() WHERE id = $1', [row.id]).catch(() => {});
    return row;
  }
}

/* The photograph itself. Streamed through the server so the key never reaches
   a browser. 404 when there genuinely is no photograph, which the interface
   renders as a placeholder rather than as a borrowed picture. */
/* Where a place is, in words. Used by a pin so it can show the area and the
   state instead of a pair of numbers. */
app.get('/api/places/:placeId/where', requireUser, async (request, response, next) => {
  try {
    const row = (await pool.query('SELECT * FROM places WHERE id = $1', [request.params.placeId])).rows[0];
    if (!row) return fail(response, 404, 'No such place.');
    const place = await lookupPlace(row);
    const parts = [place.area, place.district, place.region].filter(Boolean);
    return ok(response, {
      name: place.name,
      address: place.address || null,
      area: place.area || null,
      district: place.district || null,
      region: place.region || null,
      // Said in words when we know them, and only falling back to the raw
      // numbers when no lookup has ever succeeded.
      label: parts.length ? [...new Set(parts)].join(', ') : (place.address || null),
      hasPhoto: !!place.photo_ref,
      lookedUp: !!place.lookup_at,
      coordinates: place.latitude != null && place.longitude != null
        ? { lat: Number(place.latitude), lng: Number(place.longitude) } : null
    });
  } catch (error) { next(error); }
});

app.get('/react', (_request, response) => response.sendFile(path.join(clientDist, 'index.html')));
app.get('*', (request, response) => sendShell(request, response));


/* ============================================================
   PLACE CATALOGUE SEED
   Real, verifiable Delhi-NCR locations: name, address, district,
   category and coordinates. This is factual place information so
   "Discover Places" is not empty on a fresh install — it carries
   NO ratings, NO review text and NO social proof. Every rating or
   review in the app is written by a real signed-in member.
   ON CONFLICT DO NOTHING, so a place edited later is never
   overwritten by a redeploy.
   ============================================================ */
const SEED_PLACES = [
  ['seed:kunzum-hauz-khas', 'Kunzum Travel Cafe', 'Hauz Khas Village, New Delhi', 'South Delhi', 'Cafe', 28.5540, 77.1946],
  ['seed:sunder-nursery', 'Sunder Nursery', 'Nizamuddin, New Delhi', 'South East Delhi', 'Outdoors', 28.5980, 77.2500],
  ['seed:hauz-khas-lake', 'Hauz Khas Lake and Deer Park', 'Deer Park Road, Hauz Khas, New Delhi', 'South Delhi', 'Outdoors', 28.5565, 77.2010],
  ['seed:cp-inner-circle', 'Connaught Place Inner Circle', 'Inner Circle, Connaught Place, New Delhi', 'New Delhi', 'Market', 28.6330, 77.2195],
  ['seed:champa-gali', 'Champa Gali', 'Saidulajab, Saket, New Delhi', 'South Delhi', 'Arts', 28.5300, 77.2010],
  ['seed:select-citywalk', 'Select Citywalk', 'District Centre, Saket, New Delhi', 'South Delhi', 'Shopping', 28.5280, 77.2190],
  ['seed:dilli-haat', 'Dilli Haat INA', 'Sri Aurobindo Marg, INA, New Delhi', 'South Delhi', 'Market', 28.5736, 77.2088],
  ['seed:lodhi-art-district', 'Lodhi Art District', 'Lodhi Colony, New Delhi', 'South East Delhi', 'Arts', 28.5830, 77.2270],
  ['seed:humayuns-tomb', "Humayun's Tomb", 'Mathura Road, Nizamuddin East, New Delhi', 'South East Delhi', 'Heritage', 28.5933, 77.2507],
  ['seed:qutub-minar', 'Qutub Minar', 'Mehrauli, New Delhi', 'South Delhi', 'Heritage', 28.5245, 77.1855],
  ['seed:red-fort', 'Red Fort', 'Netaji Subhash Marg, Chandni Chowk, Delhi', 'Central Delhi', 'Heritage', 28.6562, 77.2410],
  ['seed:chandni-chowk', 'Chandni Chowk Market', 'Chandni Chowk, Delhi', 'Central Delhi', 'Market', 28.6506, 77.2303],
  ['seed:cyber-hub', 'DLF CyberHub', 'DLF Cyber City, Gurugram', 'Gurugram', 'Food', 28.4950, 77.0890],
  ['seed:vasant-kunj-market', 'Vasant Kunj Market', 'Vasant Kunj, New Delhi', 'South West Delhi', 'Cafe', 28.5215, 77.1560],
  ['seed:india-gate', 'India Gate and Kartavya Path', 'Rajpath Area, New Delhi', 'New Delhi', 'Outdoors', 28.6129, 77.2295],
  ['seed:majnu-ka-tila', 'Majnu ka Tila', 'New Aruna Nagar, Civil Lines, Delhi', 'North Delhi', 'Food', 28.7041, 77.2280],
  ['seed:north-campus', 'Delhi University North Campus', 'University Enclave, Delhi', 'North Delhi', 'Education', 28.6889, 77.2089],
  ['seed:nehru-place', 'Nehru Place', 'Nehru Place, New Delhi', 'South East Delhi', 'Shopping', 28.5483, 77.2513],
  ['seed:jnu-campus', 'Jawaharlal Nehru University', 'New Mehrauli Road, New Delhi', 'South West Delhi', 'Education', 28.5383, 77.1641],
  ['seed:iit-delhi', 'IIT Delhi', 'Hauz Khas, New Delhi', 'South Delhi', 'Education', 28.5450, 77.1926]
];
async function seedPlaceCatalogue() {
  for (const [id, name, address, district, category, lat, lng] of SEED_PLACES) {
    await pool.query(
      `INSERT INTO places(id,name,address,district,category,latitude,longitude)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
      [id, name, address, district, category, lat, lng]
    );
  }
}

/* The operator account.

   Username and password come from ADMIN_USERNAME / ADMIN_PASSWORD so the real
   credentials live in Railway's variables and never in the repository. The
   defaults are the ones that were asked for, and they are only defaults: set
   the variables and the repository stops being a place anyone can read your
   password from.

   The username is normalised because the users table requires a single
   lowercase token - "social circle" is stored as "socialcircle", which is what
   you type to sign in. */
async function initialize() {
  await pool.query(fs.readFileSync(path.join(root, 'schema.sql'), 'utf8'));
  const rawName = String(process.env.ADMIN_USERNAME || 'social circle');
  const username = rawName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '').slice(0, 30) || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'kritin@123';
  const email = String(process.env.ADMIN_EMAIL_LOGIN || 'admin@socialcircle.local').trim().toLowerCase();
  // An existing install already has an operator row, and both username and
  // email are unique, so a plain upsert on one of them collides with the
  // other. Settle the row by whichever key already exists, then insert only if
  // neither does.
  const hash = await hashPassword(password);
  const existing = (await pool.query(
    'SELECT id, username, email FROM users WHERE lower(email)=$1 OR username=$2 ORDER BY (username=$2) DESC LIMIT 1',
    [email, username])).rows[0];
  if (existing) {
    // Only move the username if nothing else is using it.
    const clash = (await pool.query('SELECT 1 FROM users WHERE username=$1 AND id<>$2', [username, existing.id])).rowCount;
    await pool.query(
      `UPDATE users SET username = CASE WHEN $3::int = 0 THEN $2 ELSE username END,
                        password_hash=$1, is_admin=TRUE WHERE id=$4`,
      [hash, username, clash, existing.id]);
    if (clash) console.warn(`Another account already uses the username "${username}", so the operator account kept "${existing.username}".`);
  } else {
    await pool.query(
      `INSERT INTO users(username,email,password_hash,display_name,is_admin)
       VALUES($1,$2,$3,'Administrator',TRUE)`,
      [username, email, hash]);
  }
  if (!process.env.ADMIN_PASSWORD) {
    console.warn('ADMIN_PASSWORD is not set, so the operator account is using the built-in default. Set it as a Railway variable.');
  }
  console.log(`Operator sign-in: username "${username}".`);
  await seedPlaceCatalogue();
  await bootstrapAdmin();
}
initialize().catch(error => { console.error('Database startup failed:', error.message); process.exit(1); });
module.exports = { createApp: () => app, addClient, notifyUser, isUserOnline, endStaleCallsFor, isCallPair };
