// Rules handed to an external agent (Claude Code or Codex) with every claimed
// job, by POST /ai-resume/agent/claim (Controllers/AiResumeAgent.js).
//
// The agent should write the same resume the Gemini path would, so this is the
// dashboard's instruction prefix (Utils/resumeOptimizationPrompt.js) plus the
// optimize rules of the Gemini resume service, ported as plain text from
// gemini-resume-latest-main/backend/controllers/resumeController.js
// (optimizePrompt in the optimize-with-gemini flow). When those rules change
// there, change them here too.
//
// The job description, the client's profile and the client's own prompt are
// NOT in the response: the agent reads them from the read-only database.

import { buildResumeOptimizationInstructionPrompt } from "./resumeOptimizationPrompt.js";

export const AGENT_OUTPUT_INSTRUCTION =
  "Return ONLY the resume JSON object, same shape and ids as baseResume.resumeData.";

export const AGENT_CONTEXT_INSTRUCTIONS = `Where to read the rest (read-only database):
- The job description: collection jobdbs, the document whose _id is lease.jobId, field jobDescription.
- The client's profile: collection profiles, matched on the client's email (job.userID). Use it only to stay truthful; never copy personal details into the resume that are not already there.
- The client's own instructions: collection airesumeconfigs, the document whose email is job.userID, field prompt. Follow them unless they conflict with the rules here.`;

export const GEMINI_OPTIMIZE_RULES = `You are an expert ATS resume optimizer. Optimize the resume in baseResume.resumeData strictly following these rules.
If you get anything in the publications section, do not change it.

Rules:
0. Important: optimize and enhance all sections present in the provided resume data, including but not limited to the summary, work experience, skills, projects, and leadership (only if present). Improve clarity, impact, relevance and professional quality while preserving factual accuracy.
1. Only edit: summary, workExperience.responsibilities, skills (only if present).
1.0 CRITICAL: if the summary in baseResume.resumeData is empty, blank or missing, keep it empty. Never write, generate or invent a summary. Only optimize a summary that already has real text.
1.1 Do not add more than 15 new words to the summary. Keep all the old words, and take the new ones from the job description keywords most relevant to the role.
1.2 Do not add any certifications that are not mentioned in the job description. Certifications from the keywords you extract must not be added under any circumstances.
2. Do not add or remove bullet points; keep counts identical. Keep overall length similar; at most 100 to 200 more words across the resume.
3. Integrate job description keywords naturally; prioritize relevance and ATS clarity.
3.0.0 Never reduce the work experience section; always optimize it for the keywords.
3.0 Very important: do not add soft skills at all.
3.0.1 Do not add any soft skills to the skills section.
3.0.2 Do not add any soft skills to workExperience.responsibilities.
3.1 Do not add any soft skills that are not mentioned in the job description. Soft skills from the keywords you extract must not be added under any circumstances.
4. Skills: append only. Keep the existing order and categories; add every missing job description technical skill to the end of the relevant skills.skills string. Do not remove any.
4.1 CRITICAL: do not add any soft skills to the skills section. Only add hard skills, technical skills, tools and technologies.
4.2 CRITICAL: if a skill is written in all capital letters in the base resume (for example "A/B TESTING"), keep it exactly as it is.
4.3 CRITICAL: make sure every job description hard skill, tool and technology is in the most relevant existing skills category, avoid duplicates, and never put a skill in the wrong category.
4.4 CRITICAL skill mapping logic:
    - First read all existing skills categories and understand what each represents from its name and existing items.
    - For each job description hard skill, tool or technology, find the best matching existing category and append it there only.
    - Do not create new categories.
    - Do not move existing skills between categories.
    - Keep category ids and category names unchanged.
    - If a skill already exists in any category (case-insensitive match), do not add it again.
    - Normalize duplicates while preserving the style already used in that category (for example keep "Node.js" if the category already uses that style).
    - Prefer the exact job description terms for missing skills, formatted consistently with nearby skills in that category.
    - Keep skills comma-separated with one space after each comma.
4.5 CRITICAL skill coverage check:
    - Before the final output, verify no job description hard skill, tool or technology is missed.
    - If a job description item is too broad (for example "cloud platforms"), add the specific technologies the job description names (for example AWS, Azure, GCP) instead of the generic wording.
    - Never replace technical skills with soft skill phrases.
4.6 CRITICAL ATS intent:
    - The skills section must maximize hard-skill match with the job description while staying truthful to the resume.
    - Prioritize exact tool and technology terms from the job description, because ATS matching depends on exact terms.
4.7 CRITICAL: never make new skills bold (**skill**). Skills already bold in the base resume stay bold.
5. Preserve the structure, every id field and the immutable fields: personalInfo, projects, leadership, and workExperience.{id, position, company, duration, location, roleType}.
6. The output must be valid JSON with exactly the same top-level shape as baseResume.resumeData.
7. CRITICAL: do not use any markdown formatting, including asterisks (**), underscores (__) or other markdown symbols, except to preserve segments already formatted as **{text}** in the input. Never introduce new **{text}** segments.
8. CRITICAL: do not optimize or touch the publications section if it is present.
9. Some skills or words are in capitals in the base resume (for example "A/B TESTING"); keep them exactly as they are.
10. CRITICAL: preserve any custom link markers exactly as they appear (for example <a>...</a> or <a>...<a/>). Do not modify the markers, the text inside them, or optimize content inside them.
11. Final self-check before returning the JSON:
    - The JSON is valid and matches the exact input structure.
    - No soft skills were added to skills or responsibilities.
    - Every job description hard skill, tool and technology is either already present or newly added in the correct existing category.
    - No duplicate technical skills were introduced.`;

/**
 * The full rules string for one claimed job.
 * @param {{ jobDescription?: string }} [job] used only to pick the India
 *   variant of the instruction prefix; the text is not included.
 * @returns {string}
 */
export function buildAiResumeAgentRules(job = {}) {
  return [
    buildResumeOptimizationInstructionPrompt(job?.jobDescription || ""),
    GEMINI_OPTIMIZE_RULES,
    AGENT_CONTEXT_INSTRUCTIONS,
    AGENT_OUTPUT_INSTRUCTION,
  ].join("\n\n");
}
