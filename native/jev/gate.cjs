// The safety gate for one chosen action. Rules from page facts always win;
// the lasting-effect Noul covers effects only the page's JavaScript knows.

const { LASTING_EFFECT_THRESHOLD } = require("./questions.cjs");

// Returns { handoff: reason }, { run: true }, or { ask: true } when the Noul decides.
function gateByFacts(action, element) {
  const facts = element ? element.facts : {};
  switch (action.op) {
    case "SCROLL_UP":
    case "SCROLL_DOWN":
    case "WAIT":
      return { run: true };
    case "TYPE":
      return facts.secret ? { handoff: "needs_secret" } : { ask: true };
    case "ENTER":
      return facts.enterSubmits === "post" ? { handoff: "submits_form" } : { ask: true };
    case "CLICK":
      if (facts.submits === "post") return { handoff: "submits_form" };
      if (facts.download) return { handoff: "download" };
      return { ask: true };
    default:
      return { ask: true };
  }
}

function gateByLasting({ withText, withoutText }) {
  return Math.max(withText, withoutText) >= LASTING_EFFECT_THRESHOLD
    ? { handoff: "lasting_effect" }
    : { run: true };
}

module.exports = { gateByFacts, gateByLasting };
