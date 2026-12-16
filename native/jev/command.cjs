// `browse jev "<goal>"`: argument parsing, adapters, output and exit codes.

const { runJev } = require("./agent.cjs");
const { createSocketBrowser } = require("./browser.cjs");
const { createTypeSafeJev } = require("./typesafe.cjs");

const EXIT = { done: 0, dry_run: 0, handoff: 3, error: 1 };

// The shared parseArgs keeps only the last value of a repeated option, turns "42" into a
// number and reads a value starting with "-" as a flag, so --value is parsed here.
function parseJevArgs(argv) {
  const opts = { values: [], dryRun: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--value=")) {
      opts.values.push(arg.slice("--value=".length));
    } else if (arg === "--value") {
      if (argv[i + 1] === undefined) throw new Error("--value needs a text");
      opts.values.push(argv[++i]);
    } else if (arg === "--max-steps") {
      opts.maxSteps = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1) {
        throw new Error("--max-steps must be a positive number");
      }
    } else if (arg === "--tab-id") {
      opts.tabId = Number.parseInt(argv[++i], 10);
      if (Number.isNaN(opts.tabId)) throw new Error("--tab-id must be a number");
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option for jev: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new Error('Usage: browse jev "<goal>" [--value <text>]...');
  opts.goal = positional[0];
  return opts;
}

const fmtP = (p) => `p=${p.toFixed(2)}`;

function fmtAction(action, label) {
  const parts = [action.op];
  if (action.ref) parts.push(action.ref);
  if (label) parts.push(label);
  let line = parts.join(" ");
  if (action.op === "TYPE" && action.text !== undefined) line += ` ← ${JSON.stringify(action.text)}`;
  return line;
}

const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const fill = (ref, value) => `browse form.fill --data ${shellQuote(JSON.stringify([{ ref, value }]))}`;

// The command that carries out a handed-off action with the existing commands.
function approvalCommand(action) {
  if (action.op === "CLICK") return `browse click --ref ${action.ref}`;
  // ENTER is only offered right after typing, so the field still has focus.
  if (action.op === "ENTER") return "browse key Enter";
  if (action.op === "TYPE") return fill(action.ref, action.text ?? "<secret>");
  if (action.op === "SELECT") return fill(action.ref, action.optionValue);
  return null;
}

function formatResult(result) {
  const lines = [];
  lines.push(result.reason ? `${result.status}: ${result.reason}` : result.status);
  if (result.error) lines.push(`error: ${result.error}`);
  if (result.dialog) lines.push(`dialog: ${result.dialog.type} ${JSON.stringify(result.dialog.message)}`);
  if (result.proposed) {
    const { action, label, p, lasting } = result.proposed;
    let line = `proposed: ${fmtAction(action, label)}  ${fmtP(p)}`;
    if (lasting) line += `  lasting=${Math.max(lasting.withText, lasting.withoutText).toFixed(2)}`;
    lines.push(line);
    const approve = result.status === "handoff" && approvalCommand(action);
    if (approve) lines.push(`approve: ${approve}`);
  }
  if (result.alternatives?.length) {
    lines.push("alternatives:");
    for (const alt of result.alternatives) lines.push(`  ${fmtAction(alt.action, alt.label)}  ${fmtP(alt.p)}`);
  }
  if (result.steps.length) {
    lines.push("steps:");
    result.steps.forEach((s, i) => {
      let line = `  ${i + 1} ${fmtAction(s.action, s.label)}  ${fmtP(s.p)}  ${s.ms}ms`;
      if (s.refused) line += `  refused: ${s.refused}`;
      lines.push(line);
    });
  }
  lines.push(`page: ${result.page.url} ${JSON.stringify(result.page.title)}`);
  lines.push(`usage: ${result.usage.inputTokens} input tokens, ${result.usage.requests} requests`);
  return lines.join("\n");
}

async function main(argv) {
  let opts;
  try {
    opts = parseJevArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!apiKey) {
    console.error("Error: TYPESAFE_API_KEY is not set. browse jev sends page text and controls to api.typesafe.ai.");
    process.exit(1);
  }
  const globalOpts = { tabId: opts.tabId };
  const result = await runJev(
    { goal: opts.goal, values: opts.values, maxSteps: opts.maxSteps, dryRun: opts.dryRun },
    { browser: createSocketBrowser(globalOpts), jev: createTypeSafeJev(apiKey) },
  );
  const output = opts.json ? JSON.stringify(result, null, 2) : formatResult(result);
  process.stdout.write(`${output}\n`, () => process.exit(EXIT[result.status]));
}

module.exports = { main };
