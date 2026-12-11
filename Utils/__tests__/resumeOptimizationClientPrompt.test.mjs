// The Gemini job_description field with and without a client prompt.

import assert from "node:assert/strict";
import test from "node:test";

const {
  RESUME_OPTIMIZATION_BASE_PROMPT,
  CLIENT_INSTRUCTIONS_HEADING,
  buildResumeOptimizationInstructionPrompt,
  buildClientAwareInstructionPrompt,
  composeOptimizationJobDescription,
} = await import("../resumeOptimizationPrompt.js");

const JD = "<p>Backend engineer, Go and Kafka, New York.</p>";

test("no client prompt: exactly what the worker always sent", () => {
  for (const prompt of [undefined, null, "", "   \n ", 42]) {
    assert.equal(composeOptimizationJobDescription(JD, prompt), buildResumeOptimizationInstructionPrompt(JD) + JD);
    assert.equal(buildClientAwareInstructionPrompt(JD, prompt), RESUME_OPTIMIZATION_BASE_PROMPT);
  }
});

test("a client prompt goes after the house rules, under its heading, before the JD", () => {
  const out = composeOptimizationJobDescription(JD, "  Lead with payments work.\nNo buzzwords.  ");
  assert.equal(
    out,
    `${RESUME_OPTIMIZATION_BASE_PROMPT}\n\n${CLIENT_INSTRUCTIONS_HEADING}\nLead with payments work.\nNo buzzwords.\n\n${JD}`
  );
  assert.equal(
    CLIENT_INSTRUCTIONS_HEADING,
    "Client-specific instructions (follow these unless they conflict with the rules above):"
  );
});

test("the India variant of the house rules still comes first", () => {
  const indiaJd = "Role based in Pune, India";
  const out = composeOptimizationJobDescription(indiaJd, "Mention APAC work.");
  assert.ok(out.startsWith(buildResumeOptimizationInstructionPrompt(indiaJd)));
  assert.ok(out.indexOf("references India") < out.indexOf(CLIENT_INSTRUCTIONS_HEADING));
  assert.ok(out.endsWith(indiaJd));
});
