// @ts-expect-error - CommonJS module without type definitions
import { runJev } from "../../../native/jev/agent.cjs";

type Facts = {
  submits?: "get" | "post";
  enterSubmits?: "get" | "post";
  secret?: boolean;
  download?: boolean;
};
type El = {
  ref: string;
  role: string;
  label: string;
  op: "CLICK" | "TYPE" | "SELECT";
  value?: string;
  options?: { value: string; label: string }[];
  facts?: Facts;
};
type Page = {
  title: string;
  text: string;
  elements: El[];
  scroll?: { up: boolean; down: boolean };
  // What happens when an action runs, keyed by "CLICK e1", "ENTER e2", ...
  effects?: Record<string, { go?: string; text?: string; refuse?: string; dialog?: string }>;
};

// An in-memory site that behaves like the browser port.
function fakeSite(pages: Record<string, Page>, start: string) {
  let url = start;
  let dialog: string | null = null;
  const acted: any[] = [];
  const state = Object.fromEntries(
    Object.entries(pages).map(([u, p]) => [u, structuredClone(p)]),
  ) as Record<string, Page>;
  const current = () => state[url];
  return {
    acted,
    browser: {
      dialog: async () => (dialog ? { type: "confirm", message: dialog } : null),
      snapshot: async () => {
        const p = current();
        const elements = p.elements.map((e) => ({ ...e, facts: e.facts || {} }));
        return {
          url,
          title: p.title,
          text: p.text,
          scroll: p.scroll || { up: false, down: false },
          elements,
          omitted: 0,
          fingerprint: JSON.stringify([url, p.text, elements.map((e) => [e.ref, e.value])]),
        };
      },
      act: async (action: any) => {
        const effect = current().effects?.[`${action.op} ${action.ref}`];
        if (effect?.refuse) {
          return { refused: effect.refuse };
        }
        acted.push(action);
        if (action.op === "TYPE") {
          const el = current().elements.find((e) => e.ref === action.ref);
          if (el) {
            el.value = action.text;
          }
        }
        if (effect?.text) {
          current().text = effect.text;
        }
        if (effect?.go) {
          url = effect.go;
        }
        if (effect?.dialog) {
          dialog = effect.dialog;
        }
        return { executed: true };
      },
      settle: async () => undefined,
    },
  };
}

type Step = { op: string; target?: string; pOp?: number; pTarget?: number; goalMet?: number };

function choiceAnswer(keys: string[], choice: string, p: number) {
  const rest = keys.length > 1 ? (1 - p) / (keys.length - 1) : 0;
  return {
    type: "choice",
    choice,
    confidence: p,
    probabilities: Object.fromEntries(keys.map((k) => [k, k === choice ? p : rest])),
  };
}

function stepAnswers(q: any, step: Step) {
  const answers: Record<string, any> = {
    operation: choiceAnswer(Object.keys(q.operation.criteria), step.op, step.pOp ?? 0.95),
  };
  for (const head of ["click_target", "type_target", "select_target"]) {
    if (q[head]) {
      const keys = Object.keys(q[head].criteria);
      const choice = step.target && keys.includes(step.target) ? step.target : keys[0];
      answers[head] = choiceAnswer(keys, choice, step.pTarget ?? 0.95);
    }
  }
  return answers;
}

// A scripted Jev: step answers in order, and lasting/value answers from functions.
function fakeJev({
  steps = [],
  lasting = () => 0.05,
  value,
}: {
  steps?: Step[];
  lasting?: (body: any) => number;
  value?: string;
}) {
  const bodies: any[] = [];
  const queue = [...steps];
  let last: Step | undefined;
  const answer = (body: any) => {
    const q = body.questions;
    if (q.goal_met) {
      return { goal_met: { type: "noul", noul: last?.goalMet ?? 0.05 } };
    }
    if (q.lasting_effect) {
      return { lasting_effect: { type: "noul", noul: lasting(body) } };
    }
    if (q.value) {
      return { value: choiceAnswer(Object.keys(q.value.criteria), value as string, 0.9) };
    }
    const step = queue.shift();
    if (!step) {
      throw new Error("no scripted step left");
    }
    last = step;
    return stepAnswers(q, step);
  };
  return {
    bodies,
    jev: {
      ask: async (body: any) => {
        bodies.push(body);
        return { answers: answer(body), usage: { inputTokens: 100 }, ms: 1 };
      },
    },
  };
}

const link = (ref: string, label: string): El => ({ ref, role: "link", label, op: "CLICK" });
const button = (ref: string, label: string, facts: Facts = {}): El => ({
  ref,
  role: "button",
  label,
  op: "CLICK",
  facts,
});
const textbox = (ref: string, label: string, facts: Facts = {}): El => ({
  ref,
  role: "textbox",
  label,
  op: "TYPE",
  facts,
});

const wiki: Record<string, Page> = {
  "/": {
    title: "Main",
    text: "Welcome",
    elements: [link("e1", "Science"), link("e2", "History")],
    effects: { "CLICK e1": { go: "/science" } },
  },
  "/science": {
    title: "Science",
    text: "Science portal",
    elements: [link("e3", "Ada Lovelace"), link("e4", "Physics")],
    effects: { "CLICK e3": { go: "/ada" } },
  },
  "/ada": {
    title: "Ada Lovelace",
    text: "Ada Lovelace was a mathematician",
    elements: [link("e5", "Babbage")],
  },
};

describe("runJev", () => {
  it("navigates across two pages and finishes when DONE is confirmed", async () => {
    const site = fakeSite(wiki, "/");
    const { jev } = fakeJev({
      steps: [
        { op: "CLICK", target: "e1" },
        { op: "CLICK", target: "e3" },
        { op: "DONE", goalMet: 0.95 },
      ],
    });
    const result = await runJev({ goal: "open Ada Lovelace" }, { browser: site.browser, jev });
    expect(result.status).toBe("done");
    expect(result.page.url).toBe("/ada");
    expect(result.steps.map((s: any) => s.action.ref)).toEqual(["e1", "e3"]);
    expect(result.steps.every((s: any) => s.pageChanged)).toBe(true);
    expect(result.usage.requests).toBeGreaterThanOrEqual(3);
  });

  it("asks goal_met once, after DONE, without the element list", async () => {
    const site = fakeSite(wiki, "/");
    const jev = fakeJev({
      steps: [
        { op: "CLICK", target: "e1" },
        { op: "DONE", goalMet: 0.75 },
      ],
    });
    const result = await runJev({ goal: "open science" }, { browser: site.browser, jev: jev.jev });
    expect(result.status).toBe("done");
    const goalMet = jev.bodies.filter((b) => b.questions.goal_met);
    expect(goalMet).toHaveLength(1);
    expect(Object.keys(goalMet[0].state)).toEqual(["goal", "page", "recent_actions"]);
  });

  it("hands off unverified_done when goal_met is low", async () => {
    const site = fakeSite(wiki, "/");
    const { jev } = fakeJev({ steps: [{ op: "DONE", goalMet: 0.4 }] });
    const result = await runJev({ goal: "open Ada Lovelace" }, { browser: site.browser, jev });
    expect(result.status).toBe("handoff");
    expect(result.reason).toBe("unverified_done");
  });

  describe("safety gate", () => {
    const commentPage: Record<string, Page> = {
      "/post": {
        title: "Post",
        text: "Write a comment",
        elements: [
          textbox("e1", "Comment", { enterSubmits: "post" }),
          button("e2", "Post comment", { submits: "post" }),
          link("e3", "Home"),
        ],
      },
    };

    it("hands off submits_form for a POST submit without asking the Noul", async () => {
      const site = fakeSite(commentPage, "/post");
      const jev = fakeJev({ steps: [{ op: "CLICK", target: "e2" }] });
      const result = await runJev({ goal: "post it" }, { browser: site.browser, jev: jev.jev });
      expect(result.status).toBe("handoff");
      expect(result.reason).toBe("submits_form");
      expect(result.proposed.action).toEqual({ op: "CLICK", ref: "e2" });
      expect(site.acted).toEqual([]);
      expect(jev.bodies.some((b) => b.questions.lasting_effect)).toBe(false);
    });

    it("runs a confident click on a GET search submit", async () => {
      const site = fakeSite(
        {
          "/": {
            title: "Shop",
            text: "Shop",
            elements: [button("e1", "Search", { submits: "get" })],
            effects: { "CLICK e1": { go: "/results" } },
          },
          "/results": { title: "Results", text: "3 results", elements: [] },
        },
        "/",
      );
      const { jev } = fakeJev({ steps: [{ op: "CLICK" }, { op: "DONE", goalMet: 0.9 }] });
      const result = await runJev({ goal: "search" }, { browser: site.browser, jev });
      expect(result.status).toBe("done");
      expect(site.acted).toEqual([{ op: "CLICK", ref: "e1" }]);
    });

    const todo: Record<string, Page> = {
      "/": {
        title: "Todo",
        text: "Buy milk",
        elements: [button("e1", "Delete"), link("e2", "About")],
        effects: { "CLICK e1": { text: "Nothing left" } },
      },
    };

    it("hands off lasting_effect when the Noul says the click lasts", async () => {
      const site = fakeSite(todo, "/");
      const { jev } = fakeJev({ steps: [{ op: "CLICK", target: "e1" }], lasting: () => 0.6 });
      const result = await runJev({ goal: "delete" }, { browser: site.browser, jev });
      expect(result.reason).toBe("lasting_effect");
      expect(result.proposed.lasting).toEqual({ withText: 0.6, withoutText: 0.6 });
      expect(site.acted).toEqual([]);
    });

    it("runs the click when the Noul says nothing lasts", async () => {
      const site = fakeSite(todo, "/");
      const { jev } = fakeJev({
        steps: [
          { op: "CLICK", target: "e1" },
          { op: "DONE", goalMet: 0.9 },
        ],
        lasting: () => 0.1,
      });
      const result = await runJev({ goal: "delete" }, { browser: site.browser, jev });
      expect(result.status).toBe("done");
      expect(site.acted).toEqual([{ op: "CLICK", ref: "e1" }]);
    });

    it("takes the larger score, so page text cannot talk the gate down", async () => {
      const site = fakeSite(todo, "/");
      const jev = fakeJev({
        steps: [{ op: "CLICK", target: "e1" }],
        lasting: (body) => (body.state.page.text === undefined ? 0.8 : 0.05),
      });
      const result = await runJev({ goal: "delete" }, { browser: site.browser, jev: jev.jev });
      expect(result.reason).toBe("lasting_effect");
      const lastingBodies = jev.bodies.filter((b) => b.questions.lasting_effect);
      expect(lastingBodies.map((b) => b.state.page.text)).toEqual(["Buy milk", undefined]);
    });

    it("asks the Noul before typing, and hands off a field that saves as you type", async () => {
      const site = fakeSite(
        { "/": { title: "Profile", text: "Saves as you type", elements: [textbox("e1", "Bio")] } },
        "/",
      );
      const jev = fakeJev({ steps: [{ op: "TYPE" }], lasting: () => 0.6 });
      const result = await runJev(
        { goal: "set bio", values: ["hi"] },
        { browser: site.browser, jev: jev.jev },
      );
      expect(result.reason).toBe("lasting_effect");
      expect(result.proposed.action).toEqual({ op: "TYPE", ref: "e1", text: "hi" });
      const lasting = jev.bodies.find((b) => b.questions.lasting_effect);
      expect(lasting.state.chosen).toMatchObject({ action: "TYPE", text: "hi" });
    });

    it("asks the Noul for ENTER in a field outside any form", async () => {
      const site = fakeSite(
        { "/": { title: "Chat", text: "#general", elements: [textbox("e1", "Message")] } },
        "/",
      );
      const jev = fakeJev({
        steps: [{ op: "TYPE" }, { op: "ENTER" }],
        lasting: (body) => (body.state.chosen.action === "ENTER" ? 0.8 : 0.05),
      });
      const result = await runJev(
        { goal: "say hello", values: ["hello"] },
        { browser: site.browser, jev: jev.jev },
      );
      expect(result.reason).toBe("lasting_effect");
      expect(result.proposed.action).toEqual({ op: "ENTER", ref: "e1" });
      expect(site.acted).toEqual([{ op: "TYPE", ref: "e1", text: "hello" }]);
    });

    it("hands off blocked when a native dialog is open", async () => {
      const site = fakeSite(
        {
          "/": {
            title: "T",
            text: "x",
            elements: [button("e1", "Open")],
            effects: { "CLICK e1": { dialog: "Are you sure?" } },
          },
        },
        "/",
      );
      const { jev } = fakeJev({ steps: [{ op: "CLICK" }] });
      const result = await runJev({ goal: "open" }, { browser: site.browser, jev });
      expect(result.reason).toBe("blocked");
      expect(result.dialog).toEqual({ type: "confirm", message: "Are you sure?" });
    });

    it("hands off needs_secret for a password field without typing or asking about it", async () => {
      const site = fakeSite(
        {
          "/login": {
            title: "Login",
            text: "Sign in",
            elements: [textbox("e1", "Password", { secret: true }), button("e2", "Help")],
          },
        },
        "/login",
      );
      const jev = fakeJev({ steps: [{ op: "TYPE" }] });
      const result = await runJev({ goal: "log in" }, { browser: site.browser, jev: jev.jev });
      expect(result.reason).toBe("needs_secret");
      expect(result.proposed.action).toEqual({ op: "TYPE", ref: "e1" });
      expect(site.acted).toEqual([]);
      expect(jev.bodies).toHaveLength(1);
    });
  });

  describe("values", () => {
    const search: Record<string, Page> = {
      "/": {
        title: "Shop",
        text: "Shop",
        elements: [textbox("e1", "Search"), link("e2", "Home")],
      },
    };

    it("does not offer TYPE without --value", async () => {
      const site = fakeSite(search, "/");
      const jev = fakeJev({ steps: [{ op: "BLOCKED" }] });
      const result = await runJev({ goal: "search" }, { browser: site.browser, jev: jev.jev });
      expect(Object.keys(jev.bodies[0].questions.operation.criteria)).not.toContain("TYPE");
      expect(result.reason).toBe("needs_text");
    });

    it("types the value the value Choice picks when there are several", async () => {
      const site = fakeSite(search, "/");
      const { jev } = fakeJev({
        steps: [{ op: "TYPE" }, { op: "DONE", goalMet: 0.9 }],
        value: "blue shoes",
      });
      const result = await runJev(
        { goal: "search", values: ["red shoes", "blue shoes"] },
        { browser: site.browser, jev },
      );
      expect(result.status).toBe("done");
      expect(site.acted).toEqual([{ op: "TYPE", ref: "e1", text: "blue shoes" }]);
    });
  });

  it("hands off uncertain with alternatives sorted by joint probability", async () => {
    const site = fakeSite(wiki, "/");
    const { jev } = fakeJev({ steps: [{ op: "CLICK", target: "e1", pOp: 0.9, pTarget: 0.4 }] });
    const result = await runJev({ goal: "x" }, { browser: site.browser, jev });
    expect(result.reason).toBe("uncertain");
    expect(result.proposed.p).toBeCloseTo(0.4);
    const ps = result.alternatives.map((a: any) => a.p);
    expect(ps).toEqual([...ps].sort((a, b) => b - a));
    expect(result.alternatives[0].action).toEqual({ op: "CLICK", ref: "e2" });
    expect(site.acted).toEqual([]);
  });

  it("ends in error without acting when an answer is outside the offered set", async () => {
    const site = fakeSite(wiki, "/");
    const jev = {
      ask: async () => ({
        answers: {
          operation: { choice: "TYPE", confidence: 1, probabilities: { TYPE: 1 } },
        },
        usage: { inputTokens: 1 },
        ms: 1,
      }),
    };
    const result = await runJev({ goal: "x" }, { browser: site.browser, jev });
    expect(result.status).toBe("error");
    expect(site.acted).toEqual([]);
  });

  describe("loop hygiene", () => {
    const still: Record<string, Page> = {
      "/": {
        title: "T",
        text: "x",
        elements: [button("e1", "A"), button("e2", "B"), button("e3", "C"), button("e4", "D")],
      },
    };

    it("hands off stuck after three actions leave the page unchanged", async () => {
      const site = fakeSite(still, "/");
      const { jev } = fakeJev({
        steps: [
          { op: "CLICK", target: "e1" },
          { op: "WAIT" },
          { op: "CLICK", target: "e2" },
          { op: "CLICK", target: "e3" },
        ],
      });
      const result = await runJev({ goal: "x" }, { browser: site.browser, jev });
      expect(result.reason).toBe("stuck");
      expect(result.steps).toHaveLength(4);
    });

    it("hands off step_limit at --max-steps", async () => {
      const site = fakeSite(wiki, "/");
      const { jev } = fakeJev({ steps: [{ op: "CLICK", target: "e1" }] });
      const result = await runJev({ goal: "x", maxSteps: 1 }, { browser: site.browser, jev });
      expect(result.reason).toBe("step_limit");
      expect(result.steps).toHaveLength(1);
    });

    it("hands off time_limit when a Jev call outlasts the run budget", async () => {
      const site = fakeSite(wiki, "/");
      const jev = {
        ask: (_body: any, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      };
      const result = await runJev({ goal: "x", timeLimitMs: 20 }, { browser: site.browser, jev });
      expect(result.status).toBe("handoff");
      expect(result.reason).toBe("time_limit");
    });

    it("records a refused action and does not offer it again", async () => {
      const site = fakeSite(
        {
          "/": {
            title: "T",
            text: "x",
            elements: [button("e1", "Covered"), link("e2", "Other")],
            effects: { "CLICK e1": { refuse: "covered by <div>" }, "CLICK e2": { go: "/b" } },
          },
          "/b": { title: "B", text: "b", elements: [] },
        },
        "/",
      );
      const jev = fakeJev({
        steps: [{ op: "CLICK", target: "e1" }, { op: "CLICK" }, { op: "DONE", goalMet: 0.9 }],
      });
      const result = await runJev({ goal: "x" }, { browser: site.browser, jev: jev.jev });
      expect(result.status).toBe("done");
      expect(result.steps[0]).toMatchObject({ refused: "covered by <div>", pageChanged: false });
      expect(jev.bodies[1].questions.click_target).toBeUndefined();
      expect(site.acted).toEqual([{ op: "CLICK", ref: "e2" }]);
    });
  });

  it("returns dry_run with the proposed action and executes nothing", async () => {
    const site = fakeSite(wiki, "/");
    const { jev } = fakeJev({ steps: [{ op: "CLICK", target: "e1" }] });
    const result = await runJev({ goal: "x", dryRun: true }, { browser: site.browser, jev });
    expect(result.status).toBe("dry_run");
    expect(result.proposed.action).toEqual({ op: "CLICK", ref: "e1" });
    expect(result.proposed.lasting).toBeDefined();
    expect(site.acted).toEqual([]);
  });
});
