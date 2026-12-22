const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');
const webpush = require('web-push');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
// Safety net: a malformed client event must never be able to crash the whole server
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => {
    console.error('Fatal uncaughtException — exiting so the process manager can restart safely:', e);
    process.exit(1);
});
const MAX_SOCKETS_PER_IP = 40;
const socketsPerIp = new Map();
function clientIpOf(socket) {
    const xf = String(socket.handshake.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    return xf[xf.length - 1] || socket.handshake.address || 'unknown';
}

app.set('trust proxy', 1); // behind Render's proxy: req.ip = real client IP (needed for rate limiting)
app.disable('x-powered-by');

// ---- Device identification (used to enforce bans against people who just re-enter as a new guest) ----
const DEVICE_ID_RE = /^[A-Za-z0-9-]{16,64}$/;
function parseCookies(header) {
    const out = {};
    String(header || '').split(';').forEach(part => {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    });
    return out;
}

// ---- Security: force HTTPS + security headers ----
// Render terminates TLS and tells us the original protocol in x-forwarded-proto.
app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] === 'http' && (req.method === 'GET' || req.method === 'HEAD')) {
        return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
    }
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=()');
    // Report-Only on purpose: the page uses inline scripts + several CDNs, so an enforced CSP
    // could break the site. Watch the browser console for violations, then switch the header
    // name to "Content-Security-Policy" once it's quiet.
    res.setHeader('Content-Security-Policy-Report-Only', [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' https://www.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",
        "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
        "font-src 'self' https://cdnjs.cloudflare.com https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https://res.cloudinary.com https:",
        "media-src 'self' blob: https://res.cloudinary.com",
        "connect-src 'self' wss: https://*.googleapis.com https://*.firebaseio.com https://api.cloudinary.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
        "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
        "frame-ancestors 'self'",
        "base-uri 'self'",
        "object-src 'none'"
    ].join('; '));
    // Persistent, HttpOnly device cookie: a second device identifier next to the one the page keeps in localStorage
    if (!DEVICE_ID_RE.test(parseCookies(req.headers.cookie).hdid || '')) {
        const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        res.append('Set-Cookie', `hdid=${crypto.randomUUID()}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax${secure}`);
    }
    next();
});

// ---- Firebase Auth reverse proxy ----
// Serves Firebase's sign-in helper pages from OUR domain (/__/auth/* and /__/firebase/init.json),
// so the Google login popup works on browsers that block third-party storage (Brave, Safari, Chrome...).
// Fixes "The requested action is invalid" on hamma-1a466.firebaseapp.com/__/auth/handler.
const FIREBASE_AUTH_HOST = 'https://hamma-1a466.firebaseapp.com';
app.use(['/__/auth', '/__/firebase'], async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') return res.sendStatus(405);
    try {
        const headers = { 'User-Agent': req.headers['user-agent'] || 'hamma-proxy', 'Accept': req.headers['accept'] || '*/*' };
        if (req.headers['accept-language']) headers['Accept-Language'] = req.headers['accept-language'];
        const init = { method: req.method, headers, redirect: 'manual' };
        if (req.method === 'POST') {
            headers['Content-Type'] = req.headers['content-type'] || 'application/json';
            init.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
        }
        const upstream = await fetch(FIREBASE_AUTH_HOST + req.baseUrl + req.url, init);
        res.status(upstream.status);
        ['content-type', 'cache-control', 'location'].forEach(h => {
            const v = upstream.headers.get(h);
            if (v) res.setHeader(h, v);
        });
        res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
        console.error('Firebase auth proxy error:', e.message);
        res.status(502).send('Auth proxy error');
    }
});

app.use(express.json({ limit: '100kb' }));
// The home page is served by a tiny route so the link-preview tags (og:image etc.) get the real,
// absolute site address. Set PUBLIC_URL in Render (e.g. https://your-site.onrender.com) to force it;
// otherwise it is taken from the request.
const fsSync = require('fs');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
let indexTemplate = null;
function publicOrigin(req) {
    if (process.env.PUBLIC_URL) return String(process.env.PUBLIC_URL).trim().replace(/\/+$/, '');
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return ''; // anything odd: fall back to relative URLs
    return `${req.protocol}://${host}`;
}
app.get(['/', '/index.html'], (req, res, next) => {
    try {
        if (!indexTemplate) indexTemplate = fsSync.readFileSync(INDEX_FILE, 'utf8');
    } catch (e) { return next(); }
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.send(indexTemplate.split('__ORIGIN__').join(publicOrigin(req)));
});
app.use(express.static(path.join(__dirname, 'public')));

const apiKey = process.env.GROQ_API_KEY;

// ==================================================
// Web Push (VAPID) — set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY env vars on Render.
// ==================================================
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails('mailto:hamma@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
    console.warn("⚠️ VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are missing! Push notifications will not work.");
}

// ==================================================
// Firebase Admin SDK initialization
// FIREBASE_SERVICE_ACCOUNT must be the full service account JSON (as one string) in env vars
// ==================================================
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.warn("⚠️ FIREBASE_SERVICE_ACCOUNT is missing! Admin actions will fail.");
} else {
    admin.initializeApp({
        credential: admin.credential.cert(
            JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        )
    });
}

const db = admin.apps.length ? admin.firestore() : null;

// ==================================================
// Email verification (6-digit codes)
// Requires SMTP env vars: EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS
// (e.g. a Gmail App Password, or a service like Resend/Brevo/Mailgun SMTP)
// ==================================================
let mailer = null;
if (process.env.EMAIL_HOST && process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    mailer = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: Number(process.env.EMAIL_PORT) || 587,
        secure: Number(process.env.EMAIL_PORT) === 465,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS
        }
    });
}

// HTTPS email relay (e.g. a Google Apps Script web app). Needed on Render's free plan,
// which blocks outbound SMTP ports (25/465/587). Set EMAIL_RELAY_URL + EMAIL_RELAY_SECRET.
const EMAIL_RELAY_URL = process.env.EMAIL_RELAY_URL;
const EMAIL_RELAY_SECRET = process.env.EMAIL_RELAY_SECRET;
const emailConfigured = !!(mailer || (EMAIL_RELAY_URL && EMAIL_RELAY_SECRET));
if (!emailConfigured) {
    console.warn("⚠️ No email transport configured (EMAIL_RELAY_URL/EMAIL_RELAY_SECRET or SMTP vars)! Verification emails will not be sent.");
}
async function sendEmail({ to, subject, text, html }) {
    if (EMAIL_RELAY_URL && EMAIL_RELAY_SECRET) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        try {
            const r = await fetch(EMAIL_RELAY_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ secret: EMAIL_RELAY_SECRET, to, subject, text, html }),
                redirect: 'follow',
                signal: ctrl.signal
            });
            const out = await r.json().catch(() => null);
            if (!r.ok || !out || !out.ok) throw new Error('relay failed: ' + ((out && out.error) || r.status));
        } finally {
            clearTimeout(timer);
        }
        return;
    }
    if (mailer) {
        return mailer.sendMail({ from: process.env.EMAIL_FROM || process.env.EMAIL_USER, to, subject, text, html });
    }
    throw new Error('no email transport configured');
}

const verificationCodes = new Map(); // email -> { code, expiresAt }

function generateCode() {
    return crypto.randomInt(100000, 1000000).toString(); // cryptographically secure, not Math.random
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const codeIpLog = new Map(), codeEmailLog = new Map(), verifyIpLog = new Map();
function safeEqual(a, b) {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of verificationCodes) if (now > v.expiresAt) verificationCodes.delete(k);
    for (const [m, win] of [[codeIpLog, 3600000], [codeEmailLog, 600000], [verifyIpLog, 600000]]) {
        for (const [k, arr] of m) { if (!arr.length || now - arr[arr.length - 1] > win) m.delete(k); }
    }
}, 5 * 60 * 1000);

app.post('/api/send-verification-code', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ success: false, message: 'Email is required.' });
    if (email.length > 254 || !EMAIL_RE.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    // Anti-abuse: stops people from using us to spam someone's inbox or burn the SMTP quota
    if (hitLimit(codeIpLog, req.ip, 3600000, 10) || hitLimit(codeEmailLog, email, 600000, 3)) {
        return res.status(429).json({ success: false, message: 'Too many code requests. Please wait a few minutes and try again.' });
    }
    if (!emailConfigured) return res.status(500).json({ success: false, message: 'Email service is not configured on the server.' });

    const code = generateCode();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes
    verificationCodes.set(email, { code, expiresAt, attempts: 0 });

    try {
        await sendEmail({
            to: email,
            subject: 'Your Hamma Chat verification code',
            text: `Your verification code is: ${code}\nIt expires in 10 minutes.`,
            html: `<p>Your verification code is:</p><h2 style="letter-spacing:6px;">${code}</h2><p>It expires in 10 minutes.</p>`
        });
        res.json({ success: true });
    } catch (e) {
        console.error("Failed to send verification email:", e.message);
        res.status(500).json({ success: false, message: 'Failed to send verification email.' });
    }
});

// ==================================================
// Forgot password (6-digit code by email — no links)
// ==================================================
const resetCodes = new Map(); // email -> { code, expiresAt, attempts }
const resetIpLog = new Map(), resetEmailLog = new Map(), resetConfirmIpLog = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of resetCodes) if (now > v.expiresAt) resetCodes.delete(k);
    for (const [m, win] of [[resetIpLog, 3600000], [resetEmailLog, 600000], [resetConfirmIpLog, 600000]]) {
        for (const [k, arr] of m) { if (!arr.length || now - arr[arr.length - 1] > win) m.delete(k); }
    }
}, 5 * 60 * 1000);

app.post('/api/reset-password/request', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
        return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }
    if (hitLimit(resetIpLog, req.ip, 3600000, 10) || hitLimit(resetEmailLog, email, 600000, 3)) {
        return res.status(429).json({ success: false, message: 'Too many requests. Please wait a few minutes and try again.' });
    }
    if (!emailConfigured || !db) return res.status(500).json({ success: false, message: 'Email service is not configured on the server.' });

    // Same answer whether or not the email has an account, so this can't be used to find out who is registered
    res.json({ success: true, message: 'If an account exists for this email, we sent a 6-digit code.' });

    try {
        const user = await admin.auth().getUserByEmail(email);
        if (!user.providerData.some(p => p.providerId === 'password')) return; // Google-only accounts have no password to reset
        const code = generateCode();
        resetCodes.set(email, { code, expiresAt: Date.now() + 10 * 60 * 1000, attempts: 0 });
        await sendEmail({
            to: email,
            subject: 'Your Hamma Chat password reset code',
            text: `Your password reset code is: ${code}\nIt expires in 10 minutes. If you didn't ask for this, ignore this email.`,
            html: `<p>Your password reset code is:</p><h2 style="letter-spacing:6px;">${code}</h2><p>It expires in 10 minutes. If you didn't ask for this, ignore this email.</p>`
        });
    } catch (e) {
        if (e && e.code !== 'auth/user-not-found') console.error('Password reset request failed:', e.message);
    }
});

const resetFails = new Map(); // email -> { n, until, first }
setInterval(() => { const now = Date.now(); for (const [k, v] of resetFails) { if (v.until < now && now - v.first > 3600000) resetFails.delete(k); } }, 10 * 60 * 1000);
app.post('/api/reset-password/confirm', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const code = String((req.body && req.body.code) || '').trim();
    const password = req.body && req.body.password;
    if (!email || !code || typeof password !== 'string') {
        return res.status(400).json({ success: false, message: 'Email, code and new password are required.' });
    }
    if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ success: false, message: 'The password must be between 8 and 128 characters.' });
    }
    if (hitLimit(resetConfirmIpLog, req.ip, 600000, 30)) {
        return res.status(429).json({ success: false, message: 'Too many attempts. Please wait a few minutes.' });
    }
    const fails = resetFails.get(email);
    if (fails && fails.until > Date.now()) {
        return res.status(429).json({ success: false, message: 'Too many wrong attempts. Please try again in an hour.' });
    }
    const entry = resetCodes.get(email);
    if (!entry || Date.now() > entry.expiresAt) {
        resetCodes.delete(email);
        return res.status(400).json({ success: false, message: 'This code is invalid or has expired. Please request a new one.' });
    }
    entry.attempts = (entry.attempts || 0) + 1;
    if (entry.attempts > 5) {
        resetCodes.delete(email);
        return res.status(429).json({ success: false, message: 'Too many wrong attempts. Please request a new code.' });
    }
    if (!safeEqual(entry.code, code)) {
        // Failures are counted per email and are NOT reset by requesting a new code
        const f = resetFails.get(email) || { n: 0, until: 0, first: Date.now() };
        if (Date.now() - f.first > 3600000) { f.n = 0; f.first = Date.now(); }
        f.n++;
        if (f.n >= 10) { f.until = Date.now() + 3600000; f.n = 0; f.first = Date.now(); resetCodes.delete(email); }
        resetFails.set(email, f);
        return res.status(400).json({ success: false, message: 'Incorrect code.' });
    }
    resetFails.delete(email);
    resetCodes.delete(email);
    try {
        const user = await admin.auth().getUserByEmail(email);
        // Proving access to the inbox also proves the email, so the account becomes verified too
        await admin.auth().updateUser(user.uid, { password, emailVerified: true });
        await admin.auth().revokeRefreshTokens(user.uid); // log out every other session
        res.json({ success: true });
    } catch (e) {
        console.error('Password reset failed:', e.message);
        res.status(500).json({ success: false, message: 'Could not reset the password. Please try again.' });
    }
});

// Creates/updates the single real Firebase account behind the access code and reserves its username.
// Returns true when ready, 'taken' if somebody else already owns the name, false if the feature is off.
async function ensureGuestAccount() {
    if (!GUEST_ACCESS_CODE || !GUEST_DISPLAY_NAME || !db) return false;
    if (GUEST_DISPLAY_NAME.length > 30 || BAD_NAME_CHARS.test(GUEST_DISPLAY_NAME)) return false;
    const uid = GUEST_ACCOUNT_UID;
    const lower = GUEST_DISPLAY_NAME.toLowerCase();
    const owner = await db.collection('usernames').doc(lower).get();
    if (owner.exists && owner.data() && owner.data().uid && owner.data().uid !== uid) return 'taken';
    try {
        await admin.auth().getUser(uid);
        await admin.auth().updateUser(uid, { displayName: GUEST_DISPLAY_NAME });
    } catch (e) {
        if (e.code !== 'auth/user-not-found') throw e;
        await admin.auth().createUser({ uid, displayName: GUEST_DISPLAY_NAME });
    }
    await db.collection('usernames').doc(lower).set({ uid });
    await db.collection('users').doc(uid).set({ username: GUEST_DISPLAY_NAME, displayName: GUEST_DISPLAY_NAME, role: GUEST_ACCESS_ROLE }, { merge: true });
    return true;
}
// Reserve the name at startup so nobody can register it before the first login
setTimeout(() => { ensureGuestAccount().then(r => { if (r === 'taken') console.warn('⚠️ GUEST_DISPLAY_NAME is already used by another account'); }).catch(e => console.warn('ensureGuestAccount:', e.message)); }, 5000);

app.post('/api/code-login', async (req, res) => {
    // Every failure looks the same, so nobody can tell whether the feature exists or which part was wrong
    const deny = () => res.status(401).json({ success: false, message: 'Wrong email or password.' });
    if (!GUEST_ACCESS_CODE || !GUEST_ACCESS_NAME) {
        console.warn('Access-code login attempt, but GUEST_ACCESS_CODE is not set on the server');
        return deny();
    }
    if (hitLimit(codeLoginIpLog, req.ip, 900000, 8)) {
        return res.status(429).json({ success: false, message: 'Too many attempts. Please wait a few minutes.' });
    }
    const name = String((req.body && req.body.name) || '').trim();
    const code = String((req.body && req.body.code) || '');
    if (name.length > 60 || code.length > 200) return deny();
    const nameLower = name.toLowerCase();
    const nameOk = nameLower === GUEST_ACCESS_NAME.toLowerCase() || nameLower === GUEST_DISPLAY_NAME.toLowerCase();
    const codeOk = safeEqual(code, GUEST_ACCESS_CODE);
    if (!(nameOk && codeOk)) {
        console.warn(`Access-code login failed from ${req.ip}: ${nameOk ? 'wrong code' : 'name does not match'}`);
        return deny();
    }
    if (blockedUsers.has(GUEST_ACCESS_NAME) || blockedUsers.has(GUEST_DISPLAY_NAME)) return deny();

    // Preferred: a REAL Firebase account sits behind the code (voice, AI, DMs, friends, role all work)
    try {
        const ready = await ensureGuestAccount();
        if (ready === 'taken') {
            return res.status(409).json({ success: false, message: 'This name belongs to another account.' });
        }
        if (ready) {
            const customToken = await admin.auth().createCustomToken(GUEST_ACCOUNT_UID);
            console.log(`🔑 Access-code login (real account): ${GUEST_DISPLAY_NAME} (${GUEST_ACCESS_ROLE})`);
            // Only sent after name + code were both verified, so only she ever receives the surprise
            return res.json({ success: true, customToken, name: GUEST_DISPLAY_NAME, role: GUEST_ACCESS_ROLE, welcome: { message: WELCOME_MESSAGE } });
        }
    } catch (e) {
        console.error('Access-code real-account login failed, falling back to a basic session:', e.message);
    }

    // Fallback: basic session without a Firebase account
    if (db) {
        try {
            const taken = await db.collection('usernames').doc(GUEST_ACCESS_NAME.toLowerCase()).get();
            if (taken.exists) {
                return res.status(409).json({ success: false, message: 'This name belongs to a registered account — please log in with that account.' });
            }
        } catch (e) { /* if the check can't run, continue */ }
    }
    const live = [...codeSessions.entries()].filter(([, v]) => v.name === GUEST_ACCESS_NAME).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    while (live.length >= 10) codeSessions.delete(live.shift()[0]);
    const token = 'gc_' + crypto.randomBytes(32).toString('hex');
    codeSessions.set(token, { name: GUEST_ACCESS_NAME, role: GUEST_ACCESS_ROLE, expiresAt: Date.now() + CODE_SESSION_MS });
    console.log(`🔑 Access-code login (basic session): ${GUEST_ACCESS_NAME} (${GUEST_ACCESS_ROLE})`);
    res.json({ success: true, token, name: GUEST_ACCESS_NAME, role: GUEST_ACCESS_ROLE, welcome: { message: WELCOME_MESSAGE } });
});

app.post('/api/verify-code', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const code = req.body && req.body.code;
    if (!email || !code) return res.status(400).json({ success: false, message: 'Email and code are required.' });
    if (hitLimit(verifyIpLog, req.ip, 600000, 30)) {
        return res.status(429).json({ success: false, message: 'Too many attempts. Please wait a few minutes.' });
    }

    const entry = verificationCodes.get(email);
    if (!entry) return res.status(400).json({ success: false, message: 'No code was sent to this email, or it already expired.' });
    if (Date.now() > entry.expiresAt) {
        verificationCodes.delete(email);
        return res.status(400).json({ success: false, message: 'This code has expired. Please request a new one.' });
    }
    // Max 5 guesses per code, otherwise a 6-digit code can be brute-forced
    entry.attempts = (entry.attempts || 0) + 1;
    if (entry.attempts > 5) {
        verificationCodes.delete(email);
        return res.status(429).json({ success: false, message: 'Too many wrong attempts. Please request a new code.' });
    }
    if (!safeEqual(entry.code, String(code).trim())) {
        return res.status(400).json({ success: false, message: 'Incorrect code.' });
    }

    verificationCodes.delete(email);

    // Mark the Firebase account as verified, if it exists
    try {
        if (db) {
            const userRecord = await admin.auth().getUserByEmail(email);
            await admin.auth().updateUser(userRecord.uid, { emailVerified: true });
        }
    } catch (e) {
        console.warn("Could not mark Firebase user as verified:", e.message);
    }

    res.json({ success: true });
});

// ==================================================
// Verifies a Firebase ID token and returns the caller's effective role.
// role is one of: "admin", "moderator", or null (regular user / invalid token)
// The owner accounts are always treated as "admin".
// ==================================================
const OWNER_NAMES = ["hamma", "hamma admin", "othmani hiba"];
// Owners are identified by Firebase UID (a display name can be copied, a UID can't).
// Set OWNER_UIDS on Render as a comma-separated list. Until it's set, the old
// name-based check stays active as a fallback so nobody gets locked out.
const OWNER_UIDS = (process.env.OWNER_UIDS || '').split(',').map(x => x.trim()).filter(Boolean);
if (!OWNER_UIDS.length) console.error("SECURITY CONFIG REQUIRED: OWNER_UIDS is not set. Owner privileges are disabled until the real Firebase UID(s) are configured in Render.");
function isOwnerIdentity(uid, name) {
    // Never grant owner privileges from a display name: names are user-editable.
    return !!uid && OWNER_UIDS.includes(uid);
}

// A brand-new account's ID token has no `name` claim until it is refreshed (the display name is
// set right AFTER sign-up). Without this fallback, new users hit "Could not verify your identity".
const nameCache = new Map(); // uid -> { name, at }
const BAD_NAME_CHARS = /[<>"`\\\/\u0000-\u001f]/;
// A display name is only accepted if it is safe AND really belongs to this uid.
// (Firebase lets users edit their own displayName, so the token's `name` alone can't be trusted.)
async function vetDisplayName(uid, rawName) {
    if (!rawName) return null;
    const name = String(rawName).trim();
    if (!name || name.length > 40 || BAD_NAME_CHARS.test(name)) return null;
    const lower = name.toLowerCase();
    // Reserved names: only the real owner uids may carry an owner name (needs OWNER_UIDS to be set)
    if (OWNER_NAMES.includes(lower) && !OWNER_UIDS.includes(uid)) return null;
    // The access-code name can never be worn by a normal account (unless that account is an owner)
    if (GUEST_ACCESS_NAME && lower === GUEST_ACCESS_NAME.toLowerCase() && uid !== GUEST_ACCOUNT_UID && !isOwnerIdentity(uid, name)) return null;
    // A registered username belongs to the uid that reserved it
    if (db) {
        try {
            const d = await db.collection('usernames').doc(lower).get();
            if (d.exists && d.data() && d.data().uid && d.data().uid !== uid) return null;
        } catch (e) { /* if Firestore is unreachable, don't lock everybody out */ }
    }
    return name;
}
async function resolveDisplayName(decoded) {
    const claimed = decoded.name || '';
    const key = decoded.uid + '|' + claimed;
    const hit = nameCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.name;
    let name = claimed || null;
    if (!name) {
        try { name = (await admin.auth().getUser(decoded.uid)).displayName || null; } catch (e) { /* ignore */ }
    }
    if (!name && db) {
        try {
            const doc = await db.collection('users').doc(decoded.uid).get();
            if (doc.exists) name = doc.data().username || doc.data().displayName || null;
        } catch (e) { /* ignore */ }
    }
    name = await vetDisplayName(decoded.uid, name);
    if (name) {
        if (nameCache.size > 5000) nameCache.clear();
        nameCache.set(key, { name, at: Date.now() });
    }
    return name;
}

// ==================================================
// Access-code login (no account needed): one trusted person types their NAME in the email box and a
// secret CODE in the password box. The code lives ONLY in Render's environment variables — never in
// the code or the repo. A leaked code can only ever unlock that one name, never the owner role.
//   GUEST_ACCESS_CODE = the secret code (the ONLY variable you must set in Render)
//   GUEST_ACCESS_NAME = the one name allowed (default: othmani hiba)
//   GUEST_ACCESS_ROLE = "moderator" by default; admin requires ALLOW_ACCESS_CODE_ADMIN=true
// ==================================================
const GUEST_ACCESS_CODE = process.env.GUEST_ACCESS_CODE || '';
const GUEST_ACCESS_NAME = (process.env.GUEST_ACCESS_NAME || 'othmani hiba').trim();
const GUEST_ACCESS_ROLE = process.env.GUEST_ACCESS_ROLE === 'admin' && process.env.ALLOW_ACCESS_CODE_ADMIN === 'true' ? 'admin' : 'moderator';
// The access code now signs in to ONE real Firebase account (so voice, AI, DMs, friends all work).
// GUEST_DISPLAY_NAME = the name shown in the chat (she can type either this or GUEST_ACCESS_NAME to log in).
const GUEST_DISPLAY_NAME = (process.env.GUEST_DISPLAY_NAME || 'Hiba').trim();
const GUEST_ACCOUNT_UID = 'access-code-account';
const CODE_SESSION_MS = 12 * 60 * 60 * 1000;
// Private welcome note shown ONLY to this person after a successful code login.
// Set WELCOME_MESSAGE in Render (never in the repo) and change it whenever you like — no redeploy of code needed.
const WELCOME_MESSAGE = (process.env.WELCOME_MESSAGE || '').trim().slice(0, 300);
const codeSessions = new Map(); // token -> { name, role, expiresAt }
const codeLoginIpLog = new Map();
console.log(GUEST_ACCESS_CODE
    ? `🔑 Access-code login is ON for "${GUEST_ACCESS_NAME}" (${GUEST_ACCESS_ROLE})`
    : 'ℹ️ Access-code login is OFF (set GUEST_ACCESS_CODE in Render to turn it on)');
setInterval(() => {
    const now = Date.now();
    for (const [t, v] of codeSessions) if (now > v.expiresAt) codeSessions.delete(t);
    for (const [k, arr] of codeLoginIpLog) { if (!arr.length || now - arr[arr.length - 1] > 900000) codeLoginIpLog.delete(k); }
}, 10 * 60 * 1000);
function getCodeSession(token) {
    if (typeof token !== 'string' || !token.startsWith('gc_')) return null;
    const sess = codeSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) { codeSessions.delete(token); return null; }
    return sess;
}

async function verifyRole(idToken) {
    const codeSess = getCodeSession(idToken);
    if (codeSess) return { ok: true, role: codeSess.role, uid: 'code:' + codeSess.name, name: codeSess.name, isOwner: false };
    if (!idToken || !db) return { ok: false, role: null };
    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        const resolvedName = await resolveDisplayName(decoded);
        const userDoc = await db.collection('users').doc(decoded.uid).get();
        const dbRole = userDoc.exists ? userDoc.data().role : null;
        const isOwner = isOwnerIdentity(decoded.uid, resolvedName);

        let role = null;
        if (isOwner || dbRole === "admin") role = "admin";
        else if (dbRole === "moderator") role = "moderator";

        return { ok: role !== null, role, uid: decoded.uid, name: resolvedName, isOwner };
    } catch (e) {
        console.error("Token verification failed:", e.message);
        return { ok: false, role: null };
    }
}

// Backwards-compatible helper: true if the caller is admin OR moderator
async function verifyAdmin(idToken) {
    const { ok, role, uid, name } = await verifyRole(idToken);
    return { ok, role, uid, name };
}

// Verifies a Firebase ID token for ANY logged-in user (no role required) —
// used by the friend-request system, which guests can't take part in
// since it needs a persistent account.
async function verifyUser(idToken) {
    if (!idToken || !db) return { ok: false };
    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        const name = await resolveDisplayName(decoded);
        if (!name) return { ok: false };
        return { ok: true, uid: decoded.uid, name };
    } catch (e) {
        return { ok: false };
    }
}

// Exact-match lookup (by username or displayName) — used for both role
// checks and the friend-search feature.
async function findUserByUsername(username) {
    if (!username || !db) return null;
    try {
        let snap = await db.collection('users').where('username', '==', username).limit(1).get();
        if (snap.empty) snap = await db.collection('users').where('displayName', '==', username).limit(1).get();
        if (snap.empty) return null;
        const data = snap.docs[0].data();
        return { uid: snap.docs[0].id, username: data.username || data.displayName, lastSeen: data.lastSeen || null };
    } catch (e) {
        console.error("User lookup failed:", e.message);
        return null;
    }
}

// Sends a web push notification to a username's saved subscription (if any).
// Silently does nothing if push isn't configured or the user never subscribed.
async function sendPushToUser(username, payload) {
    if (!db || !VAPID_PUBLIC_KEY) return;
    try {
        let snap = await db.collection('users').where('username', '==', username).limit(1).get();
        if (snap.empty) snap = await db.collection('users').where('displayName', '==', username).limit(1).get();
        if (snap.empty) return;
        const sub = snap.docs[0].data().pushSubscription;
        if (!sub) return;
        await webpush.sendNotification(sub, JSON.stringify(payload)).catch(err => {
            if (err.statusCode === 410 || err.statusCode === 404) {
                // Subscription expired or was revoked by the browser — clean it up
                snap.docs[0].ref.update({ pushSubscription: admin.firestore.FieldValue.delete() }).catch(() => {});
            } else {
                console.error('Push send failed:', err.message);
            }
        });
    } catch (e) {
        console.error('sendPushToUser failed:', e.message);
    }
}

// Save a push subscription for the logged-in user (called from the browser
// after they grant notification permission).
app.post('/api/save-push-subscription', async (req, res) => {
    const { idToken, subscription } = req.body;
    const me = await verifyUser(idToken);
    if (!me.ok || !subscription || !db) return res.status(401).json({ ok: false });
    // Only real browser push services are accepted (blocks using this server to call arbitrary URLs)
    let cleanSub = null;
    try {
        const u = new URL(String(subscription.endpoint || ''));
        const okHost = u.protocol === 'https:' && (
            u.hostname === 'fcm.googleapis.com' || u.hostname === 'updates.push.services.mozilla.com' ||
            u.hostname.endsWith('.push.services.mozilla.com') || u.hostname.endsWith('.push.apple.com') ||
            u.hostname.endsWith('.notify.windows.com'));
        const k = subscription.keys || {};
        if (okHost && u.href.length < 800 && typeof k.p256dh === 'string' && typeof k.auth === 'string' && k.p256dh.length < 200 && k.auth.length < 100) {
            cleanSub = { endpoint: u.href, keys: { p256dh: k.p256dh, auth: k.auth } };
        }
    } catch (e) { /* invalid URL */ }
    if (!cleanSub) return res.status(400).json({ ok: false });
    try {
        await db.collection('users').doc(me.uid).set({ pushSubscription: cleanSub }, { merge: true });
        res.json({ ok: true });
    } catch (e) {
        console.error("Saving push subscription failed:", e.message);
        res.status(500).json({ ok: false });
    }
});

app.get('/vapid-public-key', (req, res) => {
    res.json({ publicKey: VAPID_PUBLIC_KEY || '' });
});

// Looks up the role of a chat username (by Firestore `username`/`displayName` field),
// so staff-protection rules (e.g. "admins can't ban other admins") can be enforced
// even though the chat itself only knows people by their display name.
async function getRoleByUsername(username) {
    if (!username) return null;
    // Owner role is UID-only; display-name matches never grant staff privileges.
    if (!db) return null;
    try {
        let snap = await db.collection('users').where('username', '==', username).limit(1).get();
        if (snap.empty) snap = await db.collection('users').where('displayName', '==', username).limit(1).get();
        if (snap.empty) return null;
        if (OWNER_UIDS.includes(snap.docs[0].id)) return "admin";
        const role = snap.docs[0].data().role;
        return role === "admin" ? "admin" : (role === "moderator" ? "moderator" : "user");
    } catch (e) {
        console.error("Role lookup failed:", e.message);
        return null;
    }
}

// ==================================================
// Reports + audit log
// recentMessages keeps the last messages the SERVER saw, so a report uses the
// server's copy of who wrote what — a reporter can't invent a message.
// ==================================================
const recentMessages = new Map(); // msgId -> { user, msg, mediaType, at }
const reactionsByMsg = new Map(); // msgId -> Map(username -> emoji)  (one reaction per person per message)
const reactionLog = new Map();    // socket.id -> timestamps (anti-spam)
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
function reactionSummary(msgId) {
    const out = {};
    const m = reactionsByMsg.get(String(msgId));
    if (m) for (const [user, emoji] of m) (out[emoji] = out[emoji] || []).push(user);
    return out;
}
function rememberMessage(d) {
    if (!d || !d.id) return;
    recentMessages.set(String(d.id), { user: d.user, msg: String(d.msg || '').slice(0, 500), mediaType: d.mediaType || null, at: Date.now() });
    if (recentMessages.size > 300) {
        const oldest = recentMessages.keys().next().value;
        recentMessages.delete(oldest);
        reactionsByMsg.delete(oldest);
    }
}
const auditBuffer = [];
function audit(action, actor, target, details) {
    const e = { action, actor: actor || 'unknown', target: target || null, details: details || null, at: Date.now() };
    auditBuffer.unshift(e);
    if (auditBuffer.length > 200) auditBuffer.pop();
    if (db) db.collection('auditLog').add(e).catch(() => {});
}
const reportsMem = [];            // fallback when Firestore isn't available
const reportKeys = new Set();     // reporter|msgId -> one report per person per message
const reportLog = new Map();      // socket.id -> timestamps (anti report-spam)
const REPORT_REASONS = ['spam', 'harassment', 'hate', 'inappropriate', 'other'];

async function nameFromToken(idToken, claimed) {
    const codeSess = getCodeSession(idToken);
    if (codeSess) return codeSess.name;
    if (idToken && db) {
        try { return await resolveDisplayName(await admin.auth().verifyIdToken(idToken)); } catch (e) { return null; }
    }
    return /^Guest_\d{4}$/.test(String(claimed || '')) ? claimed : null;
}

// ---- Avatars (emoji + colour). Names -> avatar, cached; persisted on users/{uid}.avatar ----
const AVATAR_EMOJIS = ["😀", "😎", "🤩", "😇", "🥳", "🤓", "😈", "🤖", "👻", "👽", "🦊", "🐱", "🐶", "🐼", "🦁", "🐸", "🐵", "🦄", "🔥", "⚡", "🌙", "🍀", "🎮", "🚀"];
const AVATAR_COLORS = ["#0a84ff", "#30d158", "#ff9f0a", "#ff453a", "#bf5af2", "#64d2ff", "#ff375f", "#ffd60a"];
const avatarCache = new Map(); // username -> {e,c} | null
const avatarIpLog = new Map();
const avatarBudget = { start: 0, used: 0 };
const avatarCooldown = new Map();
function cleanAvatar(a) {
    if (!a || !AVATAR_EMOJIS.includes(a.e) || !AVATAR_COLORS.includes(a.c)) return null;
    return { e: a.e, c: a.c };
}
async function avatarFor(name) {
    if (!name) return null;
    if (avatarCache.has(name)) return avatarCache.get(name);
    let av = null;
    if (db && !/^Guest_\d{4}$/.test(name)) {
        try {
            let snap = await db.collection('users').where('username', '==', name).limit(1).get();
            if (snap.empty) snap = await db.collection('users').where('displayName', '==', name).limit(1).get();
            if (!snap.empty) av = cleanAvatar(snap.docs[0].data().avatar);
        } catch (e) {}
    }
    if (avatarCache.size > 2000) avatarCache.clear();
    avatarCache.set(name, av);
    return av;
}

// ---- Admin statistics: counted in memory, flushed to Firestore (stats/{YYYY-MM-DD}) every minute ----
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
function newStat() {
    return {
        day: dayKey(), messages: 0, reports: 0, reactions: 0, media: 0, peak: 0,
        hours: new Array(24).fill(0), users: new Set(), top: new Map(),
        flushed: { messages: 0, reports: 0, reactions: 0, media: 0, hours: new Array(24).fill(0), users: new Set() }
    };
}
let stat = newStat();
function rollStat() {
    if (stat.day !== dayKey()) { const old = stat; stat = newStat(); flushStats(old); }
}
function statMessage(user, mediaType) {
    rollStat();
    stat.messages++;
    stat.hours[new Date().getUTCHours()]++;
    stat.users.add(user);
    stat.top.set(user, (stat.top.get(user) || 0) + 1);
    if (mediaType) stat.media++;
}
async function flushStats(s = stat) {
    if (!db) return;
    const FV = admin.firestore.FieldValue;
    const d = {}; let any = false;
    for (const k of ['messages', 'reports', 'reactions', 'media']) {
        const dl = s[k] - s.flushed[k];
        if (dl) { d[k] = FV.increment(dl); s.flushed[k] = s[k]; any = true; }
    }
    const hours = {};
    s.hours.forEach((v, i) => { const dl = v - s.flushed.hours[i]; if (dl) { hours[i] = FV.increment(dl); s.flushed.hours[i] = v; any = true; } });
    if (Object.keys(hours).length) d.hours = hours;
    const fresh = [...s.users].filter(u => !s.flushed.users.has(u)).slice(0, 400);
    if (fresh.length) { d.users = FV.arrayUnion(...fresh); fresh.forEach(u => s.flushed.users.add(u)); any = true; }
    if (!any) return;
    d.day = s.day;
    try { await db.collection('stats').doc(s.day).set(d, { merge: true }); }
    catch (e) { console.error('stats flush failed:', e.message); }
}
setInterval(() => { rollStat(); flushStats(); }, 60 * 1000);
process.on('SIGTERM', async () => { try { await flushStats(); } catch (e) {} process.exit(0); });

// ---- Rooms + 1-hour message history ----
// Fixed list of rooms (edit here to rename/add). Messages are kept for 1 hour only,
// in memory and (text only) in Firestore `chatHistory`, so a restart doesn't wipe the last hour.
const ROOMS = [
    { id: 'general', name: 'General', icon: '💬' },
    { id: 'gaming',  name: 'Gaming',  icon: '🎮' },
    { id: 'study',   name: 'Study',   icon: '📚' },
    { id: 'music',   name: 'Music',   icon: '🎵' }
];
const ROOM_IDS = ROOMS.map(r => r.id);
const HISTORY_MS = 60 * 60 * 1000;
const HISTORY_MAX = 150;          // per room
const MEDIA_KEEP_MAX = 60000;     // chars of media data we keep in history; bigger media becomes a placeholder
const history = new Map(ROOM_IDS.map(id => [id, []])); // room -> [{ data, at }]
const histDocId = (id) => String(id).replace(/[\/\s]/g, '_').slice(0, 100);

function pruneHistory() {
    const cut = Date.now() - HISTORY_MS;
    for (const [room, arr] of history) {
        const i = arr.findIndex(e => e.at >= cut);
        history.set(room, (i === -1 ? [] : arr.slice(i)).slice(-HISTORY_MAX));
    }
}
function storeHistory(data) {
    const copy = Object.assign({}, data);
    delete copy.senderId;
    if (copy.mediaType && copy.mediaType !== 'sticker' && String(copy.mediaUrl || '').length > MEDIA_KEEP_MAX) {
        copy.mediaType = null; copy.mediaUrl = null; copy.msg = '📎 Media (too large to keep in history)';
    }
    const arr = history.get(copy.room) || [];
    arr.push({ data: copy, at: Date.now() });
    history.set(copy.room, arr.slice(-HISTORY_MAX));
    if (db && !copy.mediaType) {
        db.collection('chatHistory').doc(histDocId(copy.id))
            .set({ data: JSON.parse(JSON.stringify(copy)), room: copy.room, at: Date.now() })
            .catch(() => {});
    }
}
function removeFromHistory(msgId) {
    for (const [room, arr] of history) history.set(room, arr.filter(e => String(e.data.id) !== String(msgId)));
    if (db) db.collection('chatHistory').doc(histDocId(msgId)).delete().catch(() => {});
}
function editInHistory(msgId, newText) {
    for (const arr of history.values()) arr.forEach(e => { if (String(e.data.id) === String(msgId)) e.data.msg = newText; });
    if (db) db.collection('chatHistory').doc(histDocId(msgId)).update({ 'data.msg': newText }).catch(() => {});
}
async function purgeHistoryDocs(olderThan) {
    if (!db) return;
    try {
        for (let i = 0; i < 5; i++) {
            const q = olderThan ? db.collection('chatHistory').where('at', '<', olderThan) : db.collection('chatHistory');
            const snap = await q.limit(400).get();
            if (snap.empty) break;
            const batch = db.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
            if (snap.size < 400) break;
        }
    } catch (e) { console.error('history purge failed:', e.message); }
}
function clearAllHistory() {
    for (const id of ROOM_IDS) history.set(id, []);
    purgeHistoryDocs(null);
}
async function loadHistory() {
    if (!db) return;
    try {
        const snap = await db.collection('chatHistory').where('at', '>', Date.now() - HISTORY_MS).orderBy('at', 'asc').limit(600).get();
        snap.docs.forEach(d => {
            const x = d.data();
            if (!x || !x.data || !history.has(x.room)) return;
            history.get(x.room).push({ data: x.data, at: x.at });
            rememberMessage(x.data); // so reports still work on messages from before a restart
        });
        pruneHistory();
        console.log('📜 chat history loaded from Firestore');
    } catch (e) { console.error('history load failed:', e.message); }
}
setInterval(pruneHistory, 60 * 1000);
setInterval(() => purgeHistoryDocs(Date.now() - HISTORY_MS), 10 * 60 * 1000);
setTimeout(loadHistory, 1500);

function sendHistory(socket, room) {
    pruneHistory();
    const items = (history.get(room) || []).map(e => e.data);
    socket.emit('chat-history', { room, messages: items });
    items.forEach(m => {
        const r = reactionSummary(m.id);
        if (Object.keys(r).length) socket.emit('reaction-update', { msgId: String(m.id), reactions: r });
    });
}

// Push to people who were replied to / @mentioned and aren't looking at that room right now
function isViewingRoom(username, room) {
    for (const [sid, uname] of socketUsers.entries()) {
        if (uname !== username) continue;
        const s = io.sockets.sockets.get(sid);
        if (s && s.data && s.data.room === room) return true;
    }
    return false;
}
function notifyMentions(d) {
    try {
        const targets = new Set();
        if (d.replyTo && d.replyTo.user) targets.add(String(d.replyTo.user));
        const re = /@([\w.\-]{2,30})/g; let m;
        while ((m = re.exec(String(d.msg || '')))) targets.add(m[1]);
        targets.delete(d.user);
        const text = d.mediaType ? '[media]' : String(d.msg || '');
        [...targets].filter(t => !/^Guest_\d{4}$/.test(t)).slice(0, 3).forEach(t => {
            if (isViewingRoom(t, d.room)) return;
            const room = ROOMS.find(r => r.id === d.room);
            sendPushToUser(t, {
                title: `${d.user} in ${room ? room.name : 'chat'}`,
                body: text.length > 100 ? text.slice(0, 97) + '…' : text,
                tag: `mention-${t}`, url: '/'
            });
        });
    } catch (e) { console.error('notifyMentions failed:', e.message); }
}

// ---- User feedback (6-star rating + optional comment) ----
const feedbackMem = [];            // fallback / recent cache
const feedbackLog = new Map();     // socket.id -> timestamps (anti-spam)
const FEEDBACK_SOURCES = ['logout', 'exit', 'return', 'menu'];
async function loadFeedback() {
    let list = feedbackMem.slice();
    if (db) {
        try {
            const snap = await db.collection('feedback').orderBy('createdAt', 'desc').limit(200).get();
            list = snap.docs.map(d => d.data());
        } catch (e) { console.error('feedback read failed:', e.message); }
    }
    const dist = [0, 0, 0, 0, 0, 0];
    list.forEach(f => { if (f.rating >= 1 && f.rating <= 6) dist[f.rating - 1]++; });
    const count = dist.reduce((a, b) => a + b, 0);
    const avg = count ? dist.reduce((sum, n, i) => sum + n * (i + 1), 0) / count : null;
    const latest = list.filter(f => f.comment).sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);
    return { count, avg, dist, latest };
}

// ==================================================
// AI endpoint (/api/gemini → Groq). Every call costs money, so it is protected:
//  • must be logged in (Firebase ID token in the Authorization header)
//  • per-IP, per-user (per minute + per day) and a global daily cap (circuit breaker)
//  • prompt length and answer length are capped
// Tune with env vars: AI_PER_MIN, AI_PER_DAY, AI_GLOBAL_PER_DAY
// ==================================================
const AI_PER_MIN = Number(process.env.AI_PER_MIN) || 6;
const AI_PER_DAY = Number(process.env.AI_PER_DAY) || 60;
const AI_GLOBAL_PER_DAY = Number(process.env.AI_GLOBAL_PER_DAY) || 1000;
const AI_MAX_PROMPT = 2000;
const aiIpLog = new Map(), aiUserMin = new Map(), aiUserDay = new Map();
let aiGlobal = { day: dayKey(), n: 0 };
function hitLimit(map, key, windowMs, max) {
    const now = Date.now();
    const arr = (map.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) { map.set(key, arr); return true; }
    arr.push(now); map.set(key, arr);
    return false;
}
setInterval(() => {
    const now = Date.now();
    for (const [m, win] of [[aiIpLog, 60000], [aiUserMin, 60000], [aiUserDay, 86400000]]) {
        for (const [k, arr] of m) { if (!arr.length || now - arr[arr.length - 1] > win) m.delete(k); }
    }
}, 10 * 60 * 1000);

app.post('/api/gemini', async (req, res) => {
    if (!apiKey) return res.status(503).json({ reply: 'The AI assistant is not available right now.' });
    // 1) cheap IP limit first, so token verification can't be spammed
    if (hitLimit(aiIpLog, req.ip, 60000, 30)) return res.status(429).json({ reply: '⏳ Too many requests — try again in a minute.' });
    // 2) login required
    const authz = String(req.headers.authorization || '');
    const token = authz.startsWith('Bearer ') ? authz.slice(7) : null;
    if (!token || !db) return res.status(401).json({ reply: '🔒 Please log in to use the AI assistant.' });
    let decoded;
    try { decoded = await admin.auth().verifyIdToken(token); }
    catch (e) { return res.status(401).json({ reply: '🔒 Your session expired — please log in again.' }); }
    const reqDevice = parseCookies(req.headers.cookie).hdid;
    if ((decoded.name && blockedUsers.has(decoded.name)) || (reqDevice && bannedDevices.has(reqDevice))) return res.status(403).json({ reply: 'You are banned.' });
    // 3) input validation (free for us, so it doesn't count against the user's quota)
    const prompt = req.body && typeof req.body.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return res.status(400).json({ reply: 'Please type a question.' });
    if (prompt.length > AI_MAX_PROMPT) return res.status(400).json({ reply: `Your question is too long (max ${AI_MAX_PROMPT} characters).` });
    // 4) per-user limits
    if (hitLimit(aiUserMin, decoded.uid, 60000, AI_PER_MIN)) return res.status(429).json({ reply: `⏳ Slow down — max ${AI_PER_MIN} AI questions per minute.` });
    if (hitLimit(aiUserDay, decoded.uid, 86400000, AI_PER_DAY)) return res.status(429).json({ reply: `You reached today's limit of ${AI_PER_DAY} AI questions. Come back tomorrow.` });
    // 5) global daily circuit breaker
    if (aiGlobal.day !== dayKey()) aiGlobal = { day: dayKey(), n: 0 };
    if (aiGlobal.n >= AI_GLOBAL_PER_DAY) return res.status(503).json({ reply: 'The AI assistant reached its daily limit. Try again tomorrow.' });
    aiGlobal.n++;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
        const apiResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({
                model: 'openai/gpt-oss-20b',
                max_completion_tokens: 800,
                messages: [{ role: 'user', content: prompt }]
            })
        });
        const data = await apiResponse.json();
        if (data.choices && data.choices[0] && data.choices[0].message) {
            res.json({ reply: data.choices[0].message.content });
        } else {
            console.error('Groq error:', data.error ? data.error.message : 'invalid response');
            res.status(502).json({ reply: 'The AI had a problem answering. Please try again.' });
        }
    } catch (error) {
        console.error('AI fetch failed:', error.message);
        res.status(502).json({ reply: 'The AI is not reachable right now. Please try again.' });
    } finally {
        clearTimeout(timer);
    }
});

// ==================================================
// Moderation state: timed mutes, permanent bans, chat lock, pinned message
// ==================================================
const mutedUsers = new Map();     // username -> expiresAt (timestamp ms)
const muteTimers = new Map();     // username -> setTimeout handle
const blockedUsers = new Set();   // username -> permanently banned
const bannedDevices = new Map();  // deviceId -> { name, at } — stops a banned person re-entering as a new guest

// Bans are saved in Firestore (serverState/bans, server-only) so a Render restart doesn't unban everybody
let bansSaveTimer = null;
function saveBans() {
    if (!db) return;
    clearTimeout(bansSaveTimer);
    bansSaveTimer = setTimeout(() => {
        db.collection('serverState').doc('bans').set({
            users: [...blockedUsers].slice(0, 5000),
            devices: Object.fromEntries([...bannedDevices].slice(0, 5000)),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }).catch(e => console.error('Could not save bans:', e.message));
    }, 500);
}
async function loadBans() {
    if (!db) return;
    try {
        const snap = await db.collection('serverState').doc('bans').get();
        if (snap.exists) {
            const d = snap.data();
            (d.users || []).forEach(u => blockedUsers.add(u));
            Object.entries(d.devices || {}).forEach(([id, v]) => bannedDevices.set(id, v));
            console.log(`🔨 Bans loaded: ${blockedUsers.size} names, ${bannedDevices.size} devices`);
        }
    } catch (e) { console.error('Could not load bans:', e.message); }
}
loadBans();

function deviceIdsFromSocket(socket) {
    const ids = new Set();
    const fromPage = socket.handshake.auth && socket.handshake.auth.deviceId;
    if (typeof fromPage === 'string' && DEVICE_ID_RE.test(fromPage)) ids.add(fromPage);
    const fromCookie = parseCookies(socket.handshake.headers.cookie).hdid;
    if (fromCookie && DEVICE_ID_RE.test(fromCookie)) ids.add(fromCookie);
    return [...ids];
}
function isDeviceBanned(ids) { return ids.some(id => bannedDevices.has(id)); }
function banDevices(ids, name) {
    ids.forEach(id => bannedDevices.set(id, { name, at: Date.now() }));
}

// Mutes follow the browser too (not only the name), otherwise re-entering as a new Guest_#### ends the mute
const mutedDevices = new Map(); // deviceId -> { name, expiresAt }
function muteDevices(ids, name, expiresAt) { ids.forEach(id => mutedDevices.set(id, { name, expiresAt })); }
function unmuteDevicesOf(name) {
    for (const [id, m] of mutedDevices.entries()) if (m.name === name) mutedDevices.delete(id);
}
// Latest mute expiry that applies to this name OR to this socket's device (0 = not muted)
function muteExpiryFor(name, socket) {
    const now = Date.now();
    let exp = mutedUsers.get(name) || 0;
    for (const id of (socket && socket.data && socket.data.deviceIds) || []) {
        const m = mutedDevices.get(id);
        if (!m) continue;
        if (m.expiresAt <= now) { mutedDevices.delete(id); continue; }
        if (m.expiresAt > exp) exp = m.expiresAt;
    }
    return exp > now ? exp : 0;
}
const socketUsers = new Map();    // socket.id -> username
const usernameSockets = new Map(); // username -> Set of socket.id (supports multiple tabs/devices)
let onlineUsersCount = 0;

// -- DM helpers --------------------------------------------------
function addUsernameSocket(username, socketId) {
    if (!usernameSockets.has(username)) usernameSockets.set(username, new Set());
    usernameSockets.get(username).add(socketId);
}
function removeUsernameSocket(username, socketId) {
    const set = usernameSockets.get(username);
    if (!set) return;
    set.delete(socketId);
    if (set.size === 0) usernameSockets.delete(username);
}
function isUserOnline(username) {
    return usernameSockets.has(username) && usernameSockets.get(username).size > 0;
}

// -- Basic rate limiting (anti-spam) ------------------------------
// Sliding window per socket: max MESSAGES within WINDOW_MS.
const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 10000;
const rateLimitLog = new Map(); // socket.id -> array of timestamps

// -- DM presence (for "should we send a push?" decisions) ---------
// socket.id -> { partner: username|null, focused: boolean }
// A push is skipped only when the recipient has that EXACT conversation
// open AND their tab/app is in the foreground — same rule WhatsApp/Messenger
// use, so being merely "online" elsewhere no longer silences notifications.
const activeDMView = new Map();
function isUserActivelyViewingDM(username, partnerUsername) {
    const sockets = usernameSockets.get(username);
    if (!sockets) return false;
    for (const id of sockets) {
        const view = activeDMView.get(id);
        if (view && view.partner === partnerUsername && view.focused) return true;
    }
    return false;
}
function isRateLimited(socketId) {
    const now = Date.now();
    const arr = (rateLimitLog.get(socketId) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    arr.push(now);
    rateLimitLog.set(socketId, arr);
    return arr.length > RATE_LIMIT_MAX;
}
let chatLocked = false;           // when true, only admins/mods can send messages
const pinnedByRoom = new Map();   // room -> { id, user, text }
const modClearCooldowns = new Map(); // uid -> next-allowed-timestamp (ms) for moderators clearing chat
const CLEAR_COOLDOWN_MS = 5 * 60 * 1000;
const modUnmuteCooldowns = new Map(); // uid -> next-allowed-timestamp (ms) for moderators unmuting someone
const UNMUTE_COOLDOWN_MS = 5 * 60 * 1000;

function getStatusLists() {
    // Clean up any expired mutes before broadcasting
    const now = Date.now();
    for (const [user, expiresAt] of mutedUsers.entries()) {
        if (expiresAt <= now) mutedUsers.delete(user);
    }
    return {
        muted: [...mutedUsers.entries()].map(([username, expiresAt]) => ({ username, expiresAt })),
        banned: [...blockedUsers],
        // The real source of truth for "online" — an actual live socket connection,
        // not a Firestore flag that mobile browsers often fail to clear on close/backgrounding.
        online: [...new Set(socketUsers.values())]
    };
}

function broadcastStatusLists() {
    io.emit('status-lists', getStatusLists());
}

function scheduleAutoUnmute(username, ms) {
    if (muteTimers.has(username)) clearTimeout(muteTimers.get(username));
    const timer = setTimeout(() => {
        mutedUsers.delete(username);
        unmuteDevicesOf(username);
        muteTimers.delete(username);
        io.emit('system-msg', { text: `Mute expired for: ${username}`, kind: 'info' });
        broadcastStatusLists();
    }, ms);
    muteTimers.set(username, timer);
}

function performChatClear(by) {
    reactionsByMsg.clear();
    clearAllHistory();
    audit('clear-chat', by);
    pinnedByRoom.clear();
    io.emit('chat-cleared', { by: by || 'Admin' });
    for (const r of ROOMS) io.to(r.id).emit('pinned-message-update', pinnedByRoom.get(r.id) || null);
}

// Kicks every socket registered under this username (used on ban)
function kickUserSockets(username, reason) {
    for (const [socketId, uname] of socketUsers.entries()) {
        if (uname === username) {
            const s = io.sockets.sockets.get(socketId);
            if (s) {
                s.emit('you-are-banned', { reason });
                s.disconnect(true);
            }
            socketUsers.delete(socketId);
        }
    }
}

// ==================================================
// Input validation for everything that gets broadcast to other users.
// The client is never trusted: only whitelisted fields, strict types/lengths.
// ==================================================
const MEDIA_TYPES = ['image', 'video', 'audio', 'sticker'];
const MAX_MSG_LEN = 2000;
const CLOUDINARY_CLOUD = process.env.CLOUDINARY_CLOUD_NAME || 'awyxkuzz';
const SAFE_URL_RE = /^[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%]+$/; // no quotes, spaces or angle brackets
function cleanStr(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function isSafeId(v) { return typeof v === 'string' && /^[\w.\-]{1,80}$/.test(v); }
function isSafeMediaUrl(u) {
    if (typeof u !== 'string' || u.length > 700 || !SAFE_URL_RE.test(u)) return false;
    try {
        const x = new URL(u);
        return x.protocol === 'https:' && x.hostname === 'res.cloudinary.com' && x.pathname.startsWith('/' + CLOUDINARY_CLOUD + '/');
    } catch (e) { return false; }
}
// Returns a clean { id, msg, mediaType?, mediaUrl?, sticker?, replyTo? } or null if invalid
function sanitizeChatPayload(d) {
    const out = {
        id: isSafeId(d.id) ? d.id : `msg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        msg: cleanStr(d.msg, MAX_MSG_LEN)
    };
    if (d.mediaType) {
        if (!MEDIA_TYPES.includes(d.mediaType)) return null;
        out.mediaType = d.mediaType;
        if (d.mediaType === 'sticker') {
            out.sticker = cleanStr(d.sticker, 16);
            if (!out.sticker || /[<>&"'`]/.test(out.sticker)) return null;
        } else {
            if (!isSafeMediaUrl(d.mediaUrl)) return null;
            out.mediaUrl = d.mediaUrl;
        }
    } else if (!out.msg.trim()) {
        return null;
    }
    if (d.replyTo && typeof d.replyTo === 'object') {
        out.replyTo = {
            id: isSafeId(String(d.replyTo.id || '')) ? String(d.replyTo.id) : '',
            user: cleanStr(d.replyTo.user, 40),
            text: cleanStr(d.replyTo.text, 200)
        };
    }
    return out;
}
// A socket may only act as a username it proved it owns (verified token), or a Guest_#### name.
async function tokenOwnsUsername(idToken, username) {
    const codeSess = getCodeSession(idToken);
    if (codeSess) return codeSess.name === username;
    if (!idToken || !db || typeof username !== 'string') return false;
    try {
        const d = await admin.auth().verifyIdToken(idToken);
        if ((await resolveDisplayName(d)) === username) return true;
        // Token claims can be stale right after a rename — fall back to the stored profile
        const doc = await db.collection('users').doc(d.uid).get();
        const u = doc.exists ? doc.data() : null;
        if (!u || (u.username !== username && u.displayName !== username)) return false;
        return !!(await vetDisplayName(d.uid, username));
    } catch (e) { return false; }
}

io.on('connection', (socket) => {
    // Wrap every handler: errors are caught, and a missing/null first argument becomes {} for handlers
    // that destructure it (otherwise one bad event from any visitor could crash the server).
    const rawOn = socket.on.bind(socket);
    socket.on = (ev, fn) => rawOn(ev, async (...args) => {
        try {
            if (ev !== 'disconnect' && (args[0] === null || args[0] === undefined) && /^(async\s*)?\(\s*\{/.test(String(fn))) args[0] = {};
            await fn(...args);
        } catch (e) { console.error('handler error [' + ev + ']:', e && e.message); }
    });
    // Limit simultaneous connections per IP (connection flooding)
    const ownIp = clientIpOf(socket);
    const ipCount = (socketsPerIp.get(ownIp) || 0) + 1;
    socketsPerIp.set(ownIp, ipCount);
    socket.data.ip = ownIp;
    socket.once('disconnect', () => {
        const c = (socketsPerIp.get(ownIp) || 1) - 1;
        if (c <= 0) socketsPerIp.delete(ownIp); else socketsPerIp.set(ownIp, c);
    });
    if (ipCount > MAX_SOCKETS_PER_IP) { socket.disconnect(true); return; }
    socket.data.deviceIds = deviceIdsFromSocket(socket);
    if (isDeviceBanned(socket.data.deviceIds)) {
        socket.emit('you-are-banned', { reason: 'You are banned from this chat.' });
        socket.disconnect(true);
        return;
    }
    socket.data.room = 'general';
    socket.join('general');
    socket.emit('rooms', ROOMS);
    onlineUsersCount++;
    rollStat(); if (onlineUsersCount > stat.peak) stat.peak = onlineUsersCount;
    io.emit('update-online', onlineUsersCount);

    // Send current state to the newly connected client
    socket.emit('status-lists', getStatusLists());
    socket.emit('chat-lock-status', { locked: chatLocked });
    socket.emit('pinned-message-update', pinnedByRoom.get('general') || null);

    // Client registers its username right after entering the chat,
    // so bans can be enforced immediately even for already-connected users
    socket.on('register-user', async ({ username, idToken } = {}) => {
        if (!username || typeof username !== 'string' || username.length > 40) return;
        // Without this check anyone could register as "Alice" and read/send her DMs
        const isGuestName = /^Guest_\d{4}$/.test(username);
        if (!isGuestName && !(await tokenOwnsUsername(idToken, username))) return;
        if (blockedUsers.has(username)) {
            banDevices(socket.data.deviceIds || [], username);
            saveBans();
            socket.emit('you-are-banned', { reason: 'You are banned from this chat.' });
            socket.disconnect(true);
            return;
        }
        socketUsers.set(socket.id, username);
        addUsernameSocket(username, socket.id);
        broadcastStatusLists();
    });

    // Fired when a logged-in user changes their username from the profile panel.
    // Without this, renaming was an easy way to escape an active mute/ban
    // (the moderation state is keyed by username), so we carry the
    // mute/ban status over from the old name to the new one.
    socket.on('rename-user', async ({ oldUsername, newUsername, idToken }) => {
        if (!oldUsername || !newUsername || oldUsername === newUsername) return;
        if (typeof oldUsername !== 'string' || typeof newUsername !== 'string' || newUsername.length > 40) return;
        // You can only rename the identity THIS socket proved earlier, and only to a name your account owns
        if (socketUsers.get(socket.id) !== oldUsername) return;
        if (!(await tokenOwnsUsername(idToken, newUsername))) return;

        if (blockedUsers.has(oldUsername)) {
            blockedUsers.delete(oldUsername);
            blockedUsers.add(newUsername);
            for (const v of bannedDevices.values()) if (v && v.name === oldUsername) v.name = newUsername;
            saveBans();
        }

        if (mutedUsers.has(oldUsername)) {
            const expiresAt = mutedUsers.get(oldUsername);
            mutedUsers.delete(oldUsername);
            mutedUsers.set(newUsername, expiresAt);
            for (const m of mutedDevices.values()) if (m.name === oldUsername) m.name = newUsername;
            const remainingMs = expiresAt - Date.now();
            if (remainingMs > 0) scheduleAutoUnmute(newUsername, remainingMs);
        }

        removeUsernameSocket(oldUsername, socket.id);
        socketUsers.set(socket.id, newUsername);
        addUsernameSocket(newUsername, socket.id);
        broadcastStatusLists();

        if (blockedUsers.has(newUsername)) {
            kickUserSockets(newUsername, 'You have been banned by an admin.');
        }
    });

    socket.on('chat-message', async (data) => {
        if (!data || typeof data !== 'object') return;
        if (isRateLimited(socket.id)) {
            return socket.emit('system-msg', { text: "You're sending messages too fast — slow down a bit.", kind: 'error' });
        }
        // Identity comes from the verified token (or the Guest_#### pattern), never from the
        // client-sent name — otherwise anyone could post as "Hamma" or dodge a mute/ban.
        let verifiedName = null;
        const codeSess = getCodeSession(data.idToken);
        if (codeSess) {
            verifiedName = codeSess.name;
        } else if (data.idToken && db) {
            try { verifiedName = await resolveDisplayName(await admin.auth().verifyIdToken(data.idToken)); } catch (e) { verifiedName = null; }
        } else if (/^Guest_\d{4}$/.test(String(data.user || ''))) {
            verifiedName = data.user;
        }
        if (!verifiedName || socketUsers.get(socket.id) !== verifiedName) {
            return socket.emit('system-msg', { text: 'Could not verify your identity — please log in again.', kind: 'error' });
        }
        const staffToken = data.idToken;
        const clean = sanitizeChatPayload(data); // whitelist fields: no raw client object is ever broadcast
        if (!clean) {
            return socket.emit('system-msg', { text: 'That message could not be sent (invalid content).', kind: 'error' });
        }
        data = clean;
        data.user = verifiedName;
        data.senderId = socket.id; // server decides who "me" is, not the client
        data.avatar = await avatarFor(verifiedName); // server decides the avatar, not the client
        if (blockedUsers.has(data.user)) {
            return socket.emit('system-msg', { text: 'You are banned from sending messages.', kind: 'error' });
        }
        const expiresAt = muteExpiryFor(data.user, socket);
        if (expiresAt && expiresAt > Date.now()) {
            const remaining = Math.ceil((expiresAt - Date.now()) / 60000);
            return socket.emit('system-msg', { text: `You are muted, try again in ${remaining} minute(s).`, kind: 'error' });
        }
        if (chatLocked) {
            const { ok } = await verifyAdmin(staffToken);
            if (!ok) {
                return socket.emit('system-msg', { text: 'Chat is currently locked by an admin.', kind: 'error' });
            }
        }
        data.room = ROOM_IDS.includes(socket.data.room) ? socket.data.room : 'general'; // room comes from the server, not the client
        rememberMessage(data);
        statMessage(data.user, data.mediaType);
        storeHistory(data);
        io.to(data.room).emit('chat-message', data);
        io.emit('room-ping', { room: data.room });
        notifyMentions(data);
    });

    // ---- Feedback ------------------------------------------------
    socket.on('submit-feedback', async ({ rating, comment, source, idToken }) => {
        const r = Number(rating);
        if (!Number.isInteger(r) || r < 1 || r > 6) return;
        const now = Date.now();
        const log = (feedbackLog.get(socket.id) || []).filter(t => now - t < 60 * 60 * 1000);
        if (log.length >= 3) return;
        log.push(now); feedbackLog.set(socket.id, log);
        const user = (await nameFromToken(idToken, socketUsers.get(socket.id))) || 'anonymous';
        const doc = {
            rating: r,
            comment: String(comment || '').trim().slice(0, 500),
            user,
            source: FEEDBACK_SOURCES.includes(source) ? source : 'other',
            createdAt: now
        };
        feedbackMem.unshift(doc);
        if (feedbackMem.length > 100) feedbackMem.pop();
        if (db) db.collection('feedback').add(doc).catch(e => console.error('feedback save failed:', e.message));
        socket.emit('feedback-ack');
    });

    // ---- Statistics (admins only) ----------------------------------
    socket.on('get-stats', async ({ idToken }) => {
        const { ok, role } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return;
        rollStat();
        await flushStats();
        let days = [], registered = null, openReports = reportsMem.filter(r => r.status === 'open').length;
        if (db) {
            try {
                const snap = await db.collection('stats').orderBy('day', 'desc').limit(7).get();
                days = snap.docs.map(d => {
                    const x = d.data();
                    return {
                        day: x.day || d.id, messages: x.messages || 0, users: (x.users || []).length,
                        reports: x.reports || 0, reactions: x.reactions || 0, media: x.media || 0,
                        hours: Array.from({ length: 24 }, (_, i) => (x.hours && x.hours[i]) || 0)
                    };
                }).reverse();
            } catch (e) { console.error('stats read failed:', e.message); }
            try { registered = (await db.collection('users').count().get()).data().count; } catch (e) {}
            try { openReports += (await db.collection('reports').where('status', '==', 'open').get()).size; } catch (e) {}
        }
        const doc = days.find(d => d.day === stat.day);
        const today = doc ? Object.assign({ peak: stat.peak }, doc)
            : { day: stat.day, messages: stat.messages, users: stat.users.size, reports: stat.reports, reactions: stat.reactions, media: stat.media, hours: stat.hours, peak: stat.peak };
        const dayAgo = Date.now() - 86400000, actions = {};
        auditBuffer.filter(a => a.at > dayAgo).forEach(a => { actions[a.action] = (actions[a.action] || 0) + 1; });
        const now = Date.now();
        const feedback = await loadFeedback();
        socket.emit('stats-data', {
            today, days, online: usernameSockets.size, registered, openReports, actions, ownerUidsSet: OWNER_UIDS.length > 0, feedback,
            banned: blockedUsers.size, muted: [...mutedUsers.values()].filter(t => t > now).length,
            top: [...stat.top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
        });
    });

    // ---- Avatars -------------------------------------------------
    socket.on('set-avatar', async ({ avatar, idToken }) => {
        const av = cleanAvatar(avatar);
        if (!av) return;
        const now = Date.now();
        if (now - (avatarCooldown.get(socket.id) || 0) < 1500) return;
        avatarCooldown.set(socket.id, now);
        let name = null, uid = null;
        if (idToken && db) {
            try { const d = await admin.auth().verifyIdToken(idToken); name = await resolveDisplayName(d); uid = d.uid; } catch (e) {}
        } else if (/^Guest_\d{4}$/.test(String(socketUsers.get(socket.id) || ''))) {
            name = socketUsers.get(socket.id);
        }
        if (!name) return;
        avatarCache.set(name, av);
        if (uid && db) db.collection('users').doc(uid).set({ avatar: av }, { merge: true }).catch(() => {});
        io.emit('avatar-update', { user: name, avatar: av });
    });

    socket.on('get-avatar', async ({ idToken }) => {
        const name = await nameFromToken(idToken, socketUsers.get(socket.id));
        if (!name) return;
        socket.emit('avatar-update', { user: name, avatar: await avatarFor(name) });
    });

    socket.on('get-avatars', async ({ names }) => {
        if (!Array.isArray(names)) return;
        const now = Date.now();
        if (now - (socket.data.lastAvatarsAt || 0) < 1500) return;           // 1 call / 1.5s per socket
        socket.data.lastAvatarsAt = now;
        if (hitLimit(avatarIpLog, socket.data.ip || 'x', 60000, 20)) return; // 20 calls / min per IP
        const out = {};
        for (const n of names.slice(0, 40)) {
            if (typeof n !== 'string' || n.length > 40) continue;
            // Global budget of uncached lookups (each one costs Firestore reads)
            if (!avatarCache.has(n)) {
                if (now - avatarBudget.start > 60000) { avatarBudget.start = now; avatarBudget.used = 0; }
                if (avatarBudget.used >= 300) continue;
                avatarBudget.used++;
            }
            out[n] = await avatarFor(n);
        }
        socket.emit('avatars-bulk', out);
    });

    // ---- Rooms ---------------------------------------------------
    socket.on('join-room', ({ room }) => {
        if (!ROOM_IDS.includes(room)) return;
        if (socket.data.room !== room) {
            socket.leave(socket.data.room);
            socket.join(room);
            socket.data.room = room;
        }
        socket.emit('room-joined', { room });
        socket.emit('pinned-message-update', pinnedByRoom.get(room) || null);
        sendHistory(socket, room);
    });

    // ---- Reactions (one per person per message; same emoji again = remove) ----
    socket.on('react-message', async ({ msgId, emoji, idToken }) => {
        if (!ALLOWED_REACTIONS.includes(emoji) || msgId == null) return;
        const now = Date.now();
        const log = (reactionLog.get(socket.id) || []).filter(t => now - t < 10000);
        if (log.length >= 15) return;
        log.push(now); reactionLog.set(socket.id, log);

        const user = await nameFromToken(idToken, socketUsers.get(socket.id));
        if (!user) return;
        if (blockedUsers.has(user)) return;
        const exp = muteExpiryFor(user, socket);
        if (exp && exp > now) return; // muted people can't react either
        const key = String(msgId);
        if (!recentMessages.has(key)) return; // only messages the server actually saw

        let m = reactionsByMsg.get(key);
        if (!m) { m = new Map(); reactionsByMsg.set(key, m); }
        if (m.get(user) === emoji) m.delete(user); else { m.set(user, emoji); rollStat(); stat.reactions++; }
        if (!m.size) reactionsByMsg.delete(key);
        io.emit('reaction-update', { msgId: key, reactions: reactionSummary(key) });
    });

    // ---- Reports -------------------------------------------------
    socket.on('report-message', async ({ msgId, reason, idToken }) => {
        const now = Date.now();
        const log = (reportLog.get(socket.id) || []).filter(t => now - t < 10 * 60 * 1000);
        if (log.length >= 5) return socket.emit('system-msg', { text: "You've sent too many reports — try again later.", kind: 'error' });
        const reporter = await nameFromToken(idToken, socketUsers.get(socket.id));
        if (!reporter) return socket.emit('system-msg', { text: 'Could not verify your identity.', kind: 'error' });
        const msg = recentMessages.get(String(msgId));
        if (!msg) return socket.emit('system-msg', { text: 'This message is too old to report.', kind: 'error' });
        if (msg.user === reporter) return socket.emit('system-msg', { text: "You can't report your own message.", kind: 'error' });
        const key = reporter + '|' + msgId;
        if (reportKeys.has(key)) return socket.emit('system-msg', { text: 'You already reported this message.', kind: 'info' });
        reportKeys.add(key);
        rollStat(); stat.reports++;
        log.push(now); reportLog.set(socket.id, log);

        const report = {
            msgId: String(msgId), reportedUser: msg.user, text: msg.mediaType ? `[${msg.mediaType}]` : msg.msg,
            reason: REPORT_REASONS.includes(reason) ? reason : 'other', reporter, status: 'open', createdAt: now
        };
        if (db) {
            try { await db.collection('reports').add(report); } catch (e) { reportsMem.unshift(report); }
        } else { reportsMem.unshift(report); }
        socket.emit('system-msg', { text: '✅ Report sent. Thank you — staff will review it.', kind: 'info' });
        io.emit('reports-changed'); // no content, staff clients refetch
    });

    socket.on('get-reports', async ({ idToken }) => {
        const { ok } = await verifyRole(idToken);
        if (!ok) return;
        let list = reportsMem.filter(r => r.status === 'open');
        if (db) {
            try {
                const snap = await db.collection('reports').where('status', '==', 'open').limit(100).get();
                list = list.concat(snap.docs.map(d => Object.assign({ id: d.id }, d.data())));
            } catch (e) { console.error('get-reports failed:', e.message); }
        }
        list.sort((a, b) => b.createdAt - a.createdAt);
        socket.emit('reports-list', list.slice(0, 100));
    });

    socket.on('resolve-report', async ({ reportId, action, idToken }) => {
        const { ok, name } = await verifyRole(idToken);
        if (!ok || !reportId) return;
        const status = action === 'dismiss' ? 'dismissed' : 'actioned';
        const mem = reportsMem.find(r => r.id === reportId || r.msgId === reportId);
        if (mem) mem.status = status;
        if (db) { try { await db.collection('reports').doc(String(reportId)).update({ status, resolvedBy: name || null, resolvedAt: Date.now() }); } catch (e) {} }
        audit('report-' + status, name, null, String(reportId));
        io.emit('reports-changed');
    });

    socket.on('get-audit-log', async ({ idToken }) => {
        const { ok, role } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return; // admins only
        let list = auditBuffer.slice(0, 100);
        if (db) {
            try {
                const snap = await db.collection('auditLog').orderBy('at', 'desc').limit(100).get();
                if (!snap.empty) list = snap.docs.map(d => d.data());
            } catch (e) {}
        }
        socket.emit('audit-log', list);
    });

    // Relay typing status to everyone else (Instagram-style "X is typing…" indicator)
    socket.on('typing', () => {
        const username = socketUsers.get(socket.id);
        if (!username) return;
        socket.to(socket.data.room || 'general').emit('user-typing', { username });
    });

    socket.on('stop-typing', () => {
        const username = socketUsers.get(socket.id);
        if (!username) return;
        socket.to(socket.data.room || 'general').emit('user-stop-typing', { username });
    });

    // Delete a message — the message's own sender can delete it, and so can
    // an admin or moderator (same staff tier that can already mute/pin).
    // Regular viewers are only told a message was "deleted by an admin" when staff did it
    // (never which admin/moderator), so the client can tell that apart from a self-delete.
    // Exception: only Hamma admin / Othmani Hiba (the owners) can delete another admin's message —
    // a regular admin/moderator can't touch what an admin wrote.
    socket.on('delete-message', async ({ msgId, idToken, messageSender }) => {
        const { role, name, isOwner } = await verifyRole(idToken);
        const isStaff = role === 'admin' || role === 'moderator';
        const stored = recentMessages.get(String(msgId));
        const isSelf = !!stored && !!name && String(stored.user).toLowerCase() === name.toLowerCase();
        if (stored) messageSender = stored.user; // never trust the client-sent sender

        if (!isSelf && !isStaff) {
            return socket.emit('system-msg', { text: 'You are not allowed to delete this message.', kind: 'error' });
        }

        if (!isSelf && isStaff && !isOwner) {
            const senderRole = await getRoleByUsername(messageSender);
            if (senderRole === 'admin') {
                return socket.emit('system-msg', { text: `🚫 Can't delete an admin's message.`, kind: 'error' });
            }
        }

        if (isStaff && !isSelf) audit('delete-message', name, messageSender, String(msgId));
        removeFromHistory(msgId);
        io.emit('delete-message', { msgId, staffDeleted: isStaff && !isSelf });
    });

    // Edit a message — self only (no staff override; editing someone else's
    // words isn't something even admins get to do). Same ephemeral trust
    // model as delete-message: the client tells us which message and who
    // sent it, we just confirm the requester's identity matches.
    socket.on('edit-message', async ({ msgId, idToken, messageSender, newText }) => {
        const { name } = await verifyRole(idToken);
        const stored = recentMessages.get(String(msgId));
        const isSelf = !!stored && !!name && String(stored.user).toLowerCase() === name.toLowerCase();
        if (!isSelf || typeof newText !== 'string' || !newText.trim() || stored.mediaType) return;
        newText = newText.slice(0, MAX_MSG_LEN);
        if (isRateLimited(socket.id)) {
            return socket.emit('system-msg', { text: "You're doing that too fast — slow down a bit.", kind: 'error' });
        }

        editInHistory(msgId, newText.trim());
        io.emit('edit-message', { msgId, newText: newText.trim() });
    });

    // Timed mute (minutes: 5 / 15 / 30 / 60) — admins AND moderators are allowed
    socket.on('mute-user', async ({ username, idToken, minutes }) => {
        if (typeof username !== 'string' || !username || username.length > 40) return;
        const { ok, role, name } = await verifyRole(idToken);
        if (!ok) return socket.emit('system-msg', { text: 'You are not allowed to mute users.', kind: 'error' });

        // Staff can't mute themselves — no self-mute loophole
        if (name && username && name.toLowerCase() === username.toLowerCase()) {
            return socket.emit('system-msg', { text: "🙃 You can't mute yourself.", kind: 'error' });
        }

        const allowedDurations = [5, 15, 30, 60];
        const duration = allowedDurations.includes(Number(minutes)) ? Number(minutes) : 5;
        const ms = duration * 60 * 1000;
        const expiresAt = Date.now() + ms;

        // 😂 A moderator trying to mute an admin gets muted themselves instead
        let target = username;
        let backfired = false;
        if (role === 'moderator') {
            const targetRole = await getRoleByUsername(username);
            if (targetRole === 'admin') {
                target = name;
                backfired = true;
            }
        }

        mutedUsers.set(target, expiresAt);
        for (const [sid, uname] of socketUsers.entries()) {
            if (uname !== target) continue;
            const targetSocket = io.sockets.sockets.get(sid);
            if (targetSocket) muteDevices(targetSocket.data.deviceIds || [], target, expiresAt);
        }
        audit('mute', name, target, duration + 'm' + (backfired ? ' (backfired)' : ''));
        scheduleAutoUnmute(target, ms);

        if (backfired) {
            io.emit('system-msg', { text: `😂 ${name} tried to mute an admin... and got muted instead for ${duration} minute(s)!`, kind: 'mute' });
        } else {
            io.emit('system-msg', { text: `🔇 ${target} has been muted for ${duration} minute(s).`, kind: 'mute' });
        }
        broadcastStatusLists();
    });

    // Unmuting a moderator is reserved for the owners (Hamma Admin / Othmani Hiba) —
    // a regular admin can't lift a moderator's mute.
    socket.on('unmute-user', async ({ username, idToken }) => {
        if (typeof username !== 'string' || !username || username.length > 40) return;
        const { ok, role, uid, name } = await verifyRole(idToken);
        if (!ok) return socket.emit('system-msg', { text: 'You are not allowed to unmute users.', kind: 'error' });

        if (role === 'moderator') {
            const now = Date.now();
            const nextAllowed = modUnmuteCooldowns.get(uid) || 0;
            if (now < nextAllowed) {
                const remainingMin = Math.ceil((nextAllowed - now) / 60000);
                return socket.emit('system-msg', { text: `⏳ You can unmute again in ~${remainingMin} minute(s).`, kind: 'error' });
            }
            modUnmuteCooldowns.set(uid, now + UNMUTE_COOLDOWN_MS);
        }

        mutedUsers.delete(username);
        unmuteDevicesOf(username);
        audit('unmute', name, username);
        if (muteTimers.has(username)) {
            clearTimeout(muteTimers.get(username));
            muteTimers.delete(username);
        }
        io.emit('system-msg', { text: `🔊 ${username} has been unmuted.`, kind: 'info' });
        broadcastStatusLists();
    });

    // Permanent ban (admins only — moderators can only mute/pin)
    socket.on('block-user', async ({ username, idToken }) => {
        if (typeof username !== 'string' || !username || username.length > 40) return;
        const { ok, role, name } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return socket.emit('system-msg', { text: 'You are not allowed to ban users.', kind: 'error' });

        // Admins can't ban other admins — only mute them
        const targetRole = await getRoleByUsername(username);
        if (targetRole === 'admin') {
            return socket.emit('system-msg', { text: `🚫 Admins can't ban other admins. You can only mute ${username}.`, kind: 'error' });
        }

        blockedUsers.add(username);
        // Ban the device(s) this person is using right now, so a new Guest_#### name doesn't get them back in
        for (const [sid, uname] of socketUsers.entries()) {
            if (uname !== username) continue;
            const target = io.sockets.sockets.get(sid);
            if (target) banDevices(target.data.deviceIds || [], username);
        }
        saveBans();
        audit('ban', name, username);
        io.emit('system-msg', { text: `🚫 ${username} has been banned from the chat.`, kind: 'ban' });
        kickUserSockets(username, 'You have been banned by an admin.');
        broadcastStatusLists();
    });

    socket.on('unblock-user', async ({ username, idToken }) => {
        if (typeof username !== 'string' || !username || username.length > 40) return;
        const { ok, role, name } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return socket.emit('system-msg', { text: 'You are not allowed to unban users.', kind: 'error' });

        blockedUsers.delete(username);
        for (const [id, v] of bannedDevices.entries()) if (v && v.name === username) bannedDevices.delete(id);
        saveBans();
        audit('unban', name, username);
        io.emit('system-msg', { text: `✅ ${username} has been unbanned.`, kind: 'info' });
        broadcastStatusLists();
    });

    // Clear the entire chat for everyone.
    // Admins can do this anytime. Moderators can too, but only once every 5 minutes.
    socket.on('clear-chat', async ({ idToken }) => {
        const { ok, role, name, uid } = await verifyRole(idToken);
        if (!ok) return socket.emit('system-msg', { text: 'You are not allowed to clear the chat.', kind: 'error' });

        if (role === 'admin') {
            performChatClear(name || 'Admin');
            socket.emit('clear-chat-result', { ok: true, nextAllowedAt: null });
            return;
        }

        // role === 'moderator'
        const now = Date.now();
        const nextAllowed = modClearCooldowns.get(uid) || 0;
        if (now < nextAllowed) {
            socket.emit('clear-chat-result', { ok: false, nextAllowedAt: nextAllowed });
            const remainingMin = Math.ceil((nextAllowed - now) / 60000);
            socket.emit('system-msg', { text: `⏳ You can clear the chat again in ~${remainingMin} minute(s).`, kind: 'error' });
            return;
        }

        modClearCooldowns.set(uid, now + CLEAR_COOLDOWN_MS);
        performChatClear(name || 'Moderator');
        socket.emit('clear-chat-result', { ok: true, nextAllowedAt: now + CLEAR_COOLDOWN_MS });
    });

    // Lets a moderator (or admin) find out their current clear-chat cooldown,
    // e.g. right after connecting/refreshing, so the button can show a live countdown.
    socket.on('get-clear-cooldown', async ({ idToken }) => {
        const { ok, role, uid } = await verifyRole(idToken);
        if (!ok) return;
        if (role === 'admin') return socket.emit('clear-cooldown-status', { nextAllowedAt: null });
        if (role === 'moderator') {
            const nextAllowed = modClearCooldowns.get(uid) || 0;
            return socket.emit('clear-cooldown-status', { nextAllowedAt: nextAllowed > Date.now() ? nextAllowed : null });
        }
    });

    // Lock / unlock the chat (admins only; while locked, only admins/mods can send)
    socket.on('lock-chat', async ({ idToken }) => {
        const { ok, role, name } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return socket.emit('system-msg', { text: 'You are not allowed to lock the chat.', kind: 'error' });
        chatLocked = true;
        audit('lock-chat', name);
        io.emit('chat-lock-status', { locked: true });
        io.emit('system-msg', { text: '🔒 The chat has been locked by an admin.', kind: 'ban' });
    });

    socket.on('unlock-chat', async ({ idToken }) => {
        const { ok, role, name } = await verifyRole(idToken);
        if (!ok || role !== 'admin') return socket.emit('system-msg', { text: 'You are not allowed to unlock the chat.', kind: 'error' });
        chatLocked = false;
        audit('unlock-chat', name);
        io.emit('chat-lock-status', { locked: false });
        io.emit('system-msg', { text: '🔓 The chat has been unlocked.', kind: 'info' });
    });

    // Pin / unpin a message — admins AND moderators are allowed
    socket.on('pin-message', async ({ msgId, user, text, idToken }) => {
        const { ok } = await verifyRole(idToken);
        if (!ok) return socket.emit('system-msg', { text: 'You are not allowed to pin messages.', kind: 'error' });

        const room = socket.data.room || 'general';
        const pin = { id: String(msgId || '').slice(0, 60), user: String(user || '').slice(0, 40), text: String(text || '').slice(0, 300) };
        pinnedByRoom.set(room, pin); // pins are per room now
        io.to(room).emit('pinned-message-update', pin);
    });

    socket.on('unpin-message', async ({ idToken }) => {
        const { ok } = await verifyRole(idToken);
        if (!ok) return socket.emit('system-msg', { text: 'You are not allowed to unpin messages.', kind: 'error' });

        const room = socket.data.room || 'general';
        pinnedByRoom.delete(room);
        io.to(room).emit('pinned-message-update', null);
    });

    // ==================================================
    // Friend requests — search by exact username, send a request, and
    // accept/decline it. Persisted in Firestore (unlike the ephemeral
    // chat) so a pending request is still there next time you log in.
    // Guests can't use this — it needs a real account.
    // ==================================================
    socket.on('search-user', async ({ query, idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok) return socket.emit('search-user-result', { error: 'You need to be logged in to add friends.' });
        if (!query || !query.trim()) return socket.emit('search-user-result', { error: '' });
        const found = await findUserByUsername(query.trim());
        if (!found || found.username === me.name) {
            return socket.emit('search-user-result', { error: 'No user found with that username.' });
        }
        socket.emit('search-user-result', { username: found.username, online: isUserOnline(found.username) });
    });

    socket.on('send-friend-request', async ({ toUsername, idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok) return socket.emit('dm-system-msg', { text: 'You need to be logged in to add friends.', kind: 'error' });
        if (!toUsername || toUsername === me.name || !db) return;

        const target = await findUserByUsername(toUsername);
        if (!target) return socket.emit('dm-system-msg', { text: 'No user found with that username.', kind: 'error' });

        const forwardId = `${me.name}__${target.username}`;
        const reverseId = `${target.username}__${me.name}`;

        try {
            const [forwardSnap, reverseSnap] = await Promise.all([
                db.collection('friendRequests').doc(forwardId).get(),
                db.collection('friendRequests').doc(reverseId).get()
            ]);

            if (forwardSnap.exists && forwardSnap.data().status === 'accepted') {
                return socket.emit('dm-system-msg', { text: `You're already friends with ${target.username}.`, kind: 'info' });
            }
            if (forwardSnap.exists && forwardSnap.data().status === 'pending') {
                return socket.emit('dm-system-msg', { text: `You already sent a request to ${target.username}.`, kind: 'info' });
            }

            // They already sent YOU a request — accept it instead of creating a duplicate
            if (reverseSnap.exists && reverseSnap.data().status === 'pending') {
                await db.collection('friendRequests').doc(reverseId).update({ status: 'accepted' });
                notifyFriendResponse(target.username, me.name, 'accept');
                socket.emit('friend-request-response', { by: target.username, action: 'accept' });
                return;
            }

            await db.collection('friendRequests').doc(forwardId).set({
                from: me.name, to: target.username, status: 'pending', createdAt: Date.now()
            });

            const targetSockets = usernameSockets.get(target.username);
            if (targetSockets && targetSockets.size > 0) {
                targetSockets.forEach(id => io.to(id).emit('friend-request-received', { from: me.name }));
            } else {
                sendPushToUser(target.username, {
                    title: 'New friend request',
                    body: `${me.name} wants to be your friend on Hamma`,
                    tag: `friend-request-${me.name}`,
                    url: '/'
                });
            }
            socket.emit('dm-system-msg', { text: `Friend request sent to ${target.username}.`, kind: 'info' });
        } catch (e) {
            console.error("Friend request failed:", e.message);
        }
    });

    socket.on('get-friend-requests', async ({ idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !db) return socket.emit('friend-requests-list', []);
        try {
            const snap = await db.collection('friendRequests')
                .where('to', '==', me.name).where('status', '==', 'pending').get();
            socket.emit('friend-requests-list', snap.docs.map(d => ({ from: d.data().from })));
        } catch (e) {
            console.error("Fetching friend requests failed:", e.message);
            socket.emit('friend-requests-list', []);
        }
    });

    // Returns everyone you're mutually friends with (accepted, either direction)
    socket.on('get-friends', async ({ idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !db) return socket.emit('friends-list', []);
        try {
            const [sentSnap, receivedSnap] = await Promise.all([
                db.collection('friendRequests').where('from', '==', me.name).where('status', '==', 'accepted').get(),
                db.collection('friendRequests').where('to', '==', me.name).where('status', '==', 'accepted').get()
            ]);
            const friends = [
                ...sentSnap.docs.map(d => d.data().to),
                ...receivedSnap.docs.map(d => d.data().from)
            ];
            const results = await Promise.all(friends.map(async (username) => {
                const online = isUserOnline(username);
                let lastSeenMs = null;
                if (!online) {
                    const info = await findUserByUsername(username);
                    if (info && info.lastSeen && typeof info.lastSeen.toMillis === 'function') {
                        lastSeenMs = info.lastSeen.toMillis();
                    }
                }
                return { username, online, lastSeenMs };
            }));
            socket.emit('friends-list', results);
        } catch (e) {
            console.error("Fetching friends failed:", e.message);
            socket.emit('friends-list', []);
        }
    });

    socket.on('respond-friend-request', async ({ fromUsername, action, idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !db || !fromUsername) return;
        const reqId = `${fromUsername}__${me.name}`;
        try {
            if (action === 'accept') {
                await db.collection('friendRequests').doc(reqId).update({ status: 'accepted' });
            } else {
                await db.collection('friendRequests').doc(reqId).delete();
            }
            notifyFriendResponse(fromUsername, me.name, action === 'accept' ? 'accept' : 'decline');
        } catch (e) {
            console.error("Responding to friend request failed:", e.message);
        }
    });

    function notifyFriendResponse(toUsername, byUsername, action) {
        const targetSockets = usernameSockets.get(toUsername);
        if (targetSockets) {
            targetSockets.forEach(id => io.to(id).emit('friend-request-response', { by: byUsername, action }));
        }
    }

    // ==================================================
    // Direct messages (DM) — private 1-to-1 chat between two users.
    // Persisted in Firestore (unlike the global chat, which stays live-only
    // by request) so history survives reconnects and page reloads.
    // ==================================================
    socket.on('dm-message', async ({ to, text, idToken, mediaType, mediaUrl }) => {
        const from = socketUsers.get(socket.id);
        if (typeof to !== 'string' || to.length > 40) return;
        text = typeof text === 'string' ? text.slice(0, MAX_MSG_LEN) : '';
        const hasText = !!text && !!text.trim();
        const hasMedia = !!mediaType && !!mediaUrl;
        if (hasMedia && (!['image', 'video', 'audio'].includes(mediaType) || !isSafeMediaUrl(mediaUrl))) return;
        if (!from || !to || (!hasText && !hasMedia)) return;
        if (isRateLimited(socket.id)) {
            return socket.emit('dm-system-msg', { text: "You're sending messages too fast — slow down a bit.", kind: 'error' });
        }
        if (blockedUsers.has(from)) {
            return socket.emit('dm-system-msg', { text: 'You are banned from sending messages.', kind: 'error' });
        }
        const expiresAt = muteExpiryFor(from, socket);
        if (expiresAt && expiresAt > Date.now()) {
            const remaining = Math.ceil((expiresAt - Date.now()) / 60000);
            return socket.emit('dm-system-msg', { text: `You are muted, try again in ${remaining} minute(s).`, kind: 'error' });
        }

        const payload = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            from,
            to,
            text: hasText ? text.trim() : '',
            timestamp: Date.now(),
            read: false
        };
        if (hasMedia) {
            payload.mediaType = mediaType;
            payload.mediaUrl = mediaUrl;
        }

        // Deliver to every open tab/device the recipient has
        const targetSockets = usernameSockets.get(to);
        if (targetSockets && targetSockets.size > 0) {
            targetSockets.forEach(id => io.to(id).emit('dm-message', payload));
        } else if (!db) {
            socket.emit('dm-system-msg', { text: `${to} is offline right now — they won't see this message.`, kind: 'error' });
        }

        // Push notification: sent whenever they're NOT actively looking at
        // this exact conversation in the foreground — same rule big chat
        // apps use, so it fires even if they're "online" but on another
        // screen, another tab, or the app is backgrounded.
        if (!isUserActivelyViewingDM(to, from)) {
            sendPushToUser(to, {
                title: from,
                body: hasMedia ? `Sent ${mediaType === 'audio' ? 'a voice message' : mediaType === 'video' ? 'a video' : 'a photo'}` :
                    (payload.text.length > 120 ? payload.text.slice(0, 117) + '…' : payload.text),
                tag: `dm-${from}`,
                url: '/'
            });
        }

        // Echo back to the sender's own open tabs so their UI updates too
        const senderSockets = usernameSockets.get(from);
        if (senderSockets) senderSockets.forEach(id => io.to(id).emit('dm-message', payload));

        // Persist — only once we can confirm the sender's real identity via
        // their ID token (keeps guest chatter out of permanent storage)
        if (db && idToken) {
            const me = await verifyUser(idToken);
            if (me.ok && me.name === from) {
                const convId = [from, to].sort().join('__');
                const doc = { id: payload.id, from, to, text: payload.text, timestamp: payload.timestamp, read: false };
                if (hasMedia) { doc.mediaType = mediaType; doc.mediaUrl = mediaUrl; }
                db.collection('directMessages').doc(convId).collection('messages').add(doc)
                    .catch(e => console.error('DM persist failed:', e.message));
            }
        }
    });

    // Delete a DM message — sender only, removes it for both sides.
    socket.on('dm-delete-message', async ({ withUsername, msgId, idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !withUsername || !msgId || !db) return;
        const convId = [me.name, withUsername].sort().join('__');
        try {
            const snap = await db.collection('directMessages').doc(convId).collection('messages')
                .where('id', '==', msgId).limit(1).get();
            if (!snap.empty && snap.docs[0].data().from === me.name) {
                await snap.docs[0].ref.delete();
            } else {
                return; // not found, or not the owner — don't notify either side
            }
        } catch (e) {
            console.error('DM message delete failed:', e.message);
            return;
        }

        const targetSockets = usernameSockets.get(withUsername);
        if (targetSockets) targetSockets.forEach(id => io.to(id).emit('dm-message-deleted', { msgId, by: me.name }));
        const senderSockets = usernameSockets.get(me.name);
        if (senderSockets) senderSockets.forEach(id => io.to(id).emit('dm-message-deleted', { msgId, by: me.name }));
    });

    // Edit a DM message — self only, updates Firestore and tells both sides live.
    socket.on('dm-edit-message', async ({ withUsername, msgId, idToken, newText }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !withUsername || !msgId || !newText || !newText.trim() || !db) return;
        if (isRateLimited(socket.id)) {
            return socket.emit('dm-system-msg', { text: "You're doing that too fast — slow down a bit.", kind: 'error' });
        }
        const convId = [me.name, withUsername].sort().join('__');
        const trimmed = newText.trim();
        try {
            const snap = await db.collection('directMessages').doc(convId).collection('messages')
                .where('id', '==', msgId).limit(1).get();
            if (snap.empty || snap.docs[0].data().from !== me.name) return;
            await snap.docs[0].ref.update({ text: trimmed, edited: true });
        } catch (e) {
            console.error('DM message edit failed:', e.message);
            return;
        }

        const payload = { msgId, newText: trimmed, by: me.name };
        const targetSockets = usernameSockets.get(withUsername);
        if (targetSockets) targetSockets.forEach(id => io.to(id).emit('dm-message-edited', payload));
        const senderSockets = usernameSockets.get(me.name);
        if (senderSockets) senderSockets.forEach(id => io.to(id).emit('dm-message-edited', payload));
    });

    // Marks every unread message FROM `withUsername` TO me as read, and lets
    // the sender know (so their UI can flip ✓ to ✓✓).
    socket.on('dm-mark-read', async ({ withUsername, idToken }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !withUsername || !db) return;
        const convId = [me.name, withUsername].sort().join('__');
        try {
            const snap = await db.collection('directMessages').doc(convId).collection('messages')
                .where('to', '==', me.name).where('read', '==', false).get();
            if (snap.empty) return;
            const batch = db.batch();
            snap.docs.forEach(d => batch.update(d.ref, { read: true }));
            await batch.commit();

            const targetSockets = usernameSockets.get(withUsername);
            if (targetSockets) targetSockets.forEach(id => io.to(id).emit('dm-read-receipt', { by: me.name }));
        } catch (e) {
            console.error('Marking DM as read failed:', e.message);
        }
    });

    // Loads the last page of a DM conversation (or an older page, via `before`)
    socket.on('get-dm-history', async ({ withUsername, idToken, before }) => {
        const me = await verifyUser(idToken);
        if (!me.ok || !withUsername || !db) {
            return socket.emit('dm-history', { withUsername, messages: [], hasMore: false });
        }
        const convId = [me.name, withUsername].sort().join('__');
        try {
            let q = db.collection('directMessages').doc(convId).collection('messages')
                .orderBy('timestamp', 'desc').limit(30);
            if (before) q = q.where('timestamp', '<', before);
            const snap = await q.get();
            const messages = snap.docs.map(d => d.data()).reverse();
            socket.emit('dm-history', { withUsername, messages, hasMore: snap.size === 30 });
        } catch (e) {
            console.error('DM history fetch failed:', e.message);
            socket.emit('dm-history', { withUsername, messages: [], hasMore: false });
        }
    });

    // Tells the server which DM conversation (if any) this tab currently
    // has open, and whether it's in the foreground — used only to decide
    // whether a push notification should fire (see isUserActivelyViewingDM).
    socket.on('dm-view-open', ({ withUsername }) => {
        if (!withUsername) return;
        activeDMView.set(socket.id, { partner: withUsername, focused: true });
    });
    socket.on('dm-view-close', () => {
        activeDMView.set(socket.id, { partner: null, focused: true });
    });
    socket.on('dm-visibility', ({ focused }) => {
        const cur = activeDMView.get(socket.id) || { partner: null };
        activeDMView.set(socket.id, { partner: cur.partner, focused: !!focused });
    });

    socket.on('dm-typing', ({ to }) => {
        const from = socketUsers.get(socket.id);
        if (!from || !to) return;
        const targetSockets = usernameSockets.get(to);
        if (targetSockets) targetSockets.forEach(id => io.to(id).emit('dm-typing', { from }));
    });

    socket.on('dm-stop-typing', ({ to }) => {
        const from = socketUsers.get(socket.id);
        if (!from || !to) return;
        const targetSockets = usernameSockets.get(to);
        if (targetSockets) targetSockets.forEach(id => io.to(id).emit('dm-stop-typing', { from }));
    });

    socket.on('disconnect', () => {
        const username = socketUsers.get(socket.id);
        if (username) removeUsernameSocket(username, socket.id);
        socketUsers.delete(socket.id);
        rateLimitLog.delete(socket.id);
        reactionLog.delete(socket.id);
        feedbackLog.delete(socket.id);
        avatarCooldown.delete(socket.id);
        reportLog.delete(socket.id);
        activeDMView.delete(socket.id);
        onlineUsersCount = Math.max(0, onlineUsersCount - 1);
        io.emit('update-online', onlineUsersCount);
        broadcastStatusLists();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
