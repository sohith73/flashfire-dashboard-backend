# AI Resume agent: optimizing resumes with Claude Code or Codex

Clients whose engine is `claude` or `codex` in clients-tracking > AI Resume are not optimized by the Gemini worker.
A Claude Code or Codex session does it instead, on the subscription logged in on that machine.
This file is what that session follows.
The AI Resume tab shows the same steps with the client's email filled in, ready to paste.

## Setup on the machine

Three environment variables, set in the shell the session runs in:

| Variable | What it is |
|---|---|
| `FLASHFIRE_READONLY_MONGODB_URI` | A Mongo user with the `read` role on the dashboard database only. Never the app's own `MONGODB_URI`. |
| `AI_RESUME_AGENT_KEY` | Same value as `AI_RESUME_AGENT_KEY` on the dashboard backend. Sent as the `x-agent-key` header. |
| `DASHBOARD_API_URL` | The dashboard backend, for example `https://dashboard-api.flashfirejobs.com`. |

Creating the read-only user (once, in Atlas): Database Access > Add New Database User > built-in role `read` on the dashboard database.

## The loop

Run this until step 1 returns 204.

### 1. Claim a job

```bash
curl -sS -w '\n%{http_code}\n' -X POST "$DASHBOARD_API_URL/ai-resume/agent/claim" \
  -H "x-agent-key: $AI_RESUME_AGENT_KEY" -H 'content-type: application/json' \
  -d '{"engine":"claude","email":"client@example.com","agentName":"claude-cli"}'
```

- `engine` is `claude` or `codex`, matching the client's setting. `email` is optional; without it you get the oldest job of any client on that engine.
- **204**: nothing to do. Stop.
- **409 `no_base_resume`**: the client has no base resume; the job was skipped. Claim again.
- **502 `base_resume_unavailable`**: the resume service is down; the job went back to the queue. Stop and retry later.
- **200**: you hold the job for 15 minutes. The body has:
  - `lease.jobId`: the job's Mongo `_id`, used in steps 2 and 4.
  - `job`: title, company, location, link, client email (`userID`).
  - `baseResume.resumeData`: the resume JSON to optimize. Sections the client switched off are already removed.
  - `rules`: the optimization rules. Follow them exactly.

### 2. Read the rest from the read-only database

```js
// node, with the mongodb driver; never write anything
const job = await db.collection('jobdbs').findOne(
  { _id: new ObjectId(jobId) },
  { projection: { jobDescription: 1, jobTitle: 1, companyName: 1 } }
);
const profile = await db.collection('profiles').findOne(
  { email },
  { projection: { ssn: 0, openaiKey: 0 } }
);
const config = await db.collection('airesumeconfigs').findOne({ email });
```

- `job.jobDescription` is what you optimize against (often HTML; read the text).
- `config.prompt` is the client's own instruction. Follow it unless it conflicts with `rules`.
- `profile` is context only (target roles, experience level). Never copy personal data into the resume, and never read or output `ssn` or any key field.

### 3. Optimize

Edit `baseResume.resumeData` following `rules` and the client prompt:

- Same JSON shape, every `id` kept.
- Every role kept, never fewer bullets per role.
- Only the summary, the bullets and the skills change. The server puts back anything else you change (personal info, education, publications, projects, leadership, and each role's position, company, dates, location and type).

### 4. Upload the result

```bash
curl -sS -w '\n%{http_code}\n' -X POST "$DASHBOARD_API_URL/ai-resume/agent/jobs/$JOB_ID/result" \
  -H "x-agent-key: $AI_RESUME_AGENT_KEY" -H 'content-type: application/json' \
  --data @optimized.json        # {"resumeData": { ... }}
```

- **200**: saved to R2 and linked on the job. It shows on the job card like a Gemini result, and the PDF renders on download.
- **422 `invalid_resume`**: `details` lists what is wrong (missing role, fewer bullets). Fix it and send once more.
- **409 `lease_not_held`**: your 15 minutes ran out and the job went back to the queue. Claim again.

### 5. If you cannot finish a job

```bash
curl -sS -X POST "$DASHBOARD_API_URL/ai-resume/agent/jobs/$JOB_ID/fail" \
  -H "x-agent-key: $AI_RESUME_AGENT_KEY" -H 'content-type: application/json' \
  -d '{"error":"what went wrong"}'
```

The job retries later with backoff and is marked failed after the attempt limit, same as the Gemini worker.

Then go back to step 1.
