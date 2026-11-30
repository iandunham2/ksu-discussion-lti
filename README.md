# AI-Monitored Discussion Tool

An LTI 1.1 discussion board for D2L Brightspace. Student posts are analyzed by an AI detector (**Pangram preferred**, Sapling fallback) and monitored with real-time typing analytics to help instructors spot potentially AI-generated submissions.

## Features

### For Students
- ✍️ Clean, distraction-free discussion composer
- 🔒 Paste protection in the main editor (typing must be original)
- 📋 Optional "Paste Field" per post for links, images, and pasted references
- 🔐 LTI 1.1 launch authentication from D2L
- ✅ Write new posts and reply to classmates
- 🎓 Optional **Exam Mode** (set `EXAM_MODE=true`) for isolated, single-submission take-home exams

### For Instructors
- 📊 Dashboard with all posts in the course
- 🎯 Dual-layer detection:
  - **AI Detection**: content-based AI probability (Pangram preferred, Sapling fallback)
  - **Typing Pattern Analysis**: behavioral keystroke analytics
- 🚨 Risk scoring (High / Medium / Low)
- 📈 Detailed metrics per post:
  - AI probability percentage
  - Typing suspicion score
  - Correction ratio
  - Paste event detection
  - Suspicious refocuses and WPM spikes
  - DOM injection forensics (inserted text, input type, and mutation records)
- 🏷️ Per-discussion labels (instructor can rename each module)
- 🔍 Expandable post detail views
- ⚡ Manual refresh so grading work is not lost
- 🏆 Grade passback directly to the D2L gradebook (with feedback)

## Technology Stack

- **Frontend**: Vanilla JavaScript, HTML5, CSS3
- **Backend**: Node.js with Express
- **Database**: MongoDB
- **LTI Launch**: LTI 1.1 (OAuth 1.0a signature validation via `ims-lti`)
- **AI Detection**: Pangram API preferred, Sapling API fallback
- **Session Management**: Express-session with MongoDB store

## Quick Start (Development)

```bash
# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env with your LTI key/secret, Sapling key, MongoDB URI, etc.

# Start the development server
node server.js

# Access
curl http://localhost:3000/health
```

## Exam Mode

The same package can run as an **isolated, AI-monitored exam tool** by launching with the `EXAM_MODE=true` environment variable and a separate `exams.json` configuration.

- Students can make **one submission** per exam; subsequent top-level posts are rejected.
- **Replies are disabled**; the tool behaves as a single-submission essay workspace.
- Students see **only their own submission**; other students' responses are hidden.
- Paste protection, typing analytics, AI detection, and instructor grade passback all work the same way.
- Exam deployments retain bounded, versioned draft snapshots so instructors can review the writing process and recover unsubmitted work. Snapshots are exam-only, deduplicated, throttled, and capped per student to control storage growth.
- Exams can use deterministic per-student prompt variants loaded from `instructionVariants` in `exams.json`; the assigned variant is computed server-side from the stable user identity and stored on the submission.
- Exam deployments accept streamed client telemetry batches, validate sequence/timestamp structure server-side, and expose session summaries through the instructor API. Telemetry is corroborating evidence, not proof.
- To run a dedicated exam deployment alongside the discussion deployment, use `exam-server.js` (or the `ksu-exam-lti` package in `windsurf-discussion-merge`).

```bash
# Run the exam tool locally
EXAM_MODE=true DISCUSSIONS_CONFIG_PATH=./exams.json node server.js

# Or use the wrapper
node exam-server.js
```

The `render.yaml` in this repo also defines a second Render service, `ksu-exam-lti`, so a single repository can deploy both the discussion tool and the exam tool.

## Production Deployment

For admin/operations details, see [`DEVELOPER-NOTES.md`](DEVELOPER-NOTES.md).

### Quick Production Start

```bash
# 1. Configure environment
cp .env.example .env
nano .env

# 2. Install dependencies
npm install --production

# 3. Start the server
node server.js
```

### Render (free tier)

This is the fastest way to get a public LTI endpoint for D2L.

1. **Create a free Render account**
   - Go to [https://render.com](https://render.com) and sign up with GitHub.

2. **Create a new Web Service from this repo**
   - In the Render dashboard, click **New + → Web Service**.
   - Connect the GitHub repository that contains this tool.
   - Render will detect the `render.yaml` blueprint and set:
     - **Runtime**: Node
     - **Build command**: `npm install`
     - **Start command**: `node server.js`

3. **Set the required environment variables**
   - In the Render dashboard for the service, go to **Environment → Environment Variables** and add:
     - `LTI_CONSUMER_KEY` — your LTI 1.1 consumer key
     - `LTI_CONSUMER_SECRET` — your LTI 1.1 shared secret
     - `SAPLING_API_KEY` — get a free key from [https://sapling.ai/ai-content-detector](https://sapling.ai/ai-content-detector)
     - `MONGODB_URI` — a MongoDB Atlas or other MongoDB connection string
     - `LTI_FRAME_ANCESTORS` — your Brightspace domains (e.g. `https://kennesaw.view.usg.edu,https://*.view.usg.edu`)
   - Leave `SESSION_SECRET` with **Generate Value** enabled, or set your own.

4. **Deploy and get the URL**
   - Click **Deploy**. Render will give you a URL like `https://ksu-discussion-lti.onrender.com`.
   - The LTI launch URL is `https://<your-render-host>/lti/launch`.

5. **D2L course shell setup**
   - See [`INSTRUCTOR-GUIDE.md`](INSTRUCTOR-GUIDE.md) for step-by-step instructions on registering the tool and adding it to a D2L course.

## Configuration

### Environment Variables

```bash
# Server
PORT=3000
NODE_ENV=production

# LTI 1.1 credentials (must match the values in D2L)
LTI_CONSUMER_KEY=your_key
LTI_CONSUMER_SECRET=your_secret

# Allowed Brightspace frame ancestors
LTI_FRAME_ANCESTORS=https://your-school.brightspace.com,https://*.view.usg.edu

# Sapling AI detector (free account at https://sapling.ai/ai-content-detector)
SAPLING_API_KEY=your-sapling-api-key

# Database
MONGODB_URI=mongodb://localhost:27017/ksu-discussion

# Session cookie secret
SESSION_SECRET=a-long-random-string
```

See `.env.example` for all available options.

### Discussion mapping (`discussions.json`)

Discussion topic IDs, link titles, instruction HTML, and allowed options are loaded from `discussions.json` at startup. Edit this file to add or change course/topic mappings without touching code.

```json
{
  "topicIdToDisc": {
    "62324565": "3300-disc0"
  },
  "titleToDisc": {
    "Module 1 Discussion": "3340-mod1"
  },
  "instructions": {
    "3300-disc0": "<h3>Discussion 0: Introduce Yourself</h3><p>...</p>"
  },
  "initialPostDue": {
    "4424-disc0": "2026-08-28T03:59:00.000Z"
  },
  "blockedDiscPrefixes": ["3340-"],
  "discOptions": [
    { "value": "3300-disc0", "label": "Discussion 0" },
    { "value": "3300-disc1", "label": "Discussion 1" }
  ]
}
```

`initialPostDue` is optional. When set, the tool will reject new top-level posts after the configured timestamp while still allowing replies until the D2L topic's own due date. Discussions with no `initialPostDue` entry are unaffected.

`discussion-config.js` exposes `resolveDisc`, `discFromTitle`, `getInstructions`, `getInitialPostDue`, and `getDiscOptions`, so the server can be configured for any course without code changes.

### Content Security Policy

The `frame-ancestors` CSP directive is driven by the `LTI_FRAME_ANCESTORS` environment variable (comma-separated list of Brightspace hostnames). If not set, only the tool's own origin can frame it.

```bash
LTI_FRAME_ANCESTORS=https://kennesaw.view.usg.edu,https://*.view.usg.edu
```

## How It Works

### Student Workflow

1. Student clicks the LTI link in a D2L module.
2. D2L launches the student into the tool via an LTI 1.1 POST, passing name, email, role, and course context.
3. Student writes a post in the composer; every keystroke is timestamped.
4. On submit, the text is sent to the configured AI detector (if the post is long enough).
5. Keystroke timing, paste attempts, focus/refocus behavior, and the AI-detection score are combined into a composite risk score.
6. The post is stored in MongoDB and the student sees the updated thread.

### Instructor Workflow

1. Instructor clicks the same LTI link.
2. The instructor dashboard loads all posts for that course context.
3. Select a module, thread, or risk level to filter.
4. Expand any post to see full text, AI probability, and typing analytics.
5. Enter a score (0–100) and optional feedback in the grade panel for each student, then click **Send Grade to D2L**.
6. Click ✏️ Rename to give a discussion link a meaningful display label.
7. Use **Refresh** to load new posts; the dashboard no longer auto-refreshes so grading work is not lost.

### Risk Scoring

- **High Risk**: Both AI detection and typing patterns indicate AI use.
- **Medium Risk**: One indicator is suspicious.
- **Low Risk**: Both indicators suggest human authorship.

## Security Features

- 🔐 LTI 1.1 OAuth-signature validation
- 🔒 HTTPS/SSL required in production
- 🛡️ Helmet.js security headers
- 🌐 Configurable frame ancestors and CORS
- 🔑 Secure session management with MongoDB-backed stores
- 👥 Role-based access control (Student/Instructor from LTI roles)
- 📝 Redacted, timestamped logging via `d2l-shared`
- 🗄️ MongoDB with authentication
- 🔑 Short-lived `X-LTI-Token` fallback for Safari ITP / third-party cookie blocking

## API Endpoints

### Student Endpoints

- `GET /discussion?disc=...` — Student discussion view (requires LTI session)
- `GET /api/posts` — Get posts for the current module
- `POST /api/posts` — Submit a new post or reply
- `POST /api/save-draft` — Save a draft
- `GET /api/load-draft` — Load the current user's draft

### Instructor Endpoints

- `GET /instructor.html` — Instructor dashboard (instructor only)
- `GET /api/instructor/posts` — Get posts for the course (instructor only)
- `GET /api/instructor/disc-list` — List discussion keys that have posts, with instructor labels (instructor only)
- `POST /api/instructor/set-disc` — Set the active discussion for the instructor session
- `POST /api/instructor/grade` — Send a score and feedback to the D2L gradebook (instructor only)
- `POST /api/instructor/discussion-label` — Rename a discussion link and/or update its instructions (instructor only)
- `POST /api/instructor/set-instructions` — Pre-populate instructions before any posts exist (instructor only)
- `GET /api/instructor/draft-snapshots?authorEmail=...&disc=...` — Get versioned exam draft snapshots for one student (instructor only). Returns metadata and text previews by default; add `includeText=true` for full snapshot bodies.
- `GET /api/instructor/telemetry?authorEmail=...&disc=...` — Get streamed telemetry session summaries for one student (instructor only). Add `includeEvents=true` to include server-received event batches.
- `GET /api/instructor/prompt-variants?disc=...` — Render configured deterministic prompt variants when an exam uses them (instructor only).
- `GET /api/quiz/state`, `POST /api/quiz/start`, `POST /api/quiz/answer` — Timed quiz-mode final exam flow for the configured final exam.
- `GET /api/instructor/quiz-attempts?authorEmail=...&disc=...` — Review quiz attempts, answers, correct options, and short-answer rubrics (instructor only).
- `POST /api/instructor/quiz-score` — Record short-answer scores and compute the final quiz percentage (instructor only).
- `POST /api/telemetry/events` — Accept a batch of client telemetry events on exam deployments (student session required).


### Exam draft-snapshot API

Exam deployments store append-only draft versions in the `draftSnapshots` collection. Each save is deduplicated by content hash, small rapid autosaves are collapsed, and storage is capped per student per exam. A terminal `submission` snapshot is written server-side when the exam is submitted, so the final artifact does not depend on a subsequent client request.

Instructor API examples:

```bash
# Metadata and previews only
GET /api/instructor/draft-snapshots?authorEmail=student%40kennesaw.edu&disc=4424-final

# Full text for authorship review
GET /api/instructor/draft-snapshots?authorEmail=student%40kennesaw.edu&disc=4424-final&includeText=true
```

Each snapshot includes `sequence`, `source` (`manual`, `autosave`, `beacon`, or `submission`), server timestamp, word/character counts, content hash, and bounded client-reported keystroke summary fields. Treat client-reported metadata as corroborating evidence rather than proof.


### Streamed telemetry and prompt variants

Exam clients batch non-content telemetry events such as input timing, text-length deltas, focus transitions, paste-block events, WPM samples, and submission lifecycle events. Batches are sent to `POST /api/telemetry/events` with a client session id and monotonic sequence numbers. The server validates event shape and ordering, timestamps batches on receipt, stores them in `telemetryBatches`, and maintains per-session summaries in `telemetrySessions`. Because all client telemetry can theoretically be fabricated, use it as corroborating process evidence rather than proof.

`instructionVariants` in `exams.json` can define variant-specific short- and long-question HTML for placeholders in the base instructions. The server chooses the variant deterministically from the student identity and exam key, returns the rendered instructions from `/api/user`, and stores `promptVariant` on each submission.


### Timed quiz-mode final exams

When the final exam disc is launched on an exam deployment, the essay composer is replaced by a server-controlled timed quiz. The configured final currently has 40 multiple-choice questions and 10 short-answer questions. The server stores attempts in `quizAttempts`, randomizes question and option order deterministically per student, exposes only the active question, enforces a hard 60-second per-question deadline using server time, prevents backward movement, and automatically expires unanswered questions even if the student closes the browser. Correct answers are not sent to the client. Multiple-choice responses are scored server-side; short answers are stored for instructor review through the API.

### Other Endpoints

- `GET /health` — Render health check (returns `version`, `commit`, `nodeEnv`, and `timestamp`)
- `GET /api/session-check` — Check whether the current session/token is authenticated
- `GET /` — Dev mode landing page
- `POST /lti/launch` — LTI 1.1 launch handler
- `POST /api/client-error` — Client-side error logging endpoint

## Monitoring

```bash
# View logs (if using PM2)
pm2 logs ksu-discussion-lti

# Or follow Node stdout/stderr directly
node server.js | tee -a app.log
```

## Troubleshooting

See [`INSTRUCTOR-GUIDE.md`](INSTRUCTOR-GUIDE.md) for instructor-facing issues and setup steps.

### Common Issues

**Students see "LTI launch validation failed"**
- Verify that the Consumer Key and Consumer Secret in D2L match the app environment exactly.
- Confirm the LTI link URL is `https://<your-host>/lti/launch`.

**Students can see other modules' posts**
- Verify each module has its own LTI link (each gets a unique `resource_link_id` in D2L).

**Instructor dashboard is empty**
- Confirm the D2L launch sends the instructor role.
- Check that `contextTitle` from the launch matches the course.

**AI detection not running**
- Verify `SAPLING_API_KEY` is set.
- Posts shorter than ~50 characters are not sent to Sapling.

**Grade passback shows "Grade passback not available for this student"**
- The student must launch the same LTI link at least once before a grade can be sent.
- The LTI link in D2L must be associated with a grade item so D2L sends the `lis_outcome_service_url`.

**Instructor UI works in Chrome but not Safari**
- Safari's Intelligent Tracking Prevention (ITP) can block session cookies inside a D2L iframe.
- The app falls back to an `X-LTI-Token` header, so most Safari users still work, but if the launch URL token is stripped by a browser extension or redirect, relaunch from D2L.

## Email Draft Agent (`email-agent/`)

An always-on email triage agent also runs inside this service (no separate
host). When `EMAIL_AGENT_ENABLED=true`, it:

- Polls Ian's Exchange Online inbox every ~15 min via Microsoft Graph
  (delegated `Mail.ReadWrite` token — **no `Mail.Send` scope**, so it can never
  send mail).
- Queues messages that need replies and spawns a Devin Cloud session to
  compose each draft (`createReplyAll` → lands in Outlook Drafts).
- Keeps the Brightspace/D2L session cookie warm (`whoami` ping each poll) so
  course-question lookups work without re-authentication.
- Serves a status page at **`/agent/status`** (green/yellow/red + recent drafts).

State, queue, and the encrypted token vault live in MongoDB (`agentState`,
`agentQueue`, `agentStatus`, `agentVault` collections). Cloud-session code
(prompt, Graph helper, vendored brightspace build) lives in the private
`iandunham2/email-agent` repo.

Required env vars (see `render.yaml`): `EMAIL_AGENT_ENABLED`, `AGENT_SHARED_SECRET`,
`AGENT_VAULT_KEY`, `AGENT_API_BASE`, `DEVIN_PAT`, `DEVIN_ORG_ID`,
`EMAIL_AGENT_REPO`, `BRIGHTSPACE_SESSION_KEY`, `KSU_D2L_PASSWORD`,
`AGENT_SELF_ADDRESS`.

## License

MIT License — See the LICENSE file for details.

## Support

For technical support or questions:
- **KSU IT Issues**: Contact KSU IT Help Desk
- **Application Issues**: [Your contact information]
- **Sapling API**: https://sapling.ai

---

**Version**: 2.7.0  
**Last Updated**: October 2026  
