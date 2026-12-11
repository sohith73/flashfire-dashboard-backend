# AI Resume agent: optimizing resumes with Claude Code or Codex

Clients whose engine is `claude` or `codex` in clients-tracking > AI Resume are not optimized by the Gemini worker.
A Claude Code or Codex session on the ops machine does it instead, on the subscription logged in there.
This file is what that session follows.
The AI Resume tab shows the same steps with the client's email filled in, ready to paste.

## Setup

None.
The session uses the ops key the other ops tools already use, read from the dashboard backend checkout on the machine without printing it:

```bash
OPS_KEY=$(awk -F= '/^OPS_SECRET_KEY=/{sub(/^OPS_SECRET_KEY=/,""); print}' ~/"Codding/DEPLOY/deploy v1/DASH/flashfire-dashboard-backend-main/.env")
API=https://dashboard-api.flashfirejobs.com
```

Never echo, log or paste `$OPS_KEY`.
The session needs no database access: the claim response carries everything.

## The loop

Run this until step 1 returns 204.

### 1. Claim a job

```bash
curl -sS -w '\n%{http_code}\n' -X POST "$API/ai-resume/agent/claim" \
  -H "x-ops-key: $OPS_KEY" -H 'content-type: application/json' \
  -d '{"engine":"claude","email":"client@example.com","agentName":"claude-cli"}'
```

- `engine` is `claude` or `codex`, matching the client's setting. `email` is optional; without it you get the oldest job of any client on that engine.
- **204**: nothing to do. Stop.
- **409 `no_base_resume`**: the client has no base resume; the job was skipped. Claim again.
- **502 `base_resume_unavailable`**: the resume service is down; the job went back to the queue. Stop and retry later.
- **200**: you hold the job for 15 minutes. The body has:
  - `lease.jobId`: used in steps 3 and 4.
  - `job`: title, company, location, link, client email (`userID`) and `jobDescription` (often HTML; read the text).
  - `baseResume.resumeData`: the resume JSON to optimize. Sections the client switched off are already removed.
  - `profile`: the client's targets and background (roles, experience, degrees, visa). Context only.
  - `clientPrompt`: the client's own instructions. Follow them unless they conflict with `rules`.
  - `rules`: the optimization rules. Follow them exactly.

### 2. Optimize

Edit `baseResume.resumeData` following `rules` and `clientPrompt`:

- Same JSON shape, every `id` kept.
- Every role kept, never fewer bullets per role.
- Only the summary, the bullets and the skills change. The server puts back anything else you change (personal info, education, publications, projects, leadership, and each role's position, company, dates, location and type).
- Never copy personal details from `profile` into the resume.

### 3. Upload the result

```bash
curl -sS -w '\n%{http_code}\n' -X POST "$API/ai-resume/agent/jobs/$JOB_ID/result" \
  -H "x-ops-key: $OPS_KEY" -H 'content-type: application/json' \
  --data @optimized.json        # {"resumeData": { ... }}
```

- **200**: saved to R2 and linked on the job. It shows on the job card like a Gemini result, and the PDF renders on download.
- **422 `invalid_resume`**: `details` lists what is wrong (missing role, fewer bullets). Fix it and send once more.
- **409 `lease_not_held`**: your 15 minutes ran out and the job went back to the queue. Claim again.

### 4. If you cannot finish a job

```bash
curl -sS -X POST "$API/ai-resume/agent/jobs/$JOB_ID/fail" \
  -H "x-ops-key: $OPS_KEY" -H 'content-type: application/json' \
  -d '{"error":"what went wrong"}'
```

The job retries later with backoff and is marked failed after the attempt limit, same as the Gemini worker.

Then go back to step 1.
