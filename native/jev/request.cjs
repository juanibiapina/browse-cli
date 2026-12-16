const Q = require("./questions.cjs");

const TARGETED = ["CLICK", "TYPE", "SELECT"];
const HEAD = { CLICK: "click_target", TYPE: "type_target", SELECT: "select_target" };

const quote = (s) => `"${String(s).replace(/\s+/g, " ")}"`;
const describeElement = (el) => (el ? `${el.role} ${quote(el.label)}` : "");

function labelFor(action, element) {
  if (action.op === "SELECT") {
    const option = element.options.find((o) => o.value === action.optionValue);
    return `${describeElement(element)} option ${quote(option ? option.label : action.optionValue)}`;
  }
  return describeElement(element);
}

function describeForModel(step) {
  const { action, label } = step;
  if (action.op === "TYPE") return `TYPE ${quote(action.text ?? "")} into ${label}`;
  if (action.op === "SELECT") return `SELECT ${label}`;
  if (action.op === "ENTER") return `ENTER in ${label}`;
  if (action.op === "CLICK") return `CLICK ${label}`;
  return action.op;
}

// Refs on this URL that are not offered again: a refused action is never retried,
// and a click already executed twice is dropped.
function excludedRefs(url, history) {
  const clicks = new Map();
  const excluded = new Set();
  for (const step of history) {
    if (step.url !== url || !step.action.ref) continue;
    if (step.refused) {
      excluded.add(step.action.ref);
    } else if (step.action.op === "CLICK") {
      const n = (clicks.get(step.action.ref) || 0) + 1;
      clicks.set(step.action.ref, n);
      if (n >= 2) excluded.add(step.action.ref);
    }
  }
  return excluded;
}

function buildOffer(snapshot, { values, history }) {
  const excluded = excludedRefs(snapshot.url, history);
  const targets = { CLICK: {}, TYPE: {}, SELECT: {} };
  for (const el of snapshot.elements) {
    if (excluded.has(el.ref)) continue;
    if (el.op === "CLICK") {
      targets.CLICK[el.ref] = { action: { op: "CLICK", ref: el.ref }, element: el };
    } else if (el.op === "TYPE" && (values.length > 0 || el.facts.secret)) {
      targets.TYPE[el.ref] = { action: { op: "TYPE", ref: el.ref }, element: el };
    } else if (el.op === "SELECT") {
      el.options.forEach((o, i) => {
        targets.SELECT[`${el.ref}:${i + 1}`] = {
          action: { op: "SELECT", ref: el.ref, optionValue: o.value },
          element: el,
        };
      });
    }
  }

  const fixed = {};
  const last = history[history.length - 1];
  if (last && last.action.op === "TYPE" && !last.refused && last.url === snapshot.url) {
    const field = snapshot.elements.find((e) => e.ref === last.action.ref);
    if (field) fixed.ENTER = { action: { op: "ENTER", ref: field.ref }, element: field };
  }
  if (snapshot.scroll.up) fixed.SCROLL_UP = { action: { op: "SCROLL_UP" } };
  if (snapshot.scroll.down) fixed.SCROLL_DOWN = { action: { op: "SCROLL_DOWN" } };
  fixed.WAIT = { action: { op: "WAIT" } };

  const operations = [
    ...TARGETED.filter((op) => Object.keys(targets[op]).length > 0),
    ...Object.keys(fixed),
    "DONE",
    "BLOCKED",
  ];
  return { operations, targets, fixed };
}

const HREF_LIMIT = 120;

function shownHref(href) {
  try {
    const url = new URL(href);
    return (url.host + url.pathname).slice(0, HREF_LIMIT);
  } catch {
    return href.slice(0, HREF_LIMIT);
  }
}

const shownValue = (el) => (el.op === "TYPE" && !el.facts.secret ? el.value ?? "" : el.value);

function targetCriterion(key, { action, element }) {
  const c = { element: `${key}: ${labelFor(action, element)}` };
  const value = shownValue(element);
  if (value !== undefined) c.current_value = value;
  for (const k of ["checked", "expanded", "selected"]) {
    if (element[k] !== undefined) c[k] = element[k];
  }
  return c;
}

function recentActions(history) {
  return history.slice(-Q.HISTORY_SIZE).map((step) => ({
    action: describeForModel(step),
    page_changed: step.pageChanged,
    ...(step.refused ? { refused: step.refused } : {}),
  }));
}

// Asked only after the step picks DONE, without the element list, which pulls the answer down.
function buildGoalMetRequest(goal, snapshot, history) {
  return {
    state: {
      goal,
      page: { url: snapshot.url, title: snapshot.title, text: snapshot.text },
      recent_actions: recentActions(history),
    },
    questions: { goal_met: Q.goalMet },
  };
}

function buildStepRequest(goal, snapshot, { values, history }) {
  const offer = buildOffer(snapshot, { values, history });
  const questions = {
    operation: {
      type: "choice",
      instructions: { goal, rules: Q.NEXT_ACTION },
      criteria: Object.fromEntries(offer.operations.map((op) => [op, Q.OPERATIONS[op]])),
    },
  };
  for (const op of TARGETED) {
    const keys = Object.keys(offer.targets[op]);
    if (keys.length < 2) continue;
    questions[HEAD[op]] = {
      type: "choice",
      instructions: { goal, operation: op, rules: [Q.NEXT_ACTION, Q.TARGET] },
      criteria: Object.fromEntries(keys.map((k) => [k, targetCriterion(k, offer.targets[op][k])])),
    };
  }

  const state = {
    goal,
    page: { url: snapshot.url, title: snapshot.title, text: snapshot.text },
    elements: snapshot.elements.map((el) => {
      const { facts, op, ...shown } = el;
      const element = { ...shown, value: shownValue(el) };
      if (el.href) element.href = shownHref(el.href);
      return element;
    }),
    recent_actions: recentActions(history),
  };
  if (values.length > 0) state.text_values = values;

  return { body: { state, questions }, offer };
}

function validChoice(answer, keys) {
  if (!answer || !keys.includes(answer.choice)) return false;
  const probs = answer.probabilities || {};
  const probKeys = Object.keys(probs);
  return (
    probKeys.length === keys.length &&
    keys.every((k) => Number.isFinite(probs[k]) && probs[k] >= 0 && probs[k] <= 1)
  );
}

function checkedChoice(answers, name, keys) {
  const answer = answers[name];
  if (!validChoice(answer, keys)) {
    throw new Error(`Invalid answer to ${name}; nothing was executed`);
  }
  return answer;
}

function targetProbabilities(answers, offer, op) {
  const keys = Object.keys(offer.targets[op]);
  if (keys.length === 1) return { [keys[0]]: 1 };
  return checkedChoice(answers, HEAD[op], keys).probabilities;
}

function candidate(entry, p) {
  return { action: entry.action, label: entry.element ? labelFor(entry.action, entry.element) : "", p };
}

function readDecision(answers, offer) {
  const operation = checkedChoice(answers, "operation", offer.operations);
  const op = operation.choice;
  const pOp = operation.probabilities;

  const ranked = [];
  const targetProbs = {};
  for (const o of offer.operations) {
    if (o in offer.fixed) ranked.push({ key: o, ...candidate(offer.fixed[o], pOp[o]) });
    if (!TARGETED.includes(o)) continue;
    // Only the chosen operation's head must be valid; other heads only rank alternatives.
    let probs;
    try {
      probs = targetProbabilities(answers, offer, o);
    } catch (err) {
      if (o === op) throw err;
      continue;
    }
    targetProbs[o] = probs;
    for (const [k, p] of Object.entries(probs)) {
      ranked.push({ key: `${o}:${k}`, ...candidate(offer.targets[o][k], pOp[o] * p) });
    }
  }
  ranked.sort((a, b) => b.p - a.p);

  let chosenKey = null;
  let entry = null;
  let p = pOp[op];
  if (op in offer.fixed) {
    chosenKey = op;
    entry = offer.fixed[op];
  } else if (TARGETED.includes(op)) {
    const keys = Object.keys(offer.targets[op]);
    const key = keys.length === 1 ? keys[0] : answers[HEAD[op]].choice;
    chosenKey = `${op}:${key}`;
    entry = offer.targets[op][key];
    p = Math.min(pOp[op], targetProbs[op][key]);
  }
  const chosen = entry ? { ...candidate(entry, p), element: entry.element } : null;
  const alternatives = ranked
    .filter((r) => r.key !== chosenKey)
    .slice(0, Q.ALTERNATIVES)
    .map(({ action, label, p: joint }) => ({ action, label, p: joint }));

  return { op, chosen, alternatives };
}

module.exports = { buildStepRequest, buildGoalMetRequest, readDecision };
