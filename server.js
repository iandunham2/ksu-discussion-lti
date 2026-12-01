'use strict';

require('dotenv').config();
const sanitizeHtml = require('sanitize-html');
const { getLogger } = require('d2l-shared');
const log = getLogger('lti-server');
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');
const lti = require('ims-lti');
const {
    resolveDisc,
    discFromTitle,
    getInstructions,
    getPromptVariant,
    renderInstructionVariant,
    INSTRUCTIONS,
    INSTRUCTION_VARIANTS,
    getInitialPostDue,
    getDiscOptions,
    EXAM_MODE,
} = require('./discussion-config.js');

const app = express();
const PORT = process.env.PORT || 3000;
const isDev = process.env.NODE_ENV === 'development';

// ======================
// CONFIGURATION
// ======================

function requireEnvVar(name) {
    if (!process.env[name] || !process.env[name].trim()) {
        throw new Error(`Missing required environment variable: ${name}. Set it in your environment or .env file.`);
    }
    return process.env[name];
}

function parseEnvList(name, defaults = []) {
    const raw = process.env[name];
    if (!raw) return defaults;
    return raw.split(',').map(s => s.trim()).filter(Boolean);
}

const config = {
    lti: {
        consumerKey: requireEnvVar('LTI_CONSUMER_KEY'),
        consumerSecret: requireEnvVar('LTI_CONSUMER_SECRET')
    },
    mongodb: {
        uri: requireEnvVar('MONGODB_URI')
    },
    session: {
        secret: requireEnvVar('SESSION_SECRET')
    },
    sapling: {
        apiKey: process.env.SAPLING_API_KEY || ''
    },
    pangram: {
        // Free API keys are available to academic researchers via
        // https://www.pangram.com/contact-us/research — otherwise prepaid
        // credits at $0.05/100 words (https://www.pangram.com/solutions/api).
        apiKey: process.env.PANGRAM_API_KEY || '',
        model: process.env.PANGRAM_MODEL || 'default'
    },
    instructorRoles: ['Instructor', 'Administrator', 'TeachingAssistant', 'ContentDeveloper', 'urn:lti:role:ims/lis/Instructor', 'urn:lti:instrole:ims/lis/Administrator']
};

if (isDev) {
    log.warn('⚠️  Running in DEV mode — LTI signature validation relaxed');
}

// Sanitize the optional "pasted" HTML field. Allows common formatting,
// links, and externally-hosted images while stripping scripts/event handlers.
const PASTED_MAX_LEN = 1_500_000;

function safeTruncateHtml(html, maxLen) {
    if (!html || html.length <= maxLen) return html;
    // Cut at the last complete tag end before the limit so we don't leave
    // an open or half-finished HTML attribute (e.g. a sliced data URL).
    const lastClose = html.lastIndexOf('>', maxLen);
    if (lastClose < 0) return html.substring(0, maxLen);
    return html.substring(0, lastClose + 1);
}

function sanitizePastedHtml(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return sanitizeHtml(raw, {
        allowedTags: [
            'p', 'div', 'br', 'span', 'img', 'a', 'strong', 'em', 'b', 'i',
            'u', 's', 'strike', 'sub', 'sup', 'ul', 'ol', 'li',
            'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre', 'code'
        ],
        allowedAttributes: {
            a: ['href', 'target', 'rel', 'title'],
            img: ['src', 'alt', 'title', 'width', 'height', 'loading']
        },
        allowedSchemes: ['http', 'https', 'mailto', 'data'],
        allowedSchemesAppliedToAttributes: ['href', 'src'],
        enforceHtmlBoundary: true
    });
}

// ======================
// DATABASE SETUP
// ======================

let db, postsCollection, draftsCollection, draftSnapshotsCollection, quizAttemptsCollection, telemetryBatchesCollection, telemetrySessionsCollection, outcomesCollection, discussionLabelsCollection, discMappingsCollection, passbackLogCollection;
const mongoClient = new MongoClient(config.mongodb.uri, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000
});

async function connectDatabase() {
    try {
        await mongoClient.connect();
        db = mongoClient.db('ksu-discussion');
        postsCollection = db.collection('posts');
        draftsCollection = db.collection('drafts');
        draftSnapshotsCollection = db.collection('draftSnapshots');
        quizAttemptsCollection = db.collection('quizAttempts');
        telemetryBatchesCollection = db.collection('telemetryBatches');
        telemetrySessionsCollection = db.collection('telemetrySessions');
        outcomesCollection = db.collection('outcomes');
        discussionLabelsCollection = db.collection('discussionLabels');
        discMappingsCollection = db.collection('discMappings');
        passbackLogCollection = db.collection('passbackLog');

        await postsCollection.createIndex({ contextId: 1, timestamp: -1 });
        await postsCollection.createIndex({ resourceLinkId: 1, timestamp: -1 });
        await postsCollection.createIndex({ parentId: 1 });
        await postsCollection.createIndex({ authorEmail: 1 });
        await draftsCollection.createIndex({ userEmail: 1, resourceLinkId: 1 }, { unique: true });
        await draftSnapshotsCollection.createIndex({ userEmail: 1, resourceLinkId: 1, disc: 1, savedAtMs: -1 });
        await draftSnapshotsCollection.createIndex({ contextTitle: 1, disc: 1, authorId: 1, savedAtMs: -1 });
        await quizAttemptsCollection.createIndex({ userEmail: 1, resourceLinkId: 1, disc: 1 }, { unique: true });
        await telemetryBatchesCollection.createIndex({ userEmail: 1, resourceLinkId: 1, disc: 1, clientSessionId: 1, firstSeq: 1 });
        await telemetrySessionsCollection.createIndex({ userEmail: 1, resourceLinkId: 1, disc: 1, clientSessionId: 1 }, { unique: true });
        await outcomesCollection.createIndex({ userId: 1, resourceLinkId: 1 }, { unique: true });
        await discussionLabelsCollection.createIndex({ resourceLinkId: 1 }, { unique: true });
        await discMappingsCollection.createIndex({ resourceLinkId: 1 }, { unique: true });
        await passbackLogCollection.createIndex({ at: -1 });

        // Email draft agent: poller + /agent/* routes (no-op unless EMAIL_AGENT_ENABLED=true)
        require('./email-agent').initEmailAgent(app, db, log);

        log.info('✅ MongoDB connected');
    } catch (error) {
        log.warn('⚠️  MongoDB connection failed, using in-memory storage:', error.message);
        global.inMemoryPosts = [];
        global.inMemoryDrafts = {};
        global.inMemoryDraftSnapshots = [];
        global.inMemoryQuizAttempts = [];
        global.inMemoryTelemetryBatches = [];
        global.inMemoryTelemetrySessions = [];
    }
}

// ======================
// MIDDLEWARE
// ======================

// Trust Render/Heroku reverse proxy for secure cookies
app.set('trust proxy', 1);

const frameAncestors = ["'self'", 'https://kennesaw.view.usg.edu', 'https://*.view.usg.edu', ...parseEnvList('LTI_FRAME_ANCESTORS')];
const allowedCorsOrigins = parseEnvList('CORS_ORIGIN');

const corsOptions = {
    origin: (origin, callback) => {
        if (isDev) return callback(null, true);
        if (!origin) return callback(null, true); // same-origin requests have no Origin header
        if (allowedCorsOrigins.includes(origin)) return callback(null, true);
        // Allow D2L Brightspace iframe parents and the tool's own origin
        const d2lRegex = /^https:\/\/(?:.*\.)?view\.usg\.edu$/;
        if (d2lRegex.test(origin)) return callback(null, true);
        if (/^https:\/\/ksu-(discussion|exam)-lti(-[a-z0-9]+)?\.onrender\.com(:443)?$/.test(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`CORS origin not allowed: ${origin}`), false);
    },
    credentials: true
};

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            frameAncestors,
            connectSrc: ["'self'"]
        }
    },
    frameguard: false // LTI launches in an iframe
}));
app.use(compression());

// Redact sensitive query parameters before morgan logs the request URL.
morgan.token('redacted-url', (req) => {
    const url = req.originalUrl || req.url || '';
    return url.replace(/([?&](?:lti_token|token|secret|password)=)[^&]+/gi, '$1...REDACTED');
});
app.use(morgan(':method :redacted-url :status :res[content-length] - :response-time ms'));
const corsMiddleware = cors(corsOptions);
app.use((req, res, next) => {
    if (req.path === '/lti/launch') return next();
    return corsMiddleware(req, res, next);
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const sessionConfig = {
    secret: config.session.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: !isDev,
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000,
        sameSite: isDev ? 'lax' : 'none' // 'none' required for iframe in production
    }
};

if (!isDev) {
    sessionConfig.store = MongoStore.create({
        mongoUrl: config.mongodb.uri,
        dbName: 'ksu-discussion',
        collectionName: 'sessions',
        ttl: 24 * 60 * 60
    });
}

app.use(session(sessionConfig));

// ======================
// LTI TOKEN STORE (Safari ITP workaround)
// iOS Safari blocks third-party cookies in iframes even with SameSite=None.
// We issue a short-lived token after launch and embed it in the redirect URL.
// The client sends it as X-LTI-Token on every request as a session fallback.
// ======================
const ltiTokenStore = new Map(); // token -> { userData, expires }
const LTI_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

function createLtiToken(userData) {
    const token = crypto.randomBytes(32).toString('hex');
    ltiTokenStore.set(token, { userData, expires: Date.now() + LTI_TOKEN_TTL_MS });
    return token;
}

function lookupLtiToken(token) {
    if (!token) return null;
    const entry = ltiTokenStore.get(token);
    if (!entry) return null;
    if (Date.now() > entry.expires) { ltiTokenStore.delete(token); return null; }
    // Sliding TTL: extend the token each time it is used while the user is active.
    entry.expires = Date.now() + LTI_TOKEN_TTL_MS;
    return entry.userData;
}

// Purge expired tokens every 10 minutes
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of ltiTokenStore) { if (now > v.expires) ltiTokenStore.delete(k); }
}, 10 * 60 * 1000);

const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { error: 'Too many requests' }
});

// ======================
// LTI 1.1 LAUNCH
// ======================

// Handle both GET (direct link) and POST (LTI launch) requests
app.all('/lti/launch', async (req, res, next) => {
    try {
    log.info(`[LTI Launch] ${req.method} ${req.originalUrl}`);
    log.info(`  Query: ${JSON.stringify(req.query)}`);
    log.info(`  Body: ${req.method === 'POST' ? 'present' : 'none'}`);

    // GET requests: D2L opens plain-link topics (ActivityType=2) via GET in an iframe.
    // Our connect.sid session cookie IS forwarded cross-site (SameSite=None in prod).
    // If the user has an existing session from a prior LTI POST, serve them directly.
    if (req.method === 'GET') {
        const disc = req.query.disc || null;
        log.info(`[GET Launch] disc=${disc} sessionUserId=${req.session.userId || 'none'}`);

        if (disc && req.session.userId) {
            // Existing authenticated session — update disc and serve discussion
            log.info(`[GET Launch] Reusing session for user=${req.session.userId}`);
            req.session.disc = disc;
            return res.redirect(`/discussion?disc=${encodeURIComponent(disc)}`);
        }

        // No session yet — try D2L whoami with forwarded cookies, then set session
        if (disc) {
            const rawCookies = req.headers.cookie || '';
            const d2lCookies = rawCookies.split('; ').filter(c => c.startsWith('d2l')).join('; ');
            if (d2lCookies) {
                try {
                    const D2L_BASE = 'https://kennesaw.view.usg.edu';
                    const whoamiR = await fetch(`${D2L_BASE}/d2l/api/lp/1.30/users/whoami`, {
                        headers: { Cookie: d2lCookies },
                        signal: AbortSignal.timeout(5000),
                    });
                    if (whoamiR.ok) {
                        const whoami = await whoamiR.json();
                        const userId = String(whoami.Identifier);
                        const userName = `${whoami.FirstName} ${whoami.LastName}`.trim() || whoami.UniqueName;
                        const userEmail = `${whoami.UniqueName}@kennesaw.edu`;
                        req.session.userId = userId;
                        req.session.userName = userName;
                        req.session.userEmail = userEmail;
                        req.session.disc = disc;
                        req.session.isInstructor = false;
                        req.session.contextId = disc.startsWith('3340') ? '3991603' : '3991591';
                        req.session.authMethod = 'D2L-cookie';
                        log.info(`[GET Launch] Authenticated via whoami: ${userName} (${userId})`);
                        return new Promise(resolve => req.session.save(() => {
                            resolve(res.redirect(`/discussion?disc=${encodeURIComponent(disc)}`));
                        }));
                    }
                } catch (e) {
                    log.warn('[GET Launch] whoami failed:', e.message);
                }
            }
            // No D2L cookies or whoami failed — show helpful fallback page
            return res.send(`<!DOCTYPE html>
<html>
<head>
<title>Loading Discussion...</title>
<style>
body{font-family:sans-serif;max-width:520px;margin:60px auto;padding:0 20px;text-align:center;color:#333;}
.spinner{width:36px;height:36px;border:4px solid #eee;border-top-color:#c8a217;border-radius:50%;animation:spin 0.8s linear infinite;margin:20px auto;}
@keyframes spin{to{transform:rotate(360deg);}}
.box{background:#fff8e1;border:1px solid #c8a217;border-radius:8px;padding:16px 20px;margin-top:24px;text-align:left;font-size:14px;}
button{margin-top:16px;padding:10px 28px;background:#c8a217;color:#fff;border:none;border-radius:6px;font-size:15px;cursor:pointer;}
</style>
</head>
<body>
<div class="spinner" id="spin"></div>
<h3 id="heading">Loading Discussion...</h3>
<div id="content"></div>
<script>
fetch('/api/session-check').then(r=>r.json()).then(d=>{
  document.getElementById('spin').style.display='none';
  if(d.authenticated){
    window.location.reload();
  } else {
    document.getElementById('heading').textContent='One more step';
    document.getElementById('content').innerHTML='<div class="box"><strong>Your session needs to be established.</strong><br><br>Please <strong>reload this page</strong> — if the issue persists, go back to the D2L course home and click the discussion link again.</div><button onclick="window.location.reload()">Reload Page</button>';
  }
});
</script>
</body>
</html>`);
        }

        // No disc param
        return res.send(`<!DOCTYPE html>
<html>
<head><title>Discussion Tool</title></head>
<body style="font-family:sans-serif;max-width:600px;margin:50px auto;padding:20px;">
    <h2>🔒 LTI Discussion Tool</h2>
    <p>This tool must be launched from D2L Brightspace.</p>
    <p>Please return to your D2L course and click the discussion link from there.</p>
</body>
</html>`);
    }

    // POST requests go to normal LTI handler
    if (req.method === 'POST') {
        return next();
    }
    } catch (err) {
        log.error('[LTI Launch] Unhandled error:', err);
        if (!res.headersSent) return next(err);
        return;
    }

    // No disc param - show landing page
    res.send(`<!DOCTYPE html>
<html>
<head><title>Discussion Tool</title></head>
<body style="font-family: sans-serif; max-width: 600px; margin: 50px auto; padding: 20px;">
    <h2>🔒 LTI Discussion Tool</h2>
    <p>This tool must be launched from D2L Brightspace.</p>
    <p>Please return to your D2L course and click the discussion link from there.</p>
</body>
</html>`);
});

app.post('/lti/launch', (req, res) => {
    log.info('>>>>>> LTI POST HIT <<<<<< body keys:', Object.keys(req.body || {}).join(','));

    if (!req.body || typeof req.body !== 'object') {
        log.error('[LTI POST] Missing or non-object body');
        return res.status(400).send('LTI launch body missing or invalid.');
    }

    let provider;
    try {
        provider = new lti.Provider(config.lti.consumerKey, config.lti.consumerSecret);
    } catch (e) {
        log.error('[LTI POST] Provider init failed:', e);
        return res.status(500).send('Internal server error during LTI launch.');
    }

    if (isDev) {
        log.info('LTI LAUNCH PARAMS:', JSON.stringify(Object.fromEntries(
            Object.entries(req.body).filter(([k]) => !k.startsWith('oauth_signature'))
        ), null, 2));
    } else {
        log.info('[LTI Launch] received for user_id=%s, context_title=%s, resource_link_title=%s',
            req.body.user_id, req.body.context_title, req.body.resource_link_title);
    }

    try {
    provider.valid_request(req, async (err, isValid) => {
      try {
        if (!isValid && !isDev) {
            log.error('LTI validation failed:', err);
            return res.status(401).send('LTI launch validation failed. Please launch from D2L.');
        }

        if (!isValid && isDev) {
            log.warn('⚠️  LTI validation failed in dev mode — proceeding anyway');
        }

        // Extract LTI parameters
        const ltiData = {
            userId: req.body.user_id,
            userName: req.body.lis_person_name_full || req.body.user_id,
            userEmail: req.body.lis_person_contact_email_primary || `${req.body.user_id}@kennesaw.edu`,
            roles: Array.isArray(req.body.roles)
                ? req.body.roles.join(',')
                : (req.body.roles || ''),
            contextId: req.body.context_id || 'default',
            contextTitle: req.body.context_title || 'Discussion',
            resourceLinkId: req.body.ext_d2l_link_id || req.body.resource_link_id || 'default',
            resourceLinkTitle: req.body.resource_link_title || 'Discussion Board',
            consumerKey: req.body.oauth_consumer_key,
            returnUrl: req.body.launch_presentation_return_url || '',
            // LTI Outcomes Service (for grade passback)
            outcomeServiceUrl: req.body.lis_outcome_service_url || '',
            resultSourcedId: req.body.lis_result_sourcedid || ''
        };

        // Determine if user is instructor
        const isInstructor = config.instructorRoles.some(role =>
            ltiData.roles.toLowerCase().includes(role.toLowerCase())
        );

        // Store outcomes data for grade passback (students only)
        if (!isInstructor && ltiData.outcomeServiceUrl && ltiData.resultSourcedId) {
            const outcomesDoc = {
                userId: ltiData.userId,
                userName: ltiData.userName,
                userEmail: ltiData.userEmail,
                resourceLinkId: ltiData.resourceLinkId,
                outcomeServiceUrl: ltiData.outcomeServiceUrl,
                resultSourcedId: ltiData.resultSourcedId,
                // LTI 1.1 requires service calls to be signed with the same
                // consumer key the Tool Consumer used for the launch.
                consumerKey: ltiData.consumerKey,
                updatedAt: new Date().toISOString()
            };
            if (outcomesCollection) {
                outcomesCollection.updateOne(
                    { userId: ltiData.userId, resourceLinkId: ltiData.resourceLinkId },
                    { $set: outcomesDoc },
                    { upsert: true }
                ).catch(e => log.error('Failed to store outcomes data:', e));
            } else {
                global.inMemoryOutcomes = global.inMemoryOutcomes || {};
                global.inMemoryOutcomes[`${ltiData.userId}:${ltiData.resourceLinkId}`] = outcomesDoc;
            }
        }

        let dbDisc = null;
        if (!isInstructor && ltiData.resultSourcedId && discMappingsCollection) {
            try {
                const mapping = await discMappingsCollection.findOne({ resultSourcedId: ltiData.resultSourcedId });
                if (mapping) dbDisc = mapping.disc;
            } catch (e) { log.error('[LTI POST] discMappings lookup failed:', e); }
        }

        // Resolve the discussion key from query param, LTI body, or DB mapping.
        // The rules live in discussions.json so they can be edited without touching code.
        const disc = resolveDisc({
            queryDisc: req.query.disc,
            body: req.body,
            extD2lLinkId: req.body.ext_d2l_link_id,
            resourceLinkTitle: ltiData.resourceLinkTitle,
            dbDisc,
        });

        if (disc) {
            log.info(`[LTI Launch] Resolved disc=${disc} (title="${ltiData.resourceLinkTitle}", ext_d2l_link_id=${req.body.ext_d2l_link_id || 'n/a'}, query.disc=${req.query.disc || 'n/a'})`);
        } else {
            log.warn(`[LTI Launch] Could not resolve disc title="${ltiData.resourceLinkTitle}" ext_d2l_link_id=${req.body.ext_d2l_link_id || 'n/a'}`);
        }

        // Persist mapping keyed by resourceLinkId (unique per placed D2L link)
        if (disc && !isInstructor && ltiData.resourceLinkId && discMappingsCollection) {
            discMappingsCollection.updateOne(
                { resourceLinkId: ltiData.resourceLinkId },
                { $set: { resourceLinkId: ltiData.resourceLinkId, disc, resultSourcedId: ltiData.resultSourcedId, userId: ltiData.userId, updatedAt: new Date().toISOString() } },
                { upsert: true }
            ).catch(e => log.error('Failed to auto-save disc mapping:', e));
        }

        // Fall back to DB mapping (for shared-link courses)
        if (!disc && !isInstructor && ltiData.resourceLinkId && discMappingsCollection) {
            const mapping = await discMappingsCollection.findOne({ resourceLinkId: ltiData.resourceLinkId });
            if (mapping) disc = mapping.disc;
        }

        const userData = {
            id: ltiData.userId,
            name: ltiData.userName,
            email: ltiData.userEmail,
            isInstructor,
            contextId: ltiData.contextId,
            contextTitle: ltiData.contextTitle,
            resourceLinkId: ltiData.resourceLinkId,
            resourceLinkTitle: ltiData.resourceLinkTitle,
            outcomeServiceUrl: ltiData.outcomeServiceUrl,
            resultSourcedId: ltiData.resultSourcedId,
            disc,
        };

        req.session.regenerate((err) => {
            if (err) log.error('Session regenerate error:', err);
            req.session.user = userData;
            req.session.save((err2) => {
                if (err2) log.error('Session save error:', err2);
                const ltiToken = createLtiToken(userData);
                if (isInstructor) {
                    res.redirect(`/instructor.html?lti_token=${ltiToken}`);
                } else if (!disc && ltiData.resultSourcedId) {
                    res.redirect(`/pick-discussion.html?lti_token=${ltiToken}`);
                } else {
                    res.redirect(`/discussion.html?lti_token=${ltiToken}`);
                }
            });
        });
      } catch (e) {
        log.error('[LTI POST] Unhandled error:', e);
        if (!res.headersSent) res.status(500).send('Internal server error during LTI launch.');
      }
    });
    } catch (e) {
        log.error('[LTI POST] Synchronous error from valid_request:', e);
        if (!res.headersSent) res.status(500).send('Internal server error during LTI launch.');
    }
});

// Test launch route (bypasses OAuth signature for testing) — dev only.
app.post('/lti/test-launch', (req, res) => {
    if (!isDev) {
        return res.status(404).send('Not found');
    }
    const testSecret = req.body.test_secret;
    if (testSecret !== config.lti.consumerSecret) {
        return res.status(401).send('Invalid test secret.');
    }

    const roles = Array.isArray(req.body.roles) ? req.body.roles.join(',') : (req.body.roles || 'Student');
    const ltiData = {
        userId: req.body.user_id || 'test-user',
        userName: req.body.lis_person_name_full || 'Test User',
        userEmail: req.body.lis_person_contact_email_primary || 'test@kennesaw.edu',
        roles,
        contextId: req.body.context_id || 'test-course',
        contextTitle: req.body.context_title || 'Test Course',
        resourceLinkId: req.body.resource_link_id || 'test-discussion',
        resourceLinkTitle: req.body.resource_link_title || 'Test Discussion'
    };

    const isInstructor = config.instructorRoles.some(role =>
        ltiData.roles.toLowerCase().includes(role.toLowerCase())
    );

    // Test launches resolve the same way as real LTI launches: custom_disc, title map,
    // then fall back to the resourceLinkId so posts are isolated by link.
    const resolvedDisc = resolveDisc({
        queryDisc: req.body.disc,
        body: req.body,
        resourceLinkTitle: ltiData.resourceLinkTitle,
        extD2lLinkId: req.body.ext_d2l_link_id,
        dbDisc: null,
    });
    const disc = resolvedDisc || ltiData.resourceLinkId;

    req.session.user = {
        id: ltiData.userId,
        name: ltiData.userName,
        email: ltiData.userEmail,
        isInstructor,
        contextId: ltiData.contextId,
        contextTitle: ltiData.contextTitle,
        resourceLinkId: ltiData.resourceLinkId,
        resourceLinkTitle: ltiData.resourceLinkTitle,
        disc
    };

    req.session.save(() => {
        res.redirect(isInstructor ? '/instructor.html' : '/discussion.html');
    });
});

// Health check endpoint for Render
app.get('/api/session-check', (req, res) => {
    res.json({ authenticated: !!(req.session && req.session.userId) });
});

// Lightweight keep-alive so Safari/ITP users can keep their LTI token alive
// while typing a long post. The token sliding TTL is refreshed by requireAuth.
app.post('/api/keep-alive', requireAuth, (req, res) => {
    res.json({ ok: true });
});

// Client-side error logging from the LTI UI (no auth required; only used for diagnostics)
app.post('/api/client-error', express.json({ limit: '100kb' }), (req, res) => {
    log.error('Client-side error reported:', JSON.stringify(req.body));
    res.status(200).end();
});

app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: require('./package.json').version,
        commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
        nodeEnv: process.env.NODE_ENV || null
    });
});

// Dev-mode direct login (no LTI needed)
if (isDev) {
    app.get('/dev/login', (req, res) => {
        const role = req.query.role || 'student';
        req.session.user = {
            id: role === 'instructor' ? 'dev-instructor' : 'dev-student',
            name: role === 'instructor' ? 'Dr. Dev Instructor' : 'Dev Student',
            email: role === 'instructor' ? 'instructor@kennesaw.edu' : 'student@kennesaw.edu',
            isInstructor: role === 'instructor',
            contextId: 'dev-course-101',
            contextTitle: 'DEV — CCSE 1000',
            resourceLinkId: 'dev-discussion-1',
            resourceLinkTitle: 'Week 1 Discussion'
        };
        req.session.save(() => {
            res.redirect(role === 'instructor' ? '/instructor.html' : '/discussion.html');
        });
    });
}

// ======================
// AUTH MIDDLEWARE
// ======================

function requireAuth(req, res, next) {
    if (req.session.user) return next();
    // Safari ITP fallback: session cookie may have been blocked — check token header
    const token = req.headers['x-lti-token'];
    const userData = lookupLtiToken(token);
    if (userData) {
        req.session.user = userData; // hydrate session for this request
        return next();
    }
    return res.status(401).json({ error: 'Not authenticated. Please launch from D2L.' });
}

function requireInstructor(req, res, next) {
    if (!req.session.user || !req.session.user.isInstructor) {
        return res.status(403).json({ error: 'Instructor access required' });
    }
    next();
}

// ======================
// API: Available Discussions
// ======================

app.get('/api/discussions', requireAuth, (req, res) => {
    try {
        const options = getDiscOptions();
        res.json({ discussions: options });
    } catch (error) {
        log.error('Error loading discussion options:', error);
        res.status(500).json({ error: 'Failed to load discussion options' });
    }
});

// ======================
// API: User Info
// ======================

app.get('/api/user', requireAuth, async (req, res) => {
    let instructions = null;
    const discKey = req.session.user.disc;

    // Use configured instructions if available for this disc key
    instructions = getInstructions(discKey, req.session.user);

    // Fallback to DB for other courses or if no configured instructions
    if (!instructions && discussionLabelsCollection && req.session.user.resourceLinkId) {
        const doc = await discussionLabelsCollection.findOne({ resourceLinkId: req.session.user.resourceLinkId });
        if (doc && doc.instructions) instructions = doc.instructions;
    }

    res.json({
        name: req.session.user.name,
        email: req.session.user.email,
        isInstructor: req.session.user.isInstructor,
        contextId: req.session.user.contextId,
        contextTitle: req.session.user.contextTitle,
        resourceLinkTitle: req.session.user.resourceLinkTitle,
        disc: req.session.user.disc || null,
        instructions,
        initialPostDue: getInitialPostDue(discKey, req.session.user.id),
        examMode: EXAM_MODE,
        promptVariant: getPromptVariant(discKey, req.session.user)?.id || null,
        quizMode: EXAM_MODE && discKey === '4424-final'
    });
});

// Instructor sets active disc via query param (?disc=3340-mod3 on /api/user or explicit POST)
app.post('/api/instructor/set-disc', requireInstructor, (req, res) => {
    const { disc } = req.body;
    req.session.user.disc = disc || null;
    req.session.save();
    res.json({ success: true, disc: req.session.user.disc });
});

// List all distinct disc values that have posts (for instructor dropdown)
app.get('/api/instructor/disc-list', requireInstructor, async (req, res) => {
    try {
        const contextTitle = req.session.user.contextTitle;
        let discs;
        // Course-wide dashboard: list distinct disc values across the whole course
        // (by contextTitle), not just the instructor's single launched link.
        if (postsCollection) {
            discs = await postsCollection.distinct('disc', { contextTitle });
        } else {
            const all = (global.inMemoryPosts || []).filter(p => p.contextTitle === contextTitle);
            discs = [...new Set(all.map(p => p.disc).filter(Boolean))];
        }
        // Attach labels from discussionLabels
        let labeled = discs.filter(Boolean).map(d => ({ disc: d, label: d }));
        if (discussionLabelsCollection) {
            const docs = await discussionLabelsCollection.find({ resourceLinkId: { $in: discs.filter(Boolean) } }).toArray();
            const map = Object.fromEntries(docs.map(d => [d.resourceLinkId, d.label]));
            labeled = labeled.map(d => ({ disc: d.disc, label: map[d.disc] || d.disc }));
        }
        res.json(labeled);
    } catch (e) {
        res.status(500).json({ error: 'Failed to list discussions' });
    }
});

// Student sets their disc mapping on first launch (stored by resultSourcedId)
app.post('/api/set-disc', requireAuth, async (req, res) => {
    try {
        const { disc } = req.body;
        if (!disc || typeof disc !== 'string') return res.status(400).json({ error: 'disc is required' });
        const resourceLinkId = req.session.user.resourceLinkId;
        if (!resourceLinkId) return res.status(400).json({ error: 'No resourceLinkId in session' });
        if (discMappingsCollection) {
            await discMappingsCollection.updateOne(
                { resourceLinkId },
                { $set: { resourceLinkId, disc, resultSourcedId: req.session.user.resultSourcedId, userId: req.session.user.id, updatedAt: new Date().toISOString() } },
                { upsert: true }
            );
        }
        req.session.user.disc = disc;
        req.session.save();
        res.json({ success: true, disc });
    } catch (e) {
        res.status(500).json({ error: 'Failed to save disc' });
    }
});

// ======================
// API: Discussion Posts
// ======================

app.get('/api/posts', requireAuth, async (req, res) => {
    try {
        const resourceLinkId = req.session.user.resourceLinkId;
        const disc = req.session.user.disc;

        // STRICT ISOLATION: Every discussion must have a disc identifier
        // If disc is not set, return empty array (student must go through proper LTI launch)
        if (!disc) {
            log.info(`[Posts] Rejecting request - no disc in session for user ${req.session.user.id}`);
            return res.json([]);
        }

        // Query by course context + disc — resourceLinkId is often shared across topics
        const query = { contextId: req.session.user.contextId, disc };

        // In exam mode, students can only see their own submissions.
        if (!req.session.user.isInstructor && EXAM_MODE) {
            query.authorId = req.session.user.id;
        }

        let posts;

        if (postsCollection) {
            posts = await postsCollection
                .find(query)
                .sort({ timestamp: -1 })
                .toArray();
        } else {
            posts = (global.inMemoryPosts || [])
                .filter(p => p.contextId === req.session.user.contextId && p.disc === disc)
                .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        }

        // For students, strip AI detection data from other posts
        if (!req.session.user.isInstructor) {
            posts = posts.map(p => {
                const { aiResults, typingAnalytics, compositeScore, compositeRisk, ...safe } = p;
                return safe;
            });
        }

        res.json(posts);
    } catch (error) {
        log.error('Error loading posts:', error);
        res.status(500).json({ error: 'Failed to load posts' });
    }
});

app.post('/api/posts', requireAuth, apiLimiter, async (req, res) => {
    try {
        if (EXAM_MODE && req.session.user.disc === '4424-final') {
            return res.status(400).json({ error: 'This final uses the timed quiz interface' });
        }
        const { text, pasted, parentId, typingAnalytics, sessionTimeline } = req.body;

        if (!text || typeof text !== 'string' || text.trim().length < 10) {
            return res.status(400).json({ error: 'Post must be at least 10 characters' });
        }

        if (text.length > 50000) {
            return res.status(400).json({ error: 'Post too long (max 50,000 characters)' });
        }

        // Enforce initial post deadline: top-level posts (no parentId) are rejected
        // after the configured initial post due date, unless the user is an instructor.
        if (!req.session.user.isInstructor && !parentId) {
            const disc = req.session.user.disc;
            const initialDue = getInitialPostDue(disc, req.session.user.id);
            if (initialDue && new Date() > new Date(initialDue)) {
                const deadlineMsg = EXAM_MODE
                    ? 'The exam submission deadline has passed. No further submissions are accepted.'
                    : 'The initial post deadline has passed. You may still reply to classmates until Sunday.';
                return res.status(403).json({ error: deadlineMsg });
            }

            // Exam mode: one submission per student, no replies.
            if (EXAM_MODE) {
                const existingQuery = { contextId: req.session.user.contextId, disc, authorId: req.session.user.id, parentId: null };
                let existing;
                if (postsCollection) {
                    existing = await postsCollection.findOne(existingQuery);
                } else {
                    existing = (global.inMemoryPosts || []).find(p =>
                        p.contextId === req.session.user.contextId &&
                        p.disc === disc &&
                        p.authorId === req.session.user.id &&
                        !p.parentId
                    );
                }
                if (existing) {
                    return res.status(403).json({ error: 'You have already submitted your exam. Contact your instructor if you need to resubmit.' });
                }
            }
        }

        // Exam mode does not allow replies at all.
        if (EXAM_MODE && parentId) {
            return res.status(403).json({ error: 'Replies are not allowed on exams.' });
        }

        // Optional pasted references / links / images. Sanitized server-side.
        const safePasted = safeTruncateHtml(sanitizePastedHtml(pasted), PASTED_MAX_LEN);

        // Run AI detection
        let aiResults = null;
        if (text.trim().length >= 50) {
            aiResults = await runAIDetection(text);
        }

        // Server-side re-derivation of analytics
        const safeAnalytics = typingAnalytics || {};
        const focusChanges = Array.isArray(safeAnalytics.focusChanges) ? safeAnalytics.focusChanges : [];
        const patterns = Array.isArray(safeAnalytics.suspiciousPatterns) ? safeAnalytics.suspiciousPatterns : [];
        const injections = Array.isArray(safeAnalytics.suspectedInjections) ? safeAnalytics.suspectedInjections : [];

        safeAnalytics.suspiciousRefocusCount = focusChanges
            .filter(f => f.type === 'focus' && (f.textGrowthAfterReturn || 0) > 20).length;
        safeAnalytics.wpmSpikeCount = patterns.filter(p => p.type === 'wpm_spike').length;
        safeAnalytics.injectionCount = injections.length;

        const backspaces = typeof safeAnalytics.backspaceCount === 'number' ? safeAnalytics.backspaceCount : 0;
        const deletes = typeof safeAnalytics.deleteCount === 'number' ? safeAnalytics.deleteCount : 0;
        safeAnalytics.correctionRatio = parseFloat(((backspaces + deletes) / Math.max(text.length, 1)).toFixed(3));

        // Compute composite risk score
        const aiProb = aiResults?.documents?.[0]?.completely_generated_prob || 0;
        const typingSuspicion = safeAnalytics.suspicionScore || 0;
        let compositeScore = 0;
        compositeScore += aiProb * 35;
        compositeScore += (typingSuspicion / 100) * 25;
        compositeScore += Math.min(safeAnalytics.suspiciousRefocusCount * 5, 15);
        compositeScore += Math.min(safeAnalytics.injectionCount * 5, 10);
        if (safeAnalytics.correctionRatio < 0.01 && (safeAnalytics.totalKeystrokes || 0) > 100) {
            compositeScore += 8;
        } else if (safeAnalytics.correctionRatio < 0.03 && (safeAnalytics.totalKeystrokes || 0) > 100) {
            compositeScore += 4;
        }
        compositeScore += Math.min(safeAnalytics.wpmSpikeCount * 2.5, 5);
        compositeScore += Math.min((safeAnalytics.pasteAttempts || 0) * 1, 2);
        compositeScore = Math.min(100, Math.round(compositeScore));
        const compositeRisk = compositeScore >= 60 ? 'high' : compositeScore >= 30 ? 'medium' : 'low';

        const post = {
            id: crypto.randomBytes(16).toString('hex'),
            contextId: req.session.user.contextId,
            contextTitle: req.session.user.contextTitle,
            resourceLinkId: req.session.user.resourceLinkId,
            resourceLinkTitle: req.session.user.resourceLinkTitle,
            disc: req.session.user.disc || null,
            parentId: parentId || null,
            authorId: req.session.user.id,
            authorName: req.session.user.name,
            authorEmail: req.session.user.email,
            text: text.trim(),
            pasted: safePasted,
            wordCount: text.trim().split(/\s+/).length,
            timestamp: new Date().toISOString(),
            aiResults,
            typingAnalytics: safeAnalytics,
            sessionTimeline: Array.isArray(sessionTimeline) ? sessionTimeline : [],
            promptVariant: getPromptVariant(req.session.user.disc, req.session.user)?.id || null,
            compositeScore,
            compositeRisk
        };

        if (postsCollection) {
            await postsCollection.insertOne(post);
        } else {
            global.inMemoryPosts.push(post);
        }

        // Preserve the submitted text as a terminal draft-version snapshot.
        // This links the ordinary autosave chain to the exact submitted artifact
        // without depending on the client's subsequent draft-clear request.
        try {
            await recordDraftSnapshot({
                user: req.session.user,
                draft: {
                    text: post.text,
                    scratchPad: '',
                    pasted: safePasted,
                    snapshotMeta: safeAnalytics
                },
                source: 'submission',
                force: true
            });
        } catch (snapshotError) {
            log.error('Submission snapshot error:', snapshotError);
        }

        log.info(`Post from ${req.session.user.name} (${compositeRisk} risk, score ${compositeScore})`);

        // Return sanitized version to student
        const { aiResults: _, typingAnalytics: __, compositeScore: _s, compositeRisk: _r, ...safePost } = post;
        res.json({ success: true, post: safePost });
    } catch (error) {
        log.error('Post creation error:', error);
        res.status(500).json({ error: 'Failed to create post' });
    }
});


// ======================
// DRAFT SNAPSHOTS
// ======================

const SNAPSHOT_MIN_INTERVAL_MS = 90 * 1000;
const SNAPSHOT_SIGNIFICANT_DELTA_CHARS = 250;
const SNAPSHOT_MAX_BYTES_PER_USER = 1.5 * 1024 * 1024;
const SNAPSHOT_SOURCES = new Set(['manual', 'autosave', 'beacon', 'submission', 'post-clear']);

function snapshotContentHash(text, scratchPad, pasted) {
    return crypto.createHash('sha256')
        .update([text, scratchPad, pasted].join('\u0000'))
        .digest('hex');
}

function plainTextLength(html) {
    return (html || '').replace(/<[^>]*>/g, '').trim().length;
}

function finiteClientNumber(value, max = 10000000) {
    const n = Number(value);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(0, Math.min(max, Math.round(n)));
}

function buildSnapshotClientMeta(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const fields = [
        'totalKeystrokes', 'backspaceCount', 'deleteCount', 'pasteAttempts',
        'rapidBurstCount', 'longPauseCount', 'suspicionScore', 'sessionElapsedSeconds'
    ];
    const meta = {};
    for (const field of fields) {
        const value = finiteClientNumber(raw[field]);
        if (value !== undefined) meta[field] = value;
    }
    return meta;
}

async function findLatestDraftSnapshot(user) {
    const query = { userEmail: user.email, resourceLinkId: user.resourceLinkId, disc: user.disc || null };
    if (draftSnapshotsCollection) {
        return draftSnapshotsCollection.findOne(query, { sort: { savedAtMs: -1 } });
    }
    return (global.inMemoryDraftSnapshots || [])
        .filter(s => s.userEmail === user.email && s.resourceLinkId === user.resourceLinkId && (s.disc || null) === (user.disc || null))
        .sort((a, b) => b.savedAtMs - a.savedAtMs)[0] || null;
}

async function recordDraftSnapshot({ user, draft, source, force = false }) {
    // Versioned forensic storage is exam-specific. Discussion deployments keep
    // only the recoverable latest draft, avoiding unnecessary growth of the
    // shared Mongo database.
    if (!EXAM_MODE) {
        return { recorded: false, reason: 'exam-mode-disabled' };
    }

    const text = typeof draft.text === 'string' ? draft.text.substring(0, 50000) : '';
    const scratchPad = typeof draft.scratchPad === 'string' ? draft.scratchPad : '';
    const pasted = typeof draft.pasted === 'string' ? draft.pasted : '';
    const cleanSource = SNAPSHOT_SOURCES.has(source) ? source : 'autosave';

    // Empty post-submit draft clears are lifecycle events for recovery, not
    // useful authorship versions. Never allocate forensic storage for them.
    if (!text.trim() && !plainTextLength(scratchPad) && !plainTextLength(pasted)) {
        return { recorded: false, reason: 'empty' };
    }

    const nowMs = Date.now();
    const latest = await findLatestDraftSnapshot(user);
    const contentHash = snapshotContentHash(text, scratchPad, pasted);

    if (latest && latest.contentHash === contentHash && cleanSource !== 'submission') {
        return { recorded: false, reason: 'duplicate' };
    }

    // Full snapshots are simple to audit but expensive to store. Collapse very
    // small frequent edits; the next eligible autosave will capture them. Large
    // changes, manual saves, beacons, and submissions are retained immediately.
    const charCount = text.length;
    const charDelta = latest ? Math.abs(charCount - (latest.charCount || 0)) : charCount;
    const elapsed = latest ? nowMs - (latest.savedAtMs || 0) : Infinity;
    const immediateSource = cleanSource === 'manual' || cleanSource === 'beacon' || cleanSource === 'submission';
    if (!force && latest && !immediateSource && elapsed < SNAPSHOT_MIN_INTERVAL_MS && charDelta < SNAPSHOT_SIGNIFICANT_DELTA_CHARS) {
        return { recorded: false, reason: 'throttled' };
    }

    const incomingBytes = Buffer.byteLength(text, 'utf8') + Buffer.byteLength(scratchPad, 'utf8') + Buffer.byteLength(pasted, 'utf8');
    const priorBytes = (latest && latest.cumulativeBytes) || 0;
    if (cleanSource !== 'submission' && priorBytes + incomingBytes > SNAPSHOT_MAX_BYTES_PER_USER) {
        return { recorded: false, reason: 'storage-cap' };
    }

    const snapshot = {
        userEmail: user.email,
        authorId: user.id,
        authorName: user.name,
        contextId: user.contextId,
        contextTitle: user.contextTitle,
        resourceLinkId: user.resourceLinkId,
        resourceLinkTitle: user.resourceLinkTitle,
        disc: user.disc || null,
        text,
        scratchPad,
        pasted,
        wordCount: text.trim() ? text.trim().split(/\s+/).length : 0,
        charCount,
        contentHash,
        snapshotBytes: incomingBytes,
        cumulativeBytes: priorBytes + incomingBytes,
        sequence: ((latest && latest.sequence) || 0) + 1,
        source: cleanSource,
        clientMeta: buildSnapshotClientMeta(draft.snapshotMeta || draft.typingAnalytics),
        savedAt: new Date(nowMs).toISOString(),
        savedAtMs: nowMs
    };

    if (draftSnapshotsCollection) {
        await draftSnapshotsCollection.insertOne(snapshot);
    } else {
        global.inMemoryDraftSnapshots.push(snapshot);
    }

    return { recorded: true, sequence: snapshot.sequence, savedAt: snapshot.savedAt };
}


// ======================
// STREAMED TELEMETRY
// ======================

const TELEMETRY_BATCH_MAX_EVENTS = 50;
const TELEMETRY_MAX_EVENTS_PER_EXAM = 15000;
const TELEMETRY_TYPES = new Set([
    'session_started', 'input', 'paste_blocked', 'dom_injection',
    'window_blur', 'window_focus', 'suspicious_refocus', 'wpm_sample',
    'wpm_spike', 'submit_attempt', 'submitted', 'session_ended', 'undo', 'redo', 'pasted_image', 'draft_restored'
]);

function cleanTelemetryString(value, max = 80) {
    return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function cleanTelemetryNumber(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeTelemetryEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = cleanTelemetryString(raw.type, 40);
    if (!type || !TELEMETRY_TYPES.has(type)) return null;
    const seq = cleanTelemetryNumber(raw.seq, 1, 1000000);
    const clientTimestamp = cleanTelemetryNumber(raw.clientTimestamp, 0, 4102444800000);
    if (!seq || !clientTimestamp) return null;

    const event = { seq, type, clientTimestamp };
    for (const [field, min, max] of [
        ['elapsedSeconds', 0, 86400],
        ['textLength', 0, 50000],
        ['delta', -50000, 50000],
        ['dataLength', 0, 50000],
        ['recentKeystrokes', 0, 5000],
        ['growth', -50000, 50000],
        ['wordCount', 0, 10000],
        ['overallWpm', 0, 1000],
        ['incrementalWpm', -1000, 1000]
    ]) {
        const value = cleanTelemetryNumber(raw[field], min, max);
        if (value !== undefined) event[field] = value;
    }
    for (const field of ['inputType', 'source']) {
        const value = cleanTelemetryString(raw[field], 60);
        if (value) event[field] = value;
    }
    return event;
}

function telemetryIdentity(user, clientSessionId) {
    return {
        userEmail: user.email,
        authorId: user.id,
        authorName: user.name,
        contextId: user.contextId,
        contextTitle: user.contextTitle,
        resourceLinkId: user.resourceLinkId,
        resourceLinkTitle: user.resourceLinkTitle,
        disc: user.disc || null,
        clientSessionId
    };
}

async function telemetryEventCountForUser(user) {
    const query = { userEmail: user.email, resourceLinkId: user.resourceLinkId, disc: user.disc || null };
    if (telemetrySessionsCollection) {
        const rows = await telemetrySessionsCollection.find(query).project({ eventCount: 1 }).toArray();
        return rows.reduce((sum, row) => sum + (row.eventCount || 0), 0);
    }
    return (global.inMemoryTelemetrySessions || [])
        .filter(row => row.userEmail === user.email && row.resourceLinkId === user.resourceLinkId && (row.disc || null) === (user.disc || null))
        .reduce((sum, row) => sum + (row.eventCount || 0), 0);
}

async function findTelemetrySession(identity) {
    const query = {
        userEmail: identity.userEmail,
        resourceLinkId: identity.resourceLinkId,
        disc: identity.disc,
        clientSessionId: identity.clientSessionId
    };
    if (telemetrySessionsCollection) return telemetrySessionsCollection.findOne(query);
    return (global.inMemoryTelemetrySessions || []).find(row =>
        row.userEmail === identity.userEmail &&
        row.resourceLinkId === identity.resourceLinkId &&
        row.disc === identity.disc &&
        row.clientSessionId === identity.clientSessionId
    ) || null;
}

async function upsertTelemetrySession(identity, session) {
    const query = {
        userEmail: identity.userEmail,
        resourceLinkId: identity.resourceLinkId,
        disc: identity.disc,
        clientSessionId: identity.clientSessionId
    };
    if (telemetrySessionsCollection) {
        const cleanSession = { ...session };
        delete cleanSession._id;
        await telemetrySessionsCollection.updateOne(query, { $set: cleanSession }, { upsert: true });
    } else {
        global.inMemoryTelemetrySessions = (global.inMemoryTelemetrySessions || []).filter(row => !(
            row.userEmail === identity.userEmail &&
            row.resourceLinkId === identity.resourceLinkId &&
            row.disc === identity.disc &&
            row.clientSessionId === identity.clientSessionId
        ));
        global.inMemoryTelemetrySessions.push(session);
    }
}

function mergeTelemetrySession(existing, identity, events, receivedAtMs, flags) {
    const session = { ...(existing || {}), ...identity };
    const firstSeq = events[0].seq;
    const lastSeq = events[events.length - 1].seq;
    const expectedSeq = existing?.lastSeq ? existing.lastSeq + 1 : firstSeq;
    if (existing && firstSeq !== expectedSeq) {
        flags.push(firstSeq > expectedSeq ? 'sequence_gap' : 'sequence_overlap');
    }

    session.firstReceivedAt = session.firstReceivedAt || new Date(receivedAtMs).toISOString();
    session.firstReceivedAtMs = session.firstReceivedAtMs || receivedAtMs;
    session.lastReceivedAt = new Date(receivedAtMs).toISOString();
    session.lastReceivedAtMs = receivedAtMs;
    session.firstSeq = session.firstSeq || firstSeq;
    session.lastSeq = Math.max(session.lastSeq || 0, lastSeq);
    session.eventCount = (session.eventCount || 0) + events.length;
    session.batchCount = (session.batchCount || 0) + 1;
    session.sequenceGapCount = (session.sequenceGapCount || 0) + flags.filter(f => f === 'sequence_gap').length;
    session.sequenceOverlapCount = (session.sequenceOverlapCount || 0) + flags.filter(f => f === 'sequence_overlap').length;
    session.typeCounts = { ...(session.typeCounts || {}) };
    for (const event of events) {
        session.typeCounts[event.type] = (session.typeCounts[event.type] || 0) + 1;
    }
    session.firstClientTimestamp = session.firstClientTimestamp || events[0].clientTimestamp;
    session.lastClientTimestamp = events[events.length - 1].clientTimestamp;
    session.lastTextLength = events[events.length - 1].textLength ?? session.lastTextLength ?? 0;
    session.maxTextLength = Math.max(session.maxTextLength || 0, ...events.map(e => e.textLength || 0));
    session.largeInsertionCount = (session.largeInsertionCount || 0) + events.filter(e =>
        e.type === 'dom_injection' || (e.type === 'input' && (e.delta || 0) > 20)
    ).length;
    session.pasteBlockedCount = (session.pasteBlockedCount || 0) + events.filter(e => e.type === 'paste_blocked').length;
    session.validationFlags = Array.from(new Set([...(session.validationFlags || []), ...flags])).slice(0, 30);
    return session;
}

app.post('/api/telemetry/events', requireAuth, apiLimiter, async (req, res) => {
    try {
        if (!EXAM_MODE) return res.status(404).json({ error: 'Telemetry is enabled only on exam deployments' });
        const { clientSessionId, batchSeq, events: rawEvents } = req.body || {};
        const cleanSessionId = cleanTelemetryString(clientSessionId, 90);
        if (!cleanSessionId || !/^[A-Za-z0-9_-]{8,90}$/.test(cleanSessionId)) {
            return res.status(400).json({ error: 'valid clientSessionId is required' });
        }
        if (!Array.isArray(rawEvents) || !rawEvents.length || rawEvents.length > TELEMETRY_BATCH_MAX_EVENTS) {
            return res.status(400).json({ error: `events must contain 1-${TELEMETRY_BATCH_MAX_EVENTS} entries` });
        }

        const events = rawEvents.map(sanitizeTelemetryEvent);
        if (events.some(e => !e)) return res.status(400).json({ error: 'invalid telemetry event' });
        for (let i = 1; i < events.length; i++) {
            if (events[i].seq <= events[i - 1].seq) {
                return res.status(400).json({ error: 'event seq values must increase within a batch' });
            }
        }

        const priorCount = await telemetryEventCountForUser(req.session.user);
        if (priorCount >= TELEMETRY_MAX_EVENTS_PER_EXAM) {
            return res.status(429).json({ error: 'telemetry storage limit reached' });
        }

        const nowMs = Date.now();
        const flags = [];
        const futureCount = events.filter(e => e.clientTimestamp > nowMs + 5 * 60 * 1000).length;
        if (futureCount) flags.push('future_client_timestamp');
        const identity = telemetryIdentity(req.session.user, cleanSessionId);
        const existing = await findTelemetrySession(identity);
        const session = mergeTelemetrySession(existing, identity, events, nowMs, flags);
        const batch = {
            ...identity,
            batchSeq: cleanTelemetryNumber(batchSeq, 0, 1000000) ?? null,
            firstSeq: events[0].seq,
            lastSeq: events[events.length - 1].seq,
            eventCount: events.length,
            events,
            validationFlags: flags,
            receivedAt: new Date(nowMs).toISOString(),
            receivedAtMs: nowMs
        };

        if (telemetryBatchesCollection) await telemetryBatchesCollection.insertOne(batch);
        else global.inMemoryTelemetryBatches.push(batch);
        await upsertTelemetrySession(identity, session);

        res.json({ success: true, accepted: events.length, flags });
    } catch (error) {
        log.error('Telemetry ingestion error:', error);
        res.status(500).json({ error: 'Failed to store telemetry' });
    }
});

// ======================
// API: Drafts
// ======================

app.post('/api/save-draft', requireAuth, apiLimiter, async (req, res) => {
    try {
        const { text, scratchPad, pasted, snapshotMeta, snapshotSource } = req.body;

        const draft = {
            userEmail: req.session.user.email,
            contextId: req.session.user.contextId,
            resourceLinkId: req.session.user.resourceLinkId,
            disc: req.session.user.disc || null,
            text: typeof text === 'string' ? text.substring(0, 50000) : '',
            scratchPad: safeTruncateHtml(sanitizePastedHtml(scratchPad), PASTED_MAX_LEN),
            pasted: safeTruncateHtml(sanitizePastedHtml(pasted), PASTED_MAX_LEN),
            savedAt: new Date().toISOString()
        };

        if (draftsCollection) {
            await draftsCollection.updateOne(
                { userEmail: req.session.user.email, resourceLinkId: req.session.user.resourceLinkId },
                { $set: draft },
                { upsert: true }
            );
        } else {
            const key = `${req.session.user.email}:${req.session.user.resourceLinkId}`;
            global.inMemoryDrafts[key] = draft;
        }

        let snapshot = { recorded: false, reason: 'not attempted' };
        try {
            snapshot = await recordDraftSnapshot({
                user: req.session.user,
                draft: { ...draft, snapshotMeta },
                source: snapshotSource || 'autosave'
            });
        } catch (snapshotError) {
            // Draft recovery should remain available even if forensic snapshot
            // storage fails. Log the failure and return the draft save normally.
            log.error('Draft snapshot error:', snapshotError);
            snapshot = { recorded: false, reason: 'error' };
        }

        res.json({ success: true, savedAt: draft.savedAt, snapshot });
    } catch (error) {
        log.error('Save draft error:', error);
        res.status(500).json({ error: 'Failed to save draft' });
    }
});

app.get('/api/load-draft', requireAuth, async (req, res) => {
    try {
        let draft;

        if (draftsCollection) {
            draft = await draftsCollection.findOne({
                userEmail: req.session.user.email,
                resourceLinkId: req.session.user.resourceLinkId
            });
        } else {
            const key = `${req.session.user.email}:${req.session.user.resourceLinkId}`;
            draft = global.inMemoryDrafts[key] || null;
        }

        if (!draft) return res.json({ found: false });

        res.json({
            found: true,
            text: draft.text,
            scratchPad: draft.scratchPad || '',
            pasted: draft.pasted || '',
            savedAt: draft.savedAt
        });
    } catch (error) {
        log.error('Load draft error:', error);
        res.status(500).json({ error: 'Failed to load draft' });
    }
});

// ======================
// API: AI Detection (Pangram preferred, Sapling fallback)
// ======================

function httpsJson({ method, hostname, path, headers, body, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const https = require('https');
        const req = https.request({ hostname, path, method, headers }, (res) => {
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, json: JSON.parse(data) });
                } catch (e) {
                    reject(new Error(`JSON parse failed (${res.statusCode}): ${data.slice(0, 200)}`));
                }
            });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs || 10000, () => req.destroy(new Error('request timed out')));
        if (body) req.write(body);
        req.end();
    });
}

// Pangram's REST API is async: POST /task returns a task_id, then poll
// GET /task/{task_id} until stage is STAGE_SUCCESS / STAGE_FAILED.
// https://docs.pangram.com/api-reference/ai-detection
async function runPangramDetection(text) {
    const headers = { 'Content-Type': 'application/json', 'x-api-key': config.pangram.apiKey };
    const submit = await httpsJson({
        method: 'POST',
        hostname: 'text.external-api.pangram.com',
        path: '/task',
        headers,
        body: JSON.stringify({ text, model: config.pangram.model, public_dashboard_link: false }),
        timeoutMs: 10000
    });
    const taskId = submit.json?.task_id;
    if (!taskId) {
        log.error('Pangram submit error:', JSON.stringify(submit.json).slice(0, 200));
        return null;
    }

    const deadline = Date.now() + 25000;
    let result = null;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const poll = await httpsJson({
            method: 'GET',
            hostname: 'text.external-api.pangram.com',
            path: `/task/${taskId}`,
            headers,
            timeoutMs: 10000
        });
        const stage = poll.json?.stage;
        if (stage === 'STAGE_SUCCESS') { result = poll.json; break; }
        if (stage === 'STAGE_FAILED') {
            log.error('Pangram task failed:', JSON.stringify(poll.json).slice(0, 200));
            return null;
        }
    }
    if (!result) { log.error('Pangram poll timed out'); return null; }

    // Normalize to the Sapling-compatible aiResults shape the rest of the
    // pipeline expects, preserving the raw Pangram fields alongside.
    const windows = Array.isArray(result.windows) ? result.windows : [];
    const aiProb = Math.min(1, (result.fraction_ai ?? 0) + (result.fraction_ai_assisted ?? 0));
    const avgProb = windows.length
        ? windows.reduce((a, w) => a + (w.ai_assistance_score ?? 0), 0) / windows.length
        : aiProb;
    const short = String(result.prediction_short || '').toLowerCase();
    return {
        documents: [{
            completely_generated_prob: result.fraction_ai ?? aiProb,
            average_generated_prob: avgProb,
            class: short.includes('ai') ? 'ai' : short.includes('mix') || short.includes('assist') ? 'mixed' : 'human',
            sentences: windows.map((w) => ({
                sentence: w.text,
                generated_prob: w.ai_assistance_score ?? null
            }))
        }],
        provider: 'pangram',
        pangram: {
            taskId,
            version: result.version,
            headline: result.headline,
            prediction: result.prediction,
            predictionShort: result.prediction_short,
            fractionAi: result.fraction_ai,
            fractionAiAssisted: result.fraction_ai_assisted,
            fractionHuman: result.fraction_human,
            numAiSegments: result.num_ai_segments,
            numAiAssistedSegments: result.num_ai_assisted_segments
        }
    };
}

async function runSaplingDetection(text) {
    return new Promise((resolve) => {
        const https = require('https');
        const postData = JSON.stringify({ key: config.sapling.apiKey, text });

        const options = {
            hostname: 'api.sapling.ai',
            path: '/api/v1/aidetect',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
            }
        };

        const apiReq = https.request(options, (apiRes) => {
            let data = '';
            apiRes.on('data', chunk => data += chunk);
            apiRes.on('end', () => {
                try {
                    const result = JSON.parse(data);
                    // Normalize Sapling response to match expected format
                    // Sapling returns { score: 0-1, sentence_scores: [...] }
                    const aiScore = result.score || 0;
                    resolve({
                        documents: [{
                            completely_generated_prob: aiScore,
                            average_generated_prob: aiScore,
                            class: aiScore > 0.5 ? 'ai' : 'human',
                            sentences: (result.sentence_scores || []).map(s => ({
                                sentence: s.sentence,
                                generated_prob: s.score
                            }))
                        }],
                        provider: 'sapling'
                    });
                } catch (e) {
                    log.error('Sapling parse error:', e.message);
                    resolve(null);
                }
            });
        });

        apiReq.on('error', (e) => { log.error('Sapling API error:', e.message); resolve(null); });
        apiReq.setTimeout(10000, () => { apiReq.destroy(); resolve(null); });
        apiReq.write(postData);
        apiReq.end();
    });
}

async function runAIDetection(text) {
    const provider = (process.env.AI_PROVIDER || '').toLowerCase();
    if (isDev && !config.pangram.apiKey && !config.sapling.apiKey) {
        // Mock response in dev mode
        const fakeProb = Math.random() * 0.3;
        return {
            documents: [{
                completely_generated_prob: fakeProb,
                average_generated_prob: fakeProb * 0.8,
                class: fakeProb > 0.5 ? 'ai' : 'human',
                sentences: []
            }]
        };
    }

    const usePangram = provider === 'pangram' || (provider !== 'sapling' && !!config.pangram.apiKey);
    try {
        if (usePangram && config.pangram.apiKey) {
            const pangramResult = await runPangramDetection(text);
            if (pangramResult) return pangramResult;
            log.warn('Pangram detection failed; falling back to Sapling if configured');
        }
        if (config.sapling.apiKey) return await runSaplingDetection(text);
    } catch (e) {
        log.error(`${usePangram ? 'Pangram' : 'Sapling'} detection error:`, e.message);
        if (usePangram && config.sapling.apiKey) {
            try { return await runSaplingDetection(text); } catch {}
        }
    }
    return null;
}

// ======================
// API: Instructor endpoints
// ======================

app.get('/api/instructor/posts', requireInstructor, async (req, res) => {
    try {
        const resourceLinkId = req.session.user.resourceLinkId;
        const contextTitle = req.session.user.contextTitle;
        const disc = req.session.user.disc;
        // Group by contextTitle (the stable course identifier) so an instructor sees all
        // discussions within their course. D2L can issue different context_ids for the same
        // course, so contextId is unreliable for course-wide grouping (see DEVELOPER-NOTES).
        // If a specific disc is selected, additionally filter by disc value.
        log.info('[instructor/posts] contextTitle:', contextTitle, 'resourceLinkId:', resourceLinkId, 'disc:', disc);
        const query = disc ? { contextTitle, disc } : { contextTitle };
        let posts;

        if (postsCollection) {
            posts = await postsCollection
                .find(query)
                .sort({ timestamp: -1 })
                .toArray();
        } else {
            posts = (global.inMemoryPosts || [])
                .filter(p => p.contextTitle === contextTitle && (!disc || p.disc === disc))
                .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        }

        // Attach instructor-defined label for this discussion.
        let moduleLabel = p => p.resourceLinkTitle || contextTitle || 'Untitled Discussion';
        if (discussionLabelsCollection && disc) {
            const labelDoc = await discussionLabelsCollection.findOne({ resourceLinkId: disc });
            if (labelDoc) moduleLabel = () => labelDoc.label;
        }
        posts = posts.map(p => ({ ...p, moduleLabel: moduleLabel(p) }));

        res.json(posts);
    } catch (error) {
        log.error('Error loading instructor posts:', error);
        res.status(500).json({ error: 'Failed to load posts' });
    }
});

// Set a custom display name for a discussion (module), keyed by resourceLinkId.
app.post('/api/instructor/discussion-label', requireInstructor, async (req, res) => {
    try {
        const { resourceLinkId, label, instructions } = req.body;
        const contextTitle = req.session.user.contextTitle;

        if (!resourceLinkId || typeof label !== 'string' || !label.trim()) {
            return res.status(400).json({ error: 'resourceLinkId and a non-empty label are required' });
        }

        if (!postsCollection || !discussionLabelsCollection) {
            return res.status(503).json({ error: 'Database unavailable' });
        }

        // Ensure the discussion belongs to the instructor's course before renaming.
        // Check posts/labels with the same contextTitle, or the resource link from the instructor's
        // own current session (covers a brand-new link before any posts exist).
        const owned = await postsCollection.findOne({ resourceLinkId, contextTitle })
            || await discussionLabelsCollection.findOne({ resourceLinkId, contextTitle })
            || (resourceLinkId === req.session.user.resourceLinkId);
        if (!owned) {
            return res.status(403).json({ error: 'This discussion does not belong to your course.' });
        }

        const setFields = { resourceLinkId, contextTitle, label: label.trim(), updatedAt: new Date().toISOString() };
        if (instructions !== undefined) setFields.instructions = instructions;

        await discussionLabelsCollection.updateOne(
            { resourceLinkId },
            { $set: setFields },
            { upsert: true }
        );

        res.json({ success: true, resourceLinkId, label: label.trim() });
    } catch (error) {
        log.error('Error setting discussion label:', error);
        res.status(500).json({ error: 'Failed to save label' });
    }
});

// Pre-populate instructions without requiring an active student post (setup use only).
app.post('/api/instructor/set-instructions', requireInstructor, async (req, res) => {
    try {
        const { resourceLinkId, instructions, label } = req.body;
        if (!resourceLinkId || !instructions) {
            return res.status(400).json({ error: 'resourceLinkId and instructions are required' });
        }
        if (!discussionLabelsCollection) {
            return res.status(503).json({ error: 'Database unavailable' });
        }
        const setFields = { resourceLinkId, instructions, updatedAt: new Date().toISOString() };
        if (label) setFields.label = label;
        await discussionLabelsCollection.updateOne(
            { resourceLinkId },
            { $set: setFields },
            { upsert: true }
        );
        res.json({ success: true, resourceLinkId });
    } catch (error) {
        log.error('Error setting instructions:', error);
        res.status(500).json({ error: 'Failed to save instructions' });
    }
});




// Instructor-only view of deterministic prompt variants for an exam.
app.get('/api/instructor/prompt-variants', requireInstructor, (req, res) => {
    const disc = req.query.disc || req.session.user.disc;
    const spec = INSTRUCTION_VARIANTS[disc];
    if (!disc || !spec || !Array.isArray(spec.variants)) {
        return res.status(404).json({ error: 'No prompt variants configured for this discussion' });
    }
    res.json({
        disc,
        variants: spec.variants.map((variant, index) => ({
            id: variant.id || String.fromCharCode(65 + index),
            html: renderInstructionVariant(INSTRUCTIONS[disc], {
                id: variant.id || String.fromCharCode(65 + index),
                shortQuestionsHtml: variant.shortQuestionsHtml,
                longQuestionHtml: variant.longQuestionHtml
            })
        }))
    });
});

// Instructor-only access to streamed telemetry session summaries. Pass
// includeEvents=true to include the underlying server-received batches.
app.get('/api/instructor/telemetry', requireInstructor, async (req, res) => {
    try {
        const { authorEmail, authorId, disc, includeEvents } = req.query;
        if (!authorEmail && !authorId) {
            return res.status(400).json({ error: 'authorEmail or authorId is required' });
        }
        const query = { contextTitle: req.session.user.contextTitle };
        if (authorEmail) query.userEmail = authorEmail;
        if (authorId) query.authorId = authorId;
        const effectiveDisc = disc || req.session.user.disc;
        if (effectiveDisc) query.disc = effectiveDisc;

        let sessions;
        if (telemetrySessionsCollection) {
            sessions = await telemetrySessionsCollection.find(query).sort({ firstReceivedAtMs: 1 }).toArray();
        } else {
            sessions = (global.inMemoryTelemetrySessions || [])
                .filter(row => Object.entries(query).every(([key, value]) => row[key] === value))
                .sort((a, b) => (a.firstReceivedAtMs || 0) - (b.firstReceivedAtMs || 0));
        }
        sessions = sessions.map(session => {
            const out = { ...session };
            delete out._id;
            out.receivedDurationSeconds = out.firstReceivedAtMs && out.lastReceivedAtMs
                ? Math.round((out.lastReceivedAtMs - out.firstReceivedAtMs) / 1000)
                : 0;
            out.clientDurationSeconds = out.firstClientTimestamp && out.lastClientTimestamp
                ? Math.round((out.lastClientTimestamp - out.firstClientTimestamp) / 1000)
                : 0;
            return out;
        });

        const response = { count: sessions.length, sessions };
        if (includeEvents === 'true' || includeEvents === '1') {
            let batches;
            if (telemetryBatchesCollection) {
                batches = await telemetryBatchesCollection.find(query).sort({ receivedAtMs: 1, firstSeq: 1 }).limit(1000).toArray();
            } else {
                batches = (global.inMemoryTelemetryBatches || [])
                    .filter(row => Object.entries(query).every(([key, value]) => row[key] === value))
                    .sort((a, b) => (a.receivedAtMs - b.receivedAtMs) || (a.firstSeq - b.firstSeq))
                    .slice(0, 1000);
            }
            response.batches = batches.map(batch => {
                const out = { ...batch };
                delete out._id;
                return out;
            });
        }
        res.json(response);
    } catch (error) {
        log.error('Telemetry lookup error:', error);
        res.status(500).json({ error: 'Failed to load telemetry' });
    }
});


// ======================
// TIMED FINAL QUIZ
// ======================

const FINAL_QUIZ_PATH = process.env.FINAL_EXAM_QUESTIONS_PATH || path.join(__dirname, 'final-exam-questions.json');
const FINAL_QUIZ = JSON.parse(fs.readFileSync(FINAL_QUIZ_PATH, 'utf8'));
const QUIZ_DISC = '4424-final';
const quizQuestionMap = new Map(FINAL_QUIZ.questions.map(q => [q.id, q]));

function quizEnabled(user) { return EXAM_MODE && user?.disc === QUIZ_DISC; }
function quizQuery(user) { return { userEmail: user.email, resourceLinkId: user.resourceLinkId, disc: QUIZ_DISC }; }
function seededShuffle(items, seedText) {
    const arr = [...items];
    let seed = crypto.createHash('sha256').update(seedText).digest().readUInt32BE(0) || 1;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}
async function findQuizAttempt(user) {
    const q = quizQuery(user);
    if (quizAttemptsCollection) return quizAttemptsCollection.findOne(q);
    return (global.inMemoryQuizAttempts || []).find(a => Object.entries(q).every(([k,v]) => a[k]===v)) || null;
}
async function saveQuizAttempt(attempt) {
    const q = { userEmail: attempt.userEmail, resourceLinkId: attempt.resourceLinkId, disc: attempt.disc };
    const clean = { ...attempt }; delete clean._id;
    if (quizAttemptsCollection) await quizAttemptsCollection.updateOne(q, { $set: clean }, { upsert: true });
    else {
        global.inMemoryQuizAttempts = (global.inMemoryQuizAttempts || []).filter(a => !Object.entries(q).every(([k,v]) => a[k]===v));
        global.inMemoryQuizAttempts.push(clean);
    }
}
function currentQuizQuestion(attempt) {
    return quizQuestionMap.get(attempt.questionOrder[attempt.currentIndex]) || null;
}
function expireQuizAttempt(attempt, nowMs = Date.now()) {
    let changed = false;
    while (attempt.status === 'in_progress' && nowMs > attempt.questionDeadlineAtMs) {
        const q = currentQuizQuestion(attempt);
        if (!q) break;
        attempt.answers.push({ questionId: q.id, type: q.type, timedOut: true, answeredAtMs: attempt.questionDeadlineAtMs, selectedIndex: null, text: '', correct: false, pointsAwarded: 0 });
        attempt.currentIndex += 1; changed = true;
        if (attempt.currentIndex >= attempt.questionOrder.length) {
            attempt.status = 'completed'; attempt.completedAt = new Date(nowMs).toISOString(); attempt.completedAtMs = nowMs;
        } else {
            attempt.questionStartedAtMs = attempt.questionDeadlineAtMs;
            attempt.questionDeadlineAtMs = attempt.questionStartedAtMs + FINAL_QUIZ.questionSeconds * 1000;
        }
    }
    if (changed) recalcQuizScore(attempt);
    return changed;
}
function recalcQuizScore(attempt) {
    attempt.mcScore = attempt.answers.filter(a => a.type === 'mc' && a.correct).length;
    attempt.mcTotal = FINAL_QUIZ.questions.filter(q => q.type === 'mc').length;
    attempt.shortTotal = FINAL_QUIZ.questions.filter(q => q.type === 'short').length;
    attempt.shortScore = Object.values(attempt.shortScores || {}).reduce((a,b) => a + Number(b || 0), 0);
}
function publicQuizState(attempt) {
    const base = { enabled: true, questionCount: FINAL_QUIZ.questions.length, questionSeconds: FINAL_QUIZ.questionSeconds, serverNowMs: Date.now() };
    if (!attempt) return { ...base, status: 'not_started' };
    expireQuizAttempt(attempt);
    if (attempt.status === 'completed') {
        recalcQuizScore(attempt);
        return { ...base, status: 'completed', answeredCount: attempt.answers.length, mcScore: attempt.mcScore, mcTotal: attempt.mcTotal, shortTotal: attempt.shortTotal, completedAt: attempt.completedAt };
    }
    const q = currentQuizQuestion(attempt);
    const order = attempt.optionOrders[q.id] || q.options?.map((_,i)=>i) || [];
    return { ...base, status: 'in_progress', currentIndex: attempt.currentIndex, answeredCount: attempt.answers.length,
        deadlineAtMs: attempt.questionDeadlineAtMs, startedAtMs: attempt.questionStartedAtMs,
        question: { id: q.id, type: q.type, topic: q.topic, prompt: q.prompt, options: q.options ? order.map(i => q.options[i]) : undefined, maxChars: q.maxChars } };
}
function quizIdentity(user) {
    return { userEmail: user.email, authorId: user.id, authorName: user.name, contextId: user.contextId, contextTitle: user.contextTitle, resourceLinkId: user.resourceLinkId, resourceLinkTitle: user.resourceLinkTitle, disc: QUIZ_DISC };
}
app.get('/api/quiz/state', requireAuth, async (req,res) => {
    if (!quizEnabled(req.session.user)) return res.status(404).json({ error: 'Quiz mode is not enabled for this launch' });
    const attempt = await findQuizAttempt(req.session.user);
    if (attempt && expireQuizAttempt(attempt)) await saveQuizAttempt(attempt);
    res.json(publicQuizState(attempt));
});
app.post('/api/quiz/start', requireAuth, apiLimiter, async (req,res) => {
    if (!quizEnabled(req.session.user)) return res.status(404).json({ error: 'Quiz mode is not enabled for this launch' });
    const due = getInitialPostDue(req.session.user.disc, req.session.user.id);
    if (due && new Date() > new Date(due)) return res.status(403).json({ error: 'The final exam deadline has passed' });
    let attempt = await findQuizAttempt(req.session.user);
    if (!attempt) {
        const now = Date.now(); const seed = `${req.session.user.id}:${req.session.user.email}:${QUIZ_DISC}`;
        const order = seededShuffle(FINAL_QUIZ.questions.map(q=>q.id), seed+':questions');
        const optionOrders = {};
        for (const q of FINAL_QUIZ.questions.filter(q=>q.type==='mc')) optionOrders[q.id]=seededShuffle(q.options.map((_,i)=>i), seed+':options:'+q.id);
        attempt = { ...quizIdentity(req.session.user), status:'in_progress', questionOrder:order, optionOrders, currentIndex:0, answers:[], shortScores:{}, startedAt:new Date(now).toISOString(), startedAtMs:now, questionStartedAtMs:now, questionDeadlineAtMs:now+FINAL_QUIZ.questionSeconds*1000 };
        await saveQuizAttempt(attempt);
    }
    res.json(publicQuizState(attempt));
});
app.post('/api/quiz/answer', requireAuth, apiLimiter, async (req,res) => {
    if (!quizEnabled(req.session.user)) return res.status(404).json({ error: 'Quiz mode is not enabled for this launch' });
    const attempt = await findQuizAttempt(req.session.user);
    if (!attempt) return res.status(400).json({ error: 'Quiz attempt has not started' });
    if (expireQuizAttempt(attempt)) { await saveQuizAttempt(attempt); return res.json(publicQuizState(attempt)); }
    if (attempt.status !== 'in_progress') return res.json(publicQuizState(attempt));
    const q = currentQuizQuestion(attempt);
    if (req.body.questionId !== q.id) return res.status(409).json({ error: 'Question is no longer active', state: publicQuizState(attempt) });
    const now = Date.now();
    const answer = { questionId:q.id, type:q.type, answeredAtMs:now, timedOut:false };
    if (q.type === 'mc') {
        const selected = Number(req.body.selectedIndex);
        if (!Number.isInteger(selected) || selected < 0 || selected >= q.options.length) return res.status(400).json({ error: 'valid selectedIndex is required' });
        const originalIndex = (attempt.optionOrders[q.id] || q.options.map((_,i)=>i))[selected];
        answer.selectedIndex = originalIndex;
        answer.correct = originalIndex === q.correctIndex;
        answer.pointsAwarded = answer.correct ? q.points : 0;
    } else {
        answer.text = String(req.body.text || '').slice(0, q.maxChars || 1200);
        answer.correct = false; answer.pointsAwarded = 0;
    }
    attempt.answers.push(answer); attempt.currentIndex += 1;
    if (attempt.currentIndex >= attempt.questionOrder.length) { attempt.status='completed'; attempt.completedAt=new Date(now).toISOString(); attempt.completedAtMs=now; }
    else { attempt.questionStartedAtMs=now; attempt.questionDeadlineAtMs=now+FINAL_QUIZ.questionSeconds*1000; }
    recalcQuizScore(attempt); await saveQuizAttempt(attempt);
    res.json(publicQuizState(attempt));
});

// Instructor-only quiz attempt review. authorEmail returns full answers; otherwise summaries.
app.get('/api/instructor/quiz-attempts', requireInstructor, async (req,res) => {
    const query = { contextTitle: req.session.user.contextTitle, disc: req.query.disc || QUIZ_DISC };
    if (req.query.authorEmail) query.userEmail = req.query.authorEmail;
    let rows;
    if (quizAttemptsCollection) rows = await quizAttemptsCollection.find(query).sort({ startedAtMs:1 }).toArray();
    else rows = (global.inMemoryQuizAttempts || []).filter(a => Object.entries(query).every(([k,v]) => a[k]===v));
    rows = rows.map(a => {
        const x={...a}; delete x._id;
        if (!req.query.authorEmail) { delete x.answers; delete x.optionOrders; delete x.questionOrder; }
        else x.answers = (x.answers || []).map(answer => {
            const q = quizQuestionMap.get(answer.questionId) || {};
            return { ...answer, prompt:q.prompt, topic:q.topic, correctIndex:q.correctIndex, correctOption:q.options?.[q.correctIndex], selectedOption:q.options?.[answer.selectedIndex], expectedPoints:q.expectedPoints };
        });
        return x;
    });
    res.json({ count: rows.length, attempts: rows });
});


// Instructor-only short-answer scoring. scores is a map of short-answer
// question ids to points (0-1 each). This stores a final percent for review;
// the existing /api/instructor/grade endpoint can pass that score to D2L.
app.post('/api/instructor/quiz-score', requireInstructor, async (req,res) => {
    try {
        const { authorEmail, disc = QUIZ_DISC, scores } = req.body || {};
        if (!authorEmail || !scores || typeof scores !== 'object') return res.status(400).json({ error: 'authorEmail and scores are required' });
        const query = { contextTitle: req.session.user.contextTitle, userEmail: authorEmail, disc };
        let attempt;
        if (quizAttemptsCollection) attempt = await quizAttemptsCollection.findOne(query);
        else attempt = (global.inMemoryQuizAttempts || []).find(a => Object.entries(query).every(([k,v]) => a[k]===v));
        if (!attempt) return res.status(404).json({ error: 'Quiz attempt not found' });
        attempt.shortScores = attempt.shortScores || {};
        for (const [qid, value] of Object.entries(scores)) {
            const q = quizQuestionMap.get(qid);
            if (!q || q.type !== 'short') return res.status(400).json({ error: `Unknown short-answer question: ${qid}` });
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > q.points) return res.status(400).json({ error: `Score for ${qid} must be 0-${q.points}` });
            attempt.shortScores[qid] = n;
        }
        recalcQuizScore(attempt);
        attempt.finalPercent = Math.round(((attempt.mcScore + attempt.shortScore) / FINAL_QUIZ.questions.length) * 10000) / 100;
        attempt.shortGradedAt = new Date().toISOString();
        attempt.shortGradedBy = req.session.user.name;
        await saveQuizAttempt(attempt);
        res.json({ success:true, mcScore:attempt.mcScore, mcTotal:attempt.mcTotal, shortScore:attempt.shortScore, shortTotal:attempt.shortTotal, finalPercent:attempt.finalPercent });
    } catch (e) { log.error('Quiz scoring error:', e); res.status(500).json({ error: 'Failed to score quiz' }); }
});

// Instructor-only forensic access to versioned draft snapshots. By default
// this returns compact metadata; pass includeText=true when a full snapshot
// body is needed for authorship review. Results are always scoped to the
// instructor's course contextTitle.
app.get('/api/instructor/draft-snapshots', requireInstructor, async (req, res) => {
    try {
        const { authorEmail, authorId, resourceLinkId, disc, includeText } = req.query;
        if (!authorEmail && !authorId) {
            return res.status(400).json({ error: 'authorEmail or authorId is required' });
        }

        const query = { contextTitle: req.session.user.contextTitle };
        if (authorEmail) query.userEmail = authorEmail;
        if (authorId) query.authorId = authorId;
        if (resourceLinkId) query.resourceLinkId = resourceLinkId;
        const effectiveDisc = disc || req.session.user.disc;
        if (effectiveDisc) query.disc = effectiveDisc;

        const limit = Math.max(1, Math.min(parseInt(req.query.limit || '500', 10) || 500, 1000));
        let snapshots;
        if (draftSnapshotsCollection) {
            snapshots = await draftSnapshotsCollection
                .find(query)
                .sort({ savedAtMs: 1 })
                .limit(limit)
                .toArray();
        } else {
            snapshots = (global.inMemoryDraftSnapshots || [])
                .filter(s => Object.entries(query).every(([key, value]) => s[key] === value))
                .sort((a, b) => a.savedAtMs - b.savedAtMs)
                .slice(0, limit);
        }

        const includeBodies = includeText === 'true' || includeText === '1';
        const results = snapshots.map((snapshot) => {
            const out = { ...snapshot };
            delete out._id;
            if (!includeBodies) {
                out.textPreview = (out.text || '').slice(0, 180);
                delete out.text;
                delete out.scratchPad;
                delete out.pasted;
            }
            return out;
        });

        res.json({
            count: results.length,
            limit,
            includeText: includeBodies,
            snapshots: results
        });
    } catch (error) {
        log.error('Draft snapshot lookup error:', error);
        res.status(500).json({ error: 'Failed to load draft snapshots' });
    }
});

// ======================
// API: Grade Passback
// ======================

app.post('/api/instructor/grade', requireInstructor, async (req, res) => {
    try {
        const { authorId, score, feedback } = req.body;
        const resourceLinkId = req.session.user.resourceLinkId;
        const disc = req.session.user.disc;

        if (typeof score !== 'number' || score < 0 || score > 100) {
            return res.status(400).json({ error: 'Score must be between 0 and 100' });
        }

        // Find the student's outcomes record (resultSourcedId + outcomeServiceUrl) for THIS disc.
        // discMappings is keyed by resourceLinkId (unique per placed link), so resolve the set of
        // links that belong to this disc, then look up the student's per-link outcome record.
        // Using the instructor's resourceLinkId would send grades to the wrong gradebook item when
        // multiple discussion links exist in the course.
        let outcomesData;
        if (outcomesCollection && discMappingsCollection && disc) {
            const discLinkIds = await discMappingsCollection.distinct('resourceLinkId', { disc });
            if (discLinkIds.length) {
                outcomesData = await outcomesCollection.findOne({
                    userId: authorId,
                    resourceLinkId: { $in: discLinkIds }
                });
            }
        }
        // Fallback: find by userId + the instructor's resourceLinkId (works if only one discussion)
        if (!outcomesData && outcomesCollection) {
            outcomesData = await outcomesCollection.findOne({ userId: authorId, resourceLinkId });
        } else if (!outcomesData) {
            outcomesData = (global.inMemoryOutcomes || {})[`${authorId}:${resourceLinkId}`];
        }

        if (!outcomesData || !outcomesData.outcomeServiceUrl || !outcomesData.resultSourcedId) {
            return res.status(400).json({ error: 'Grade passback not available for this student. They must launch the tool from D2L first.' });
        }

        // Send grade to D2L via LTI Outcomes Service
        const normalizedScore = score / 100; // LTI expects 0.0-1.0
        const result = await sendLTIGrade(
            outcomesData.outcomeServiceUrl,
            outcomesData.resultSourcedId,
            normalizedScore,
            outcomesData.consumerKey
        );

        if (!result.success) {
            log.error('LTI grade passback failed:', JSON.stringify({
                httpStatus: result.statusCode,
                codeMajor: result.codeMajor,
                codeMinor: result.codeMinor,
                description: result.description
            }));
            if (passbackLogCollection) {
                await passbackLogCollection.insertOne({
                    at: new Date().toISOString(),
                    authorId,
                    disc: disc || null,
                    instructorResourceLinkId: resourceLinkId,
                    studentResourceLinkId: outcomesData.resourceLinkId,
                    outcomeServiceUrl: outcomesData.outcomeServiceUrl,
                    consumerKeyUsed: outcomesData.consumerKey || config.lti.consumerKey,
                    score,
                    httpStatus: result.statusCode,
                    codeMajor: result.codeMajor,
                    codeMinor: result.codeMinor,
                    description: result.description,
                    raw: result.raw
                }).catch(() => {});
            }
            const detail = result.description ? ` D2L said: "${result.description}".` : '';
            return res.status(500).json({ error: `Failed to send grade to D2L.${detail}` });
        }

        // Store grade locally on the student's posts for this discussion. Match by disc when
        // known (the instructor's resourceLinkId may differ from the student's link), otherwise
        // fall back to the student's own resourceLinkId from their outcomes record.
        if (postsCollection) {
            const gradeQuery = disc
                ? { authorId, disc }
                : { authorId, resourceLinkId: outcomesData.resourceLinkId || resourceLinkId };
            await postsCollection.updateMany(
                gradeQuery,
                { $set: { grade: score, gradeFeedback: feedback || '', gradedAt: new Date().toISOString(), gradedBy: req.session.user.name } }
            );
        }

        log.info(`Grade sent to D2L: ${outcomesData.userName} = ${score}/100 for ${disc || resourceLinkId}`);
        res.json({ success: true, message: `Grade of ${score}/100 sent to D2L gradebook` });
    } catch (error) {
        log.error('Grade submission error:', error);
        res.status(500).json({ error: 'Failed to submit grade' });
    }
});

// Builds a signed LTI 1.1 Basic Outcomes request and returns D2L's parsed response.
// Signing uses ims-lti's HMAC_SHA1 helper so the OAuth base string (including
// oauth_body_hash and any query parameters on the service URL) matches the spec.
function sendOutcomeRequest({ serviceUrl, sourcedId, consumerKey, operation, score }) {
    return new Promise((resolve) => {
        const https = require('https');
        const http = require('http');
        const url = require('url');
        const xml2js = require('xml2js');
        const HMAC_SHA1 = require('ims-lti/lib/hmac-sha1');
        const ltiUtils = require('ims-lti/lib/utils');

        const key = consumerKey || config.lti.consumerKey;
        const messageId = crypto.randomBytes(16).toString('hex');
        const resultXml = operation === 'replaceResult'
            ? `
        <result>
          <resultScore>
            <language>en</language>
            <textString>${score}</textString>
          </resultScore>
        </result>`
            : '';

        const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>
<imsx_POXEnvelopeRequest xmlns="http://www.imsglobal.org/services/ltiv1p1/xsd/imsoms_v1p0">
  <imsx_POXHeader>
    <imsx_POXRequestHeaderInfo>
      <imsx_version>V1.0</imsx_version>
      <imsx_messageIdentifier>${messageId}</imsx_messageIdentifier>
    </imsx_POXRequestHeaderInfo>
  </imsx_POXHeader>
  <imsx_POXBody>
    <${operation}Request>
      <resultRecord>
        <sourcedGUID>
          <sourcedId>${escapeXml(sourcedId)}</sourcedId>
        </sourcedGUID>${resultXml}
      </resultRecord>
    </${operation}Request>
  </imsx_POXBody>
</imsx_POXEnvelopeRequest>`;

        const parts = url.parse(serviceUrl, true);
        const oauthUrl = parts.protocol + '//' + parts.host + parts.pathname;

        const oauthParams = {
            oauth_version: '1.0',
            oauth_nonce: crypto.randomBytes(16).toString('hex'),
            oauth_timestamp: Math.round(Date.now() / 1000),
            oauth_consumer_key: key,
            oauth_body_hash: crypto.createHash('sha1').update(xmlBody).digest('base64'),
            oauth_signature_method: 'HMAC-SHA1'
        };
        oauthParams.oauth_signature = new HMAC_SHA1().build_signature_raw(
            oauthUrl, parts, 'POST', oauthParams, config.lti.consumerSecret
        );

        const authHeader = 'OAuth realm="",' + Object.entries(oauthParams)
            .map(([k, v]) => `${k}="${ltiUtils.special_encode(v)}"`).join(',');

        const transport = parts.protocol === 'https:' ? https : http;
        const apiReq = transport.request({
            hostname: parts.hostname,
            port: parts.port,
            path: parts.path,
            method: 'POST',
            headers: {
                'Content-Type': 'application/xml',
                'Content-Length': Buffer.byteLength(xmlBody),
                'Authorization': authHeader
            }
        }, (apiRes) => {
            let raw = '';
            apiRes.setEncoding('utf8');
            apiRes.on('data', (chunk) => { raw += chunk; });
            apiRes.on('end', () => {
                xml2js.parseString(raw, { trim: true }, (err, parsed) => {
                    const nav = (obj, path) => {
                        for (const part of path.split('.')) obj = obj && obj[part] && obj[part][0];
                        return obj;
                    };
                    const envelope = parsed && parsed.imsx_POXEnvelopeResponse;
                    const statusPath = 'imsx_POXHeader.imsx_POXResponseHeaderInfo.imsx_statusInfo';
                    const codeMajor = nav(envelope, `${statusPath}.imsx_codeMajor`);
                    const description = nav(envelope, `${statusPath}.imsx_description`);
                    const codeMinor = nav(envelope, `${statusPath}.imsx_codeMinor.imsx_codeMinorField.imsx_codeMinorFieldValue`);
                    resolve({
                        success: codeMajor === 'success' && apiRes.statusCode >= 200 && apiRes.statusCode < 300,
                        statusCode: apiRes.statusCode,
                        codeMajor: codeMajor || null,
                        codeMinor: codeMinor || null,
                        description: description || (err ? 'Invalid XML in response' : null),
                        raw: raw.slice(0, 2000)
                    });
                });
            });
        });

        apiReq.on('error', (e) => {
            resolve({ success: false, statusCode: 0, codeMajor: null, codeMinor: null, description: e.message, raw: '' });
        });
        apiReq.setTimeout(15000, () => {
            apiReq.destroy();
            resolve({ success: false, statusCode: 0, codeMajor: null, codeMinor: null, description: 'Timed out contacting D2L', raw: '' });
        });
        apiReq.write(xmlBody);
        apiReq.end();
    });
}

function escapeXml(str) {
    return String(str).replace(/[<>&'"]/g, (c) => (
        { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]
    ));
}

function sendLTIGrade(serviceUrl, sourcedId, score, consumerKey) {
    return sendOutcomeRequest({
        serviceUrl,
        sourcedId,
        consumerKey,
        operation: 'replaceResult',
        score: score.toFixed(4)
    });
}

// ======================
// STATIC FILES
// ======================

const allowedFiles = ['discussion.html', 'instructor.html', 'pick-discussion.html', 'styles.css', 'script.js', 'discussion.js'];
if (isDev) {
    allowedFiles.push('test-launch.html', 'ment4424-demo-launch.html');
}

app.get('/:file', (req, res, next) => {
    const file = req.params.file;
    if (allowedFiles.includes(file)) {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        return res.sendFile(path.join(__dirname, file));
    }
    next();
});

app.get('/', (req, res) => {
    if (req.session.user) {
        return res.redirect(req.session.user.isInstructor ? '/instructor.html' : '/discussion.html');
    }
    if (isDev) {
        return res.send(`
            <h2>KSU Discussion LTI — Dev Mode</h2>
            <p><a href="/dev/login?role=student">Login as Student</a></p>
            <p><a href="/dev/login?role=instructor">Login as Instructor</a></p>
        `);
    }
    res.status(403).send('Please launch this tool from D2L.');
});

// Global error handler to prevent default Express 500 HTML pages from leaking to users
app.use((err, req, res, next) => {
    log.error('[Express] Unhandled error:', err);
    if (!res.headersSent) {
        res.status(500).send('Internal server error during LTI launch.');
    } else {
        next(err);
    }
});

// ======================
// START
// ======================

app.listen(PORT, () => {
    log.info(`✅ KSU Discussion LTI running on port ${PORT}`);
    log.info(`   Environment: ${isDev ? 'development' : 'production'}`);
    if (isDev) {
        log.info(`   Dev login: http://localhost:${PORT}/dev/login?role=student`);
        log.info(`   Instructor: http://localhost:${PORT}/dev/login?role=instructor`);
    }
});

// Connect to MongoDB in the background — don't block server startup.
// Render's health check will fail (502) if the port isn't listening quickly enough.
connectDatabase().catch(err => log.error('Database connection error:', err));
