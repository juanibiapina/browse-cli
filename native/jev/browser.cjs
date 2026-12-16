// The browser port backed by the native host socket.

const { sendRequest } = require("../socket-client.cjs");

const SETTLE_LIMIT_MS = 3000;
const SETTLE_DOM_QUIET_MS = 100;

function responseText(resp) {
  return resp.result?.content?.[0]?.text ?? "";
}

// The first snapshot pins the run to its tab, so focus changes do not move the run and
// dialog.info, which the extension does not resolve to the active tab, has a tab id.
function createSocketBrowser(globalOpts) {
  const call = async (tool, args = {}, timeoutMs = 10000) => {
    const resp = await sendRequest(tool, args, { timeoutMs, globalOpts });
    if (resp.error) {
      throw new Error(resp.error.content?.[0]?.text || `${tool} failed`);
    }
    return JSON.parse(responseText(resp));
  };

  return {
    dialog: async () => {
      if (globalOpts.tabId === undefined) return null;
      const info = await call("dialog.info");
      return info.hasDialog ? { type: info.type, message: info.message } : null;
    },
    snapshot: async () => {
      const { snapshot, tabId } = await call("jev.snapshot");
      globalOpts.tabId = tabId;
      return snapshot;
    },
    act: async (action) => {
      if (action.op === "WAIT") return { executed: true };
      const result = await call("jev.act", { action });
      return result.refused ? { refused: result.refused } : { executed: true };
    },
    // Load and DOM quiet are each capped; a page that never settles still gets observed.
    settle: async () => {
      const wait = (tool, args) =>
        sendRequest(tool, args, { timeoutMs: SETTLE_LIMIT_MS + 1000, globalOpts }).catch(() => undefined);
      await wait("wait.load", { timeout: SETTLE_LIMIT_MS });
      await wait("wait.dom", { stable: SETTLE_DOM_QUIET_MS, timeout: SETTLE_LIMIT_MS });
    },
  };
}

module.exports = { createSocketBrowser };
