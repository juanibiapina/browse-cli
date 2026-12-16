const net = require("net");

const SOCKET_PATH = "/tmp/browse.sock";

const sendRequest = (toolName, toolArgs = {}, { timeoutMs = 5000, globalOpts = {} } = {}) => {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCKET_PATH, () => {
      const req = {
        type: "tool_request",
        method: "execute_tool",
        params: { tool: toolName, args: toolArgs },
        id: "cli-" + Date.now() + "-" + Math.random(),
        ...globalOpts,
      };
      sock.write(JSON.stringify(req) + "\n");
    });
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const resp = JSON.parse(line);
          if (resp.type === "extension_disconnected") {
            sock.end();
            reject(new Error(resp.message));
            return;
          }
          sock.end();
          resolve(resp);
        } catch {
          sock.end();
          reject(new Error("Invalid JSON"));
        }
      }
    });
    sock.on("error", (e) => reject(e));
    const timeoutId = setTimeout(() => { sock.destroy(); reject(new Error("Timeout")); }, timeoutMs);
    sock.on("close", () => clearTimeout(timeoutId));
  });
};

module.exports = { SOCKET_PATH, sendRequest };
