import { randomBytes } from "node:crypto";
import { constants } from "node:buffer";
import { createServer } from "node:http";
import { taskPage } from "./task-page.mjs";

const keys = (value, allowed) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every((key) => allowed.includes(key));
const text = (value) => typeof value === "string" && Boolean(value.trim());

function validReply(value) {
  if (!keys(value, ["type", "sessionId", "requestId", "decision"]) || !text(value.sessionId) || !text(value.requestId)) return false;
  const decision = value.decision;
  if (!keys(decision, ["type", "reply", "answers", "answer"])) return false;
  if (!["permission", "question", "form"].includes(value.type)) return false;
  if (decision.type === "reject") return keys(decision, ["type"]);
  if (value.type === "permission") return decision.type === "reply" && keys(decision, ["type", "reply"]) && ["once", "always"].includes(decision.reply);
  if (decision.type !== "answer") return false;
  if (value.type === "question") return keys(decision, ["type", "answers"]) && Array.isArray(decision.answers)
    && decision.answers.every((answer) => Array.isArray(answer) && answer.every((item) => typeof item === "string"));
  return keys(decision, ["type", "answer"]) && decision.answer && typeof decision.answer === "object" && !Array.isArray(decision.answer);
}

// Separate listener and credentials: the browser never receives the owner dispatch token.
export async function startTaskView(_task, view, { shared = false } = {}) {
  const entry = shared ? undefined : randomBytes(32).toString("hex");
  const sharedSession = shared ? randomBytes(32).toString("hex") : undefined;
  const sessions = new Set();
  const replyLimit = shared ? 1024 * 1024 : constants.MAX_STRING_LENGTH;
  let origin;
  let stopping = false;
  let closing;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
    if (stopping || !origin || req.headers.host !== new URL(origin).host) return json(404, { error: "Not found." });
    if (req.method === "GET" && req.url === (shared ? "/" : `/open/${entry}`)) {
      const session = sharedSession ?? randomBytes(32).toString("hex");
      sessions.add(`Bearer ${session}`);
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(taskPage(session));
    }
    if (req.method === "GET" && req.url === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(taskPage());
    if (!sessions.has(req.headers.authorization)) return json(404, { error: "Not found. Run pipa task open." });
    if ((req.headers.origin && req.headers.origin !== origin) || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return json(403, { error: "Forbidden." });
    if (req.url === "/api/tasks" && req.method === "GET") {
      try { return json(200, await view.list()); }
      catch { return json(503, { error: "Could not load tasks. Refresh and try again." }); }
    }
    const match = /^\/api\/tasks\/([1-9]\d*)\/interactions$/u.exec(req.url);
    const id = Number(match?.[1]);
    if (!Number.isSafeInteger(id) || req.method !== "POST") return json(404, { error: "Not found." });
    if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return json(403, { error: "Forbidden." });
    let input;
    try {
      const chunks = [];
      let bytes = 0;
      // JSON.parse needs a JavaScript string; UTF-8 can decode to one code unit per byte.
      const tooLarge = () => {
        res.setHeader("Connection", "close");
        return json(413, { error: shared ? "Request exceeds the shared task reply limit." : "Request exceeds the platform string limit." });
      };
      if (Number(req.headers["content-length"]) > replyLimit) return tooLarge();
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > replyLimit) return tooLarge();
        chunks.push(chunk);
      }
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch { return json(400, { error: "Invalid request." }); }
    if (stopping) return json(503, { error: "Pipa is stopping." });
    if (!validReply(input)) return json(400, { error: "Invalid reply." });
    try { await view.reply(id, input); return json(200, { ok: true }); }
    catch { return json(409, { error: "Request could not be answered. Refresh to check whether it is still pending." }); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  if (!shared) origin = `http://127.0.0.1:${port}`;
  const revoke = () => { stopping = true; sessions.clear(); };
  return {
    ...(shared ? {
      port,
      publish(publicOrigin) {
        if (origin || stopping) throw new Error("Task sharing is not available.");
        origin = publicOrigin;
      },
      reserveUntilExit() { revoke(); server.closeAllConnections(); server.unref(); },
    } : { url: `${origin}/open/${entry}` }),
    revoke,
    stop() {
      revoke();
      if (!closing) {
        const timeout = setTimeout(() => server.closeAllConnections(), 15_000);
        closing = new Promise(resolve => server.close(resolve)).finally(() => clearTimeout(timeout));
      }
      return closing;
    },
  };
}
