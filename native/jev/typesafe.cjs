// The jev port backed by the TypeSafe SDK.

const { TypeSafeClient } = require("@typesafe-ai/sdk");
const { MODEL } = require("./questions.cjs");

function createTypeSafeJev(apiKey) {
  const client = new TypeSafeClient({ apiKey, defaultModel: MODEL });
  return {
    // The signal carries the remaining run budget: the SDK's own timeout applies per attempt,
    // with retries and Retry-After waits and no total budget.
    ask: async (body, { signal }) => {
      const started = Date.now();
      const res = await client.systemOne(body, { signal });
      return {
        answers: res.answers,
        usage: { inputTokens: res.usage.input_tokens ?? 0 },
        ms: Date.now() - started,
      };
    },
  };
}

module.exports = { createTypeSafeJev };
