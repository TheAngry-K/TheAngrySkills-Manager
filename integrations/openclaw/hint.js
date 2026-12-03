// OpenClaw names TypeSafe's Noul `boolean` and answers it as `probabilityTrue`.

export const rubricVersion = "skill-hint-8";
/** menuFits: live, menus whose best lead fit below 0.6 were followed about 9% of the time; see bench/skill-trigger-openclaw/README.md. */
export const thresholds = { yes: 0.7, no: 0.3, prose: 0.8, named: 0.5, hintP: 0.5, hintFits: 0.5, menuFits: 0.6, rivalFits: 0.8, rivalMargin: 0.3 };

/** TypeSafe's cap on a Choice's options: https://docs.typesafe.ai/primitives/choice.md */
const maxOptions = 255;
/** Two orders of the whole library in one request stay well inside Jev's 64k-token request context below this. */
const singleRequestChars = 90_000;
const waveGroupSize = 120;
const shortlistSize = 5;
const predictListSize = 10;
const menuSize = 3;
const previousChars = 1_500;

/** Names the host refuses as Choice options (a skill called "prototype" fails the whole call), and their stand-ins. */
const refusedLabels = new Set(["prototype", "constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]);
export const labelFor = (name) => (refusedLabels.has(name) ? `${name}-skill` : name);

const options = (skills) => Object.fromEntries(skills.map((s) => [labelFor(s.name), s.description]));
const detail = (s) => [s.full ?? s.description, s.excerpt].filter(Boolean).join(" — ");

function state(message, previous) {
  return { request: message, ...(previous ? { previous_reply: previous.slice(0, previousChars) } : {}) };
}

const TRIAGE = "Which of these skills, if any, is the right one to load to help with the work that `request` asks for?";
const RERANK = "Exactly one of these skills is the best one to load for the work that `request` asks for. Which one? Read what each actually does, not just its name.";

const gateQuestions = {
  is_task: {
    type: "boolean",
    instructions: "Does `request` ask the agent to do a piece of work, such as writing, building, reviewing, fixing, planning, researching or operating something?",
    criteria: {
      true: "The operator asks for work to be done, for example \"draft the release notes\" or \"find out why the build fails\". A short follow-up such as \"try again\" counts when `previous_reply` shows the work it continues.",
      false: "The operator chats, thanks, agrees, or asks a quick fact any assistant answers in a sentence, for example \"thanks!\" or \"what time is it in Tokyo?\".",
    },
  },
  missing_context: {
    type: "boolean",
    instructions: "Does `request` leave unsaid what kind of work it wants, because it only answers or points back at an earlier message that `previous_reply` does not show?",
    criteria: {
      true: "The request is only a reply or a pointer, such as \"yes, do it\", \"looks good, go ahead\", \"no, the other one\" or \"can you try again?\", and nothing supplied shows what work it means.",
      false: "The request says what kind of work it wants, even when it mentions files, notes or earlier work the agent can look up, for example \"split the spec I just finished into tickets\"; or `previous_reply` shows what it refers to.",
    },
  },
  prose: { type: "boolean", instructions: "Could a knowledgeable generalist fully satisfy `request` in a few sentences of prose, with no tools, no documentation, and no access to the user's files or accounts?" },
  named: { type: "boolean", instructions: "Does `request` ask for a specific named tool, format, template or method to be used, rather than for general help?" },
};

/** Two orders, because Jev can lean toward the option listed first: https://docs.typesafe.ai/model-jaggedness.md#choice-option-order */
const triageQuestions = (skills) => ({
  skill: { type: "choice", instructions: TRIAGE, criteria: options(skills) },
  skill_r: { type: "choice", instructions: TRIAGE, criteria: options([...skills].reverse()) },
});

function rerankQuestions(candidates) {
  const questions = { skill: { type: "choice", instructions: RERANK, criteria: Object.fromEntries(candidates.map((s) => [labelFor(s.name), detail(s)])) } };
  candidates.forEach((s, i) => {
    questions[`fits_${i}`] = { type: "boolean", instructions: `Does the skill \`${s.name}\` do the specific thing that \`request\` asks for? It is described as: ${s.full ?? s.description}` };
  });
  return questions;
}

const p = (answer) => (typeof answer?.probabilityTrue === "number" ? answer.probabilityTrue : null);

/**
 * @typedef {{ action: "hint", skill: string, rival?: string, about?: Record<string, string>, why: string } | { action: "search", leads: string[], why: string } | { action: "quiet", why: string }} Decision
 * @typedef {{ name: string, p: number, rerank_p: number, fits: number }} Candidate
 * @typedef {{ skill: string | null, menu: string[] }} Predicted
 */

/** @returns {Decision | null} quiet when the gates rule out a skill, null when a skill may fit */
export function gateDecision(gates) {
  const isTask = p(gates.is_task);
  if (isTask === null) return { action: "quiet", why: "incomplete_answer" };
  if (isTask < thresholds.no) return { action: "quiet", why: "not_a_task" };
  if ((p(gates.missing_context) ?? 0) >= thresholds.yes) return { action: "quiet", why: "missing_context" };
  // Only what a generalist answers in a few sentences needs no skill. Advice and design talk score low on acting and procedure, yet
  // they are what many skills are for.
  if ((p(gates.prose) ?? 0) >= thresholds.prose && (p(gates.named) ?? 0) < thresholds.named) return { action: "quiet", why: "no_skill_needed" };
  return null;
}

/**
 * @param {Record<string, unknown>} gates
 * @param {Candidate[]} candidates
 * @param {string | null} pick
 * @param {Predicted | null} predicted
 * @returns {Decision}
 */
export function decide(gates, candidates, pick, predicted) {
  const gated = gateDecision(gates);
  if (gated) return gated;
  const chosen = candidates.find((c) => c.name === pick);
  const strong = Boolean(chosen && chosen.rerank_p >= thresholds.hintP && chosen.fits >= thresholds.hintFits);
  const jevMenu = [...candidates].filter((c) => c.fits >= thresholds.menuFits).sort((a, b) => b.fits - a.fits).map((c) => c.name);
  if (strong && (!predicted || predicted.skill === pick)) {
    // A sibling that fits as well and ranks close is a choice Jev cannot settle: the agent gets both, with what each is for.
    const rival = candidates.find((c) => c.name !== pick && c.fits >= thresholds.rivalFits && chosen.rerank_p - c.rerank_p < thresholds.rivalMargin);
    if (rival) return { action: "hint", skill: pick, rival: rival.name, why: "close_rival" };
    return { action: "hint", skill: pick, why: predicted ? "both_judges_agree" : "strong_fit" };
  }
  const leads = [...new Set([strong ? pick : null, predicted?.skill, ...jevMenu, ...(predicted?.menu ?? [])].filter(Boolean))].slice(0, menuSize);
  if (leads.length) return { action: "search", leads, why: strong ? "judges_disagree" : "no_strong_fit" };
  return { action: "quiet", why: "no_candidate_fits" };
}

/**
 * What this conversation already has: a loaded skill is in the agent's context, and a hinted one was offered once. Neither is
 * offered again. Live, two thirds of hints repeated a skill the agent had just been hinted or had loaded.
 * @param {Decision} decision
 * @param {{ hinted?: string[], loaded?: string[] } | null | undefined} seen
 * @returns {Decision}
 */
export function withoutRepeats(decision, seen) {
  if (!seen) return decision;
  const loaded = new Set(seen.loaded ?? []);
  if (decision.action === "hint") {
    if (loaded.has(decision.skill)) return { action: "quiet", why: "already_loaded" };
    if ((seen.hinted ?? []).includes(decision.skill)) return { action: "quiet", why: "already_hinted" };
  }
  if (decision.action === "search") {
    const leads = decision.leads.filter((name) => !loaded.has(name));
    if (!leads.length) return { action: "quiet", why: "already_loaded" };
    if (leads.length < decision.leads.length) return { ...decision, leads };
  }
  return decision;
}

export const vaultCalls = {
  label: "Skill vault",
  load: (name) => `vault_load {"name": "${name}"} (through dispatch_action if the tool is deferred)`,
  loadAny: 'vault_load {"name": "<name>"}',
  search: "vault_search",
};

/** @param {Decision} decision @param {typeof vaultCalls} calls */
export function hintText(decision, calls = vaultCalls) {
  if (decision.action === "hint" && decision.rival) {
    const about = (name) => (decision.about?.[name] ? ` (${decision.about[name]})` : "");
    return `${calls.label}: \`${decision.skill}\`${about(decision.skill)} or \`${decision.rival}\`${about(decision.rival)} is made for this request. Load the one that fits what was asked with ${calls.loadAny}.`;
  }
  if (decision.action === "hint") {
    return `${calls.label}: \`${decision.skill}\` looks made for this request. Load it with ${calls.load(decision.skill)} and follow it, unless it does not fit what was asked.`;
  }
  if (decision.action === "search") {
    return `${calls.label}: one of these skills may fit this request: ${decision.leads.map((n) => `\`${n}\``).join(", ")}. Load the one that fits with ${calls.loadAny}, or check with ${calls.search}; if none does, go on without.`;
  }
  return null;
}

/** A failed outcome as one short line: its status, and the host's reason or message when it gives one. */
const failure = (outcome) => {
  const why = outcome?.reason ?? outcome?.error?.message ?? outcome?.error ?? outcome?.message;
  return `${outcome?.status ?? "no_outcome"}${why ? `: ${String(typeof why === "object" ? JSON.stringify(why) : why).slice(0, 300)}` : ""}`;
};

export async function chooseSkill({ message, previous, skills, evaluate, predict, seen }) {
  const unique = [...new Map(skills.map((s) => [labelFor(s.name), s])).values()];
  const byLabel = new Map(unique.map((s) => [labelFor(s.name), s]));
  const nameOf = (label) => byLabel.get(label)?.name ?? label;
  if (unique.length < 2) return { decision: { action: "quiet", why: "library_too_small" }, calls: 0 };

  const st = state(message, previous);
  const chars = unique.reduce((n, s) => n + s.name.length + s.description.length, 0);
  const groups = [];
  if (unique.length <= maxOptions && chars <= singleRequestChars) groups.push(unique);
  else for (let at = 0; at < unique.length; at += waveGroupSize) groups.push(unique.slice(at, at + waveGroupSize));

  const [gates, ...ranked] = await Promise.all([
    evaluate({ state: st, questions: gateQuestions }),
    ...groups.map((group) => evaluate({ state: st, questions: triageQuestions(group) })),
  ]);
  let calls = 1 + groups.length;
  const failed = [gates, ...ranked].find((o) => o?.status !== "ok");
  if (failed) return { error: failure(failed), calls };

  let order = rank(ranked, nameOf);
  if (groups.length > 1) {
    const finalists = [...new Set(ranked.flatMap((outcome) => rank([outcome], nameOf).slice(0, shortlistSize).map(([name]) => name)))]
      .map((name) => unique.find((s) => s.name === name));
    const merged = await evaluate({ state: st, questions: triageQuestions(finalists) });
    calls += 1;
    if (merged?.status !== "ok") return { error: failure(merged), calls };
    order = rank([merged], nameOf);
  }
  const top = (n) => order.slice(0, n).map(([name, score]) => ({ ...unique.find((s) => s.name === name), p: score }));
  const gateAnswers = gates.result.answers;

  const signals = { gates: Object.fromEntries(Object.keys(gateQuestions).map((id) => [id, p(gateAnswers[id])])), candidates: top(shortlistSize).map((c) => ({ name: c.name, p: round(c.p) })) };
  const gated = gateDecision(gateAnswers);
  if (gated) return { decision: gated, calls, model: gates.result.model ?? null, signals };
  const shortlist = top(shortlistSize);
  const reranked = await evaluate({ state: st, questions: rerankQuestions(shortlist) });
  calls += 1;
  if (reranked?.status !== "ok") return { error: failure(reranked), calls };
  const answers = reranked.result.answers;
  const candidates = shortlist.map((c, i) => ({ name: c.name, p: c.p, rerank_p: answers.skill?.probabilities?.[labelFor(c.name)] ?? 0, fits: p(answers[`fits_${i}`]) ?? 0 }));
  const pick = answers.skill?.choice ? nameOf(answers.skill.choice) : null;

  let predicted = null;
  if (typeof predict === "function") {
    const offered = top(predictListSize).map((c) => ({ name: c.name, description: c.full ?? c.description, p: c.p, fits: candidates.find((x) => x.name === c.name)?.fits ?? null }));
    const answer = await predict({ message, previous: previous ?? "", candidates: offered }).catch(() => null);
    const allowed = new Set(offered.map((c) => c.name));
    if (answer && typeof answer === "object") {
      predicted = { skill: allowed.has(answer.skill) ? answer.skill : null, menu: (Array.isArray(answer.menu) ? answer.menu : []).filter((n) => allowed.has(n)).slice(0, menuSize) };
    }
  }
  signals.candidates = candidates.map((c) => ({ name: c.name, p: round(c.p), rerank_p: round(c.rerank_p), fits: round(c.fits) }));
  signals.pick = pick;
  if (typeof predict === "function") signals.predict = predicted;
  const fresh = decide(gateAnswers, candidates, pick, predicted);
  const decision = withoutRepeats(fresh, seen);
  if (decision.action === "quiet" && fresh.action === "hint") signals.repeat = fresh.skill;
  if (decision.action === "hint" && decision.rival) {
    const short = (name) => (unique.find((s) => s.name === name)?.description ?? "").split(/(?<=\.)\s/)[0].slice(0, 200);
    decision.about = { [decision.skill]: short(decision.skill), [decision.rival]: short(decision.rival) };
  }
  return { decision, calls, model: reranked.result.model ?? gates.result.model ?? null, signals };
}

const round = (x) => Math.round(x * 1000) / 1000;

/** A Choice's probabilities; a host that returns only the pick gives it all the weight. */
const distribution = (answer) => (answer?.probabilities && Object.keys(answer.probabilities).length ? answer.probabilities : answer?.choice ? { [answer.choice]: 1 } : {});

/** Skills by their mean probability over both option orders, best first, as [name, score]. */
function rank(outcomes, nameOf) {
  const score = new Map();
  for (const outcome of outcomes) {
    for (const answer of [outcome.result.answers.skill, outcome.result.answers.skill_r]) {
      for (const [label, value] of Object.entries(distribution(answer))) score.set(nameOf(label), (score.get(nameOf(label)) ?? 0) + value / 2);
    }
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]);
}

export function predictPrompt({ message, previous, candidates }) {
  return `You pick which skill, if any, an AI agent should load before working on a user's request.
A skill is a written procedure. Load one only when it is made for the work asked; a skill in the same area but for a different task is not a fit. Chat, thanks, quick facts and requests no listed skill is made for get no skill.
${previous ? `\nThe agent's previous reply:\n"""\n${previous.slice(0, previousChars)}\n"""\n` : ""}
The request:
"""
${message}
"""

Candidates, from a fast first pass (p = its probability that the skill is the one; fits = probability it does what is asked):
${candidates.map((c) => `- ${c.name} (p ${c.p.toFixed(2)}${typeof c.fits === "number" ? `, fits ${c.fits.toFixed(2)}` : ""}): ${c.description}`).join("\n")}

Answer with JSON only: {"skill": "<name or null>", "menu": ["<up to 3 names worth showing the agent, best first, or empty>"], "why": "<one short sentence>"}`;
}
