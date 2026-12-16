// runJev drives a tab toward a goal. Jev picks each action; code gates it and
// hands control back before anything with a lasting effect.
//
// Ports:
//   browser: dialog() -> null | { type, message }, snapshot() -> Snapshot,
//            act(action) -> { executed: true } | { refused: string }, settle()
//   jev:     ask(body, { signal }) -> { answers, usage: { inputTokens }, ms }

const Q = require("./questions.cjs");
const { buildStepRequest, buildGoalMetRequest, readDecision } = require("./request.cjs");
const { gateByFacts, gateByLasting } = require("./gate.cjs");

class TimeLimit extends Error {}

function describeChosen(chosen) {
  const { action, element } = chosen;
  const described = { action: action.op };
  if (element) {
    described.element = { role: element.role, label: element.label };
    if (element.value !== undefined) described.element.value = element.value;
    if (element.checked !== undefined) described.element.checked = element.checked;
  }
  if (action.op === "TYPE") described.text = action.text;
  return described;
}

async function runJev(options, { browser, jev }) {
  const goal = options.goal;
  const values = [...new Set(options.values || [])];
  const maxSteps = options.maxSteps ?? Q.MAX_STEPS;
  const deadline = Date.now() + (options.timeLimitMs ?? Q.TIME_LIMIT_MS);
  const usage = { inputTokens: 0, requests: 0 };
  const history = [];
  let page = { url: "", title: "" };

  const finish = (status, extra = {}) => ({
    status,
    ...extra,
    steps: history.map(({ url, ...step }) => step),
    page,
    usage,
  });

  const ask = async (body) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new TimeLimit();
    const signal = AbortSignal.timeout(remaining);
    try {
      const res = await jev.ask(body, { signal });
      usage.inputTokens += res.usage.inputTokens;
      usage.requests += 1;
      return res;
    } catch (err) {
      if (signal.aborted) throw new TimeLimit();
      throw err;
    }
  };

  const chooseValue = async (snapshot, element) => {
    if (values.length === 1) return values[0];
    const field = { role: element.role, label: element.label };
    if (element.value !== undefined) field.value = element.value;
    const res = await ask({
      state: { goal, field, page: { url: snapshot.url, title: snapshot.title } },
      questions: { value: Q.valueChoice(goal, values) },
    });
    const answer = res.answers.value;
    if (!answer || !values.includes(answer.choice)) {
      throw new Error("Invalid answer to value; nothing was executed");
    }
    return answer.choice;
  };

  const askLasting = async (snapshot, chosen) => {
    const described = describeChosen(chosen);
    const pageWithText = { url: snapshot.url, title: snapshot.title, text: snapshot.text };
    const pageWithoutText = { url: snapshot.url, title: snapshot.title };
    const questions = { lasting_effect: Q.lastingEffect };
    const [withText, withoutText] = await Promise.all(
      [pageWithText, pageWithoutText].map(async (p) => {
        const res = await ask({ state: { page: p, chosen: described }, questions });
        const noul = res.answers.lasting_effect?.noul;
        if (!Number.isFinite(noul)) throw new Error("Invalid answer to lasting_effect; nothing was executed");
        return noul;
      }),
    );
    return { withText, withoutText };
  };

  let previous = null;
  let unchanged = 0;

  const observe = async () => {
    const last = history[history.length - 1];
    const dialog = await browser.dialog();
    if (dialog) {
      if (last && last.pageChanged === undefined) last.pageChanged = true;
      return { dialog };
    }
    const snapshot = await browser.snapshot();
    page = { url: snapshot.url, title: snapshot.title };
    if (last && last.pageChanged === undefined) {
      last.pageChanged = !last.refused && snapshot.fingerprint !== previous.fingerprint;
      if (!last.refused && last.action.op !== "WAIT") {
        unchanged = last.pageChanged ? 0 : unchanged + 1;
      }
    }
    previous = snapshot;
    return { snapshot };
  };

  try {
    for (;;) {
      const { dialog, snapshot } = await observe();
      if (dialog) return finish("handoff", { reason: "blocked", dialog });
      if (unchanged >= Q.STUCK_AFTER) return finish("handoff", { reason: "stuck" });
      if (history.length >= maxSteps) return finish("handoff", { reason: "step_limit" });

      const { body, offer } = buildStepRequest(goal, snapshot, { values, history });
      const res = await ask(body);
      const decision = readDecision(res.answers, offer);
      const { alternatives } = decision;

      if (decision.op === "DONE") {
        const verdict = await ask(buildGoalMetRequest(goal, snapshot, history));
        const goalMet = verdict.answers.goal_met?.noul;
        if (!Number.isFinite(goalMet)) throw new Error("Invalid answer to goal_met");
        return goalMet >= Q.GOAL_MET_THRESHOLD
          ? finish("done")
          : finish("handoff", { reason: "unverified_done", alternatives });
      }
      if (decision.op === "BLOCKED") {
        const textField = snapshot.elements.some((e) => e.op === "TYPE" && !e.facts.secret);
        const reason = values.length === 0 && textField ? "needs_text" : "blocked";
        return finish("handoff", { reason, alternatives });
      }

      const { chosen } = decision;
      const action = { ...chosen.action };
      const proposed = { action, label: chosen.label, p: chosen.p };
      if (chosen.p < Q.CERTAINTY_THRESHOLD) {
        return finish("handoff", { reason: "uncertain", proposed, alternatives });
      }

      let verdict = gateByFacts(action, chosen.element);
      if (verdict.handoff) return finish("handoff", { reason: verdict.handoff, proposed, alternatives });
      if (action.op === "TYPE") action.text = await chooseValue(snapshot, chosen.element);
      if (verdict.ask) {
        proposed.lasting = await askLasting(snapshot, { action, element: chosen.element });
        verdict = gateByLasting(proposed.lasting);
        if (verdict.handoff) return finish("handoff", { reason: verdict.handoff, proposed, alternatives });
      }
      if (options.dryRun) return finish("dry_run", { proposed, alternatives });

      const outcome = await browser.act(action);
      const step = { url: snapshot.url, action, label: chosen.label, p: chosen.p, ms: res.ms };
      if (outcome.refused) step.refused = outcome.refused;
      history.push(step);
      if (!outcome.refused) await browser.settle();
    }
  } catch (err) {
    if (err instanceof TimeLimit) return finish("handoff", { reason: "time_limit" });
    return finish("error", { error: err.message });
  }
}

module.exports = { runJev };
