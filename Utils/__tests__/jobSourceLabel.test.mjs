// The "Source" line on Discord job alerts. Each case mirrors how a real write
// path stores the card (AddJob for clients and operators, JobApiScrape for the
// API importers, the jr-direct extension through AddJob).

import assert from 'node:assert/strict';
import test from 'node:test';

import { jobSourceLabel } from '../jobSourceLabel.js';

const nullDecision = { reason: null, score: null };

test('an API import names the API', () => {
  assert.equal(jobSourceLabel({ importSource: 'adzuna-api', createdByRole: 'operations', addedBy: 'operations', aiDecision: { reason: 'fits' } }), 'Adzuna API');
  assert.equal(jobSourceLabel({ importSource: 'hiringcafe-scrape', addedBy: 'Shubhangi' }), 'hiring.cafe (added by Shubhangi)');
});

test('an extension push that reports its board names the board', () => {
  assert.equal(jobSourceLabel({ importSource: 'seek', addedBy: 'Sonali', extensionCode: '12345' }), 'Seek (added by Sonali)');
  assert.equal(jobSourceLabel({ importSource: 'JobRight' }), 'JobRight');
});

test('an extension push with a JobRight score is JobRight', () => {
  assert.equal(jobSourceLabel({ createdByRole: 'operations', addedBy: 'Sonali', aiDecision: { reason: 'fits', jrScore: 82 } }), 'JobRight (added by Sonali)');
  // A zero score is what the extension writes when the card had none.
  assert.equal(jobSourceLabel({ createdByRole: 'operations', addedBy: 'Sonali', aiDecision: { reason: 'fits', jrScore: 0 } }), 'Extension, site not recorded (pushed by Sonali)');
  // A client's own add stays a client add.
  assert.equal(jobSourceLabel({ createdByRole: 'user', operatorEmail: 'user@flashfirehq', aiDecision: { jrScore: 90 } }), 'Added by the client');
  // A recorded site always wins over the score.
  assert.equal(jobSourceLabel({ importSource: 'seek', aiDecision: { reason: 'fits', jrScore: 70 } }), 'Seek');
});

test('an unknown importSource is shown as stored', () => {
  assert.equal(jobSourceLabel({ importSource: 'newboard' }), 'newboard');
});

test('a client add says so, even with an empty aiDecision object', () => {
  assert.equal(jobSourceLabel({ createdByRole: 'user', operatorEmail: 'user@flashfirehq', operatorName: 'user', aiDecision: nullDecision }), 'Added by the client');
  assert.equal(jobSourceLabel({ operatorEmail: 'user@flashfirehq' }), 'Added by the client');
});

test('an extension push without a board is labelled as such', () => {
  assert.equal(
    jobSourceLabel({ createdByRole: 'operations', addedBy: 'Sonali', extensionCode: '12345', aiDecision: nullDecision }),
    'Extension, site not recorded (pushed by Sonali)'
  );
  assert.equal(jobSourceLabel({ createdByRole: 'operations', aiDecision: { reason: 'Strong match' } }), 'Extension, site not recorded');
});

test('an operator adding by hand is named; nothing known says so', () => {
  assert.equal(jobSourceLabel({ createdByRole: 'operations', addedBy: 'Shubhangi', aiDecision: nullDecision }), 'Added by Shubhangi');
  assert.equal(jobSourceLabel({ createdByRole: 'operations', addedBy: 'operations' }), 'Not recorded');
  assert.equal(jobSourceLabel({}), 'Not recorded');
  assert.equal(jobSourceLabel(null), 'Unknown');
});

// The useful-mail Discord line carries the matched card and its source.
test('the useful-mail line shows Job and Source when a card matched, and says so when none did', async () => {
  process.env.ONE_MAIN_DISCORD_FOR_MAIL_NOTIFICATIONS = 'https://discord.example.test/webhook';
  const { notifyUsefulMailLine } = await import('../discordMailNotify.js');
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };
  try {
    await notifyUsefulMailLine({
      clientName: 'Asha', category: 'interview', subject: 'Interview invite', from: 'jobs@acme.com', receivedAt: new Date(),
      job: { jobTitle: 'Data Analyst', companyName: 'Acme', source: 'Seek (added by Sonali)' },
    });
    await notifyUsefulMailLine({ clientName: 'Asha', category: 'offer', subject: 'Offer', from: 'hr@acme.com' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent[0].url, 'https://discord.example.test/webhook');
  const f1 = Object.fromEntries(sent[0].body.embeds[0].fields.map((f) => [f.name, f.value]));
  assert.equal(f1.Company, 'Acme');
  assert.equal(f1.Role, 'Data Analyst');
  assert.equal(f1['Job source'], 'Seek (added by Sonali)');
  const f2 = Object.fromEntries(sent[1].body.embeds[0].fields.map((f) => [f.name, f.value]));
  assert.equal(f2.Company, undefined);
  assert.equal(f2['Job source'], 'No matching job card on the board');
});

// The card reads as a sentence, and an unverified mail asks a human to check
// instead of posing as a normal update.
test('the hiring-update card is plain English and flags unverified mail', async () => {
  const { buildUsefulMailEmbed } = await import('../discordMailNotify.js');
  const ok = buildUsefulMailEmbed({
    clientName: 'Jane Doe', category: 'interview', subject: 'Next steps', from: 'Acme Talent <no-reply@myworkday.com>',
    company: 'Acme Corp', role: 'Data Analyst', receivedAt: new Date(),
  });
  assert.equal(ok.title, '🎉 Interview · Jane Doe');
  assert.match(ok.description, /^\*\*Jane Doe\*\* got an interview invite from \*\*Acme Corp\*\* for \*\*Data Analyst\*\*\.\n> Next steps$/);
  const f = Object.fromEntries(ok.fields.map((x) => [x.name, x.value]));
  assert.equal(f.From, 'Acme Talent (no-reply@myworkday.com)');
  assert.equal(f.Company, 'Acme Corp');

  for (const a of [{ category: 'assessment', unverified: true }, { category: 'assessment (unverified — check manually)' }]) {
    const e = buildUsefulMailEmbed({ clientName: 'Jane Doe', subject: 'Test link', ...a });
    assert.equal(e.title, '⚠️ Please check · Jane Doe');
    assert.equal(e.color, 0xf59e0b);
    assert.match(e.description, /could not confirm it/);
  }
});

test('the 5 AM report header says what happened in a sentence', async () => {
  const { buildDailySummaryHeader } = await import('../discordMailNotify.js');
  const now = new Date('2026-12-02T23:30:00Z'); // 5 AM IST on 3 Dec
  const e = buildDailySummaryHeader({ scannedClients: 61, connectedMailboxes: 44, notConnected: 17, totalMails: 2290, usefulMails: 4 }, now);
  assert.equal(e.title, '📊 Daily mail report · Thu 3 Dec');
  assert.match(e.description, /^4 hiring updates \(interview, assessment or offer\) arrived/);
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.equal(f['Inboxes connected'], '44 of 61 active clients');
  assert.match(f['Needs attention'], /^17 active clients have no inbox connected/);
  const quiet = buildDailySummaryHeader({ scannedClients: 2, connectedMailboxes: 2, notConnected: 0, usefulMails: 0 }, now);
  assert.match(quiet.description, /^No interviews/);
  assert.equal(quiet.fields.some((x) => x.name === 'Needs attention'), false);
});
