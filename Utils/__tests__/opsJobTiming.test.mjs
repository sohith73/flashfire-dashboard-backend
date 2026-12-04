// Operator card timing: the update rules, and the routes over a real express
// app with the real token middleware. The job model is an in-memory fake.

import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';

process.env.JWT_SECRET = 'test-primary-secret';
process.env.JWT_SECRET_KEY = 'test-legacy-secret';

const { signAuthToken, OPERATOR_VIEW } = await import('../AuthToken.js');
const { default: LocalTokenValidator } = await import('../../Middlewares/LocalTokenValidator.js');
const { planOpsTimingUpdate, cleanOperatorName, createOpsTimingHandlers } = await import('../../Controllers/opsJobTiming.js');

const NOW = new Date('2026-12-04T05:00:00.000Z');
const OWNER = 'client@example.com';

// -- rules ---------------------------------------------------------------------

test('opened: the first open is kept, later opens change nothing', () => {
  assert.deepEqual(planOpsTimingUpdate({}, 'opened', { now: NOW, operatorName: 'Asha' }), {
    'opsTiming.firstOpenedAt': NOW,
    'opsTiming.openedBy': 'Asha',
  });
  assert.equal(planOpsTimingUpdate({ opsTiming: { firstOpenedAt: new Date(0) } }, 'opened', { now: NOW, operatorName: 'Asha' }), null);
});

test('downloaded: every download before the apply moves the clock, none after', () => {
  const before = { appliedDate: ' ', opsTiming: { downloadedAt: new Date(0) } };
  assert.deepEqual(planOpsTimingUpdate(before, 'downloaded', { now: NOW, operatorName: 'Asha' }), {
    'opsTiming.downloadedAt': NOW,
    'opsTiming.downloadedBy': 'Asha',
  });
  assert.equal(planOpsTimingUpdate({ appliedDate: '4/12/2026, 10:00:00 am' }, 'downloaded', { now: NOW, operatorName: 'Asha' }), null);
});

test('unknown kinds do nothing; names are trimmed and bounded', () => {
  assert.equal(planOpsTimingUpdate({}, 'applied', { now: NOW, operatorName: 'Asha' }), null);
  assert.equal(cleanOperatorName('  Asha   Rao '), 'Asha Rao');
  assert.equal(cleanOperatorName('x'.repeat(200)).length, 80);
  assert.equal(cleanOperatorName(undefined), '');
});

// -- routes ----------------------------------------------------------------------

const ID = '6a71a9c3e8f2e7f3b08c3201';
let jobs;
const updates = [];
const FakeJobModel = {
  findOne(query) {
    const job = jobs.find((j) => (query._id ? j._id === query._id : j.jobID === query.jobID)) || null;
    return { select: () => ({ lean: async () => (job ? structuredClone(job) : null) }) };
  },
  async updateOne(filter, update) {
    updates.push({ filter, update });
    const job = jobs.find((j) => j._id === filter._id);
    if (filter['opsTiming.firstOpenedAt'] && job.opsTiming?.firstOpenedAt) return { matchedCount: 0 };
    for (const [k, v] of Object.entries(update.$set)) {
      const [head, tail] = k.split('.');
      if (tail) job[head] = { ...(job[head] || {}), [tail]: v };
      else job[head] = v;
    }
    return { matchedCount: 1 };
  },
};

const h = createOpsTimingHandlers({ JobModel: FakeJobModel, now: () => NOW });
const app = express();
app.use(express.json());
app.patch('/api/jobs/:jobId/mark-resume-seen', LocalTokenValidator, h.resumeSeen);
app.post('/api/jobs/:jobId/opened', LocalTokenValidator, h.opened);
app.post('/downloaded', LocalTokenValidator, h.downloaded);
const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const opToken = (email = OWNER) => signAuthToken({ email, role: 'User', via: OPERATOR_VIEW });
const clientToken = signAuthToken({ email: OWNER, role: 'User' });
const call = (method, path, { token, body = {} } = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test.beforeEach(() => {
  jobs = [{ _id: ID, jobID: 'job-1', userID: 'Client@Example.com', appliedDate: '' }];
  updates.length = 0;
});

test('no token: all three routes refuse and write nothing', async () => {
  assert.equal((await call('POST', `/api/jobs/${ID}/opened`)).status, 401);
  assert.equal((await call('POST', '/downloaded', { body: { id: ID } })).status, 401);
  assert.equal((await call('PATCH', `/api/jobs/${ID}/mark-resume-seen`)).status, 401);
  assert.equal(updates.length, 0);
});

test("another client's token cannot touch the job", async () => {
  const other = opToken('someone@else.com');
  assert.equal((await call('POST', `/api/jobs/${ID}/opened`, { token: other })).status, 403);
  assert.equal((await call('POST', '/downloaded', { token: other, body: { id: ID } })).status, 403);
  assert.equal((await call('PATCH', `/api/jobs/${ID}/mark-resume-seen`, { token: other })).status, 403);
  assert.equal(updates.length, 0);
});

test('operator open is stamped once, by the server clock', async () => {
  const first = await call('POST', `/api/jobs/${ID}/opened`, { token: opToken(), body: { operationsName: ' Asha ' } });
  assert.deepEqual([first.status, first.body.recorded], [200, true]);
  assert.deepEqual(jobs[0].opsTiming, { firstOpenedAt: NOW, openedBy: 'Asha' });
  const again = await call('POST', `/api/jobs/${ID}/opened`, { token: opToken(), body: { operationsName: 'Ravi' } });
  assert.deepEqual([again.status, again.body.recorded], [200, false]);
  assert.equal(jobs[0].opsTiming.openedBy, 'Asha');
});

test("the client's own session does not count as an operator open", async () => {
  assert.equal((await call('POST', `/api/jobs/${ID}/opened`, { token: clientToken })).status, 403);
  assert.equal(updates.length, 0);
});

test('download: marks downloaded and stamps the time before apply; by jobID too', async () => {
  const r = await call('POST', '/downloaded', { token: opToken(), body: { id: 'job-1', operationsName: 'Asha' } });
  assert.deepEqual([r.status, r.body.recorded], [200, true]);
  assert.equal(jobs[0].downloaded, true);
  assert.equal(+jobs[0].opsTiming.downloadedAt, +NOW);
});

test('download after the apply only sets the flag', async () => {
  jobs[0].appliedDate = '4/12/2026, 10:00:00 am';
  const r = await call('POST', '/downloaded', { token: opToken(), body: { id: ID } });
  assert.deepEqual([r.status, r.body.recorded], [200, false]);
  assert.equal(jobs[0].downloaded, true);
  assert.equal(jobs[0].opsTiming, undefined);
});

test('unknown job is 404, missing id is 400', async () => {
  assert.equal((await call('POST', '/downloaded', { token: opToken(), body: { id: '6a71a9c3e8f2e7f3b08c3299' } })).status, 404);
  assert.equal((await call('POST', '/downloaded', { token: opToken(), body: {} })).status, 400);
});

test('mark-resume-seen still works for the owner', async () => {
  const r = await call('PATCH', `/api/jobs/${ID}/mark-resume-seen`, { token: opToken() });
  assert.equal(r.status, 200);
  assert.equal(jobs[0].optimizedResumeSeen, true);
});
