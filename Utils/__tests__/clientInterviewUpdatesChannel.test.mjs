// The public #client-interview-updates channel gets one card per verified
// interview, assessment or offer, and nothing else. Everyone in the server
// reads it, so the card shows company, role and sender but never the subject
// or the client's own email.

import { test } from "node:test";
import assert from "node:assert/strict";

const OPS = "https://discord.example.test/ops";
const PUBLIC = "https://discord.example.test/public";
process.env.ONE_MAIN_DISCORD_FOR_MAIL_NOTIFICATIONS = OPS;

const { notifyUsefulMailLine, isPublicMilestone, buildPublicMilestoneEmbed, interviewUpdatesWebhook } =
  await import("../discordMailNotify.js");

async function capture(fn, { failUrl } = {}) {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    if (url === failUrl) return new Response("nope", { status: 400 });
    return new Response(null, { status: 204 });
  };
  try {
    const result = await fn();
    return { sent, result };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const interview = {
  clientName: "Asha Rao", clientEmail: "asha@example.com", category: "interview",
  subject: "Interview with Acme", from: "Acme Talent <talent@acme.com>", receivedAt: new Date(),
  company: "Acme", role: "Data Analyst"
};

test("only verified interviews, assessments and offers are public", () => {
  assert.equal(isPublicMilestone({ category: "interview" }), true);
  assert.equal(isPublicMilestone({ category: "offer" }), true);
  assert.equal(isPublicMilestone({ category: "assessment" }), true);
  assert.equal(isPublicMilestone({ category: "rejection" }), false);
  assert.equal(isPublicMilestone({ category: "interview", unverified: true }), false);
  assert.equal(isPublicMilestone({ category: "interview (unverified, check manually)" }), false);
  assert.equal(isPublicMilestone({}), false);
});

test("the webhook comes from CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK", () => {
  assert.equal(interviewUpdatesWebhook({ CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK: `  ${PUBLIC} ` }), PUBLIC);
  assert.equal(interviewUpdatesWebhook({}), "");
});

test("an interview goes to ops and then to the public channel", async () => {
  process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK = PUBLIC;
  try {
    const { sent, result } = await capture(() => notifyUsefulMailLine(interview));
    assert.deepEqual(sent.map((s) => s.url), [OPS, PUBLIC]);
    assert.equal(result.ok, true);
    assert.equal(result.publicPosted, true);
    const card = sent[1].body.embeds[0];
    assert.equal(card.title, "🎉 Interview · Asha Rao");
    assert.equal(card.description, "**Asha Rao** got an interview invite from **Acme** for **Data Analyst**.");
    const f = Object.fromEntries(card.fields.map((x) => [x.name, x.value]));
    assert.equal(f.Company, "Acme");
    assert.equal(f.Role, "Data Analyst");
    assert.equal(f.From, "Acme Talent (talent@acme.com)");
    const text = JSON.stringify(card);
    assert.doesNotMatch(text, /asha@example\.com|Interview with Acme/);
  } finally {
    delete process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK;
  }
});

test("offers and assessments are public too; an unverified interview and a rejection are not", async () => {
  process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK = PUBLIC;
  try {
    const { sent } = await capture(async () => {
      await notifyUsefulMailLine({ ...interview, category: "offer" });
      await notifyUsefulMailLine({ ...interview, category: "assessment" });
      await notifyUsefulMailLine({ ...interview, unverified: true });
      await notifyUsefulMailLine({ ...interview, category: "rejection" });
    });
    assert.deepEqual(sent.map((s) => s.url), [OPS, PUBLIC, OPS, PUBLIC, OPS, OPS]);
    assert.equal(sent[1].body.embeds[0].title, "🏆 Offer · Asha Rao");
    assert.equal(sent[3].body.embeds[0].title, "📝 Assessment · Asha Rao");
  } finally {
    delete process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK;
  }
});

test("no public post when the ops post failed, so a retry cannot post it twice", async () => {
  process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK = PUBLIC;
  try {
    const { sent, result } = await capture(() => notifyUsefulMailLine(interview), { failUrl: OPS });
    assert.deepEqual(sent.map((s) => s.url), [OPS]);
    assert.equal(result.ok, false);
  } finally {
    delete process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK;
  }
});

test("a failed public post does not fail the ops result", async () => {
  process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK = PUBLIC;
  try {
    const { result } = await capture(() => notifyUsefulMailLine(interview), { failUrl: PUBLIC });
    assert.equal(result.ok, true);
    assert.equal(result.publicPosted, false);
  } finally {
    delete process.env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK;
  }
});

test("without the env var only ops gets the card", async () => {
  const { sent } = await capture(() => notifyUsefulMailLine(interview));
  assert.deepEqual(sent.map((s) => s.url), [OPS]);
});

test("a client email never stands in for the name on the public card", () => {
  const card = buildPublicMilestoneEmbed({ ...interview, clientName: "asha@example.com" });
  assert.equal(card.title, "🎉 Interview · A Flashfire client");
  assert.doesNotMatch(JSON.stringify(card), /asha@example\.com/);
});

test("with no company found, the sender still says who it came from", () => {
  const card = buildPublicMilestoneEmbed({
    clientName: "Naman Kothari", category: "interview", receivedAt: new Date(),
    from: "HighVolumeCampaigns <noreply@talogytech.com>"
  });
  assert.equal(card.description, "**Naman Kothari** got an interview invite.");
  const f = Object.fromEntries(card.fields.map((x) => [x.name, x.value]));
  assert.equal(f.Company, undefined);
  assert.equal(f.From, "HighVolumeCampaigns (noreply@talogytech.com)");
});
