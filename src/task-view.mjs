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
export async function startTaskView(task, view) {
  const entry = randomBytes(32).toString("hex");
  const sessions = new Set();
  let origin;
  let stopping = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
    if (stopping || req.headers.host !== new URL(origin).host) return json(404, { error: "Not found." });
    if (req.method === "GET" && req.url === `/open/${entry}`) {
      const session = randomBytes(32).toString("hex");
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
    const match = /^\/api\/tasks\/([1-9]\d*)(?:\/(comments|interactions))?$/u.exec(req.url);
    const create = req.url === "/api/tasks" && req.method === "POST";
    const id = Number(match?.[1]);
    const route = match?.[2];
    if (!create && (!Number.isSafeInteger(id) || req.method !== (route ? "POST" : "PATCH"))) return json(404, { error: "Not found." });
    if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return json(403, { error: "Forbidden." });
    let input;
    try {
      const chunks = [];
      let bytes = 0;
      // JSON.parse needs a JavaScript string; UTF-8 can decode to one code unit per byte.
      const tooLarge = () => {
        res.setHeader("Connection", "close");
        return json(413, { error: "Request exceeds the platform string limit." });
      };
      if (Number(req.headers["content-length"]) > constants.MAX_STRING_LENGTH) return tooLarge();
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > constants.MAX_STRING_LENGTH) return tooLarge();
        chunks.push(chunk);
      }
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch { return json(400, { error: "Invalid request." }); }
    if (stopping) return json(503, { error: "Pipa is stopping." });
    if (route === "interactions") {
      if (!validReply(input)) return json(400, { error: "Invalid reply." });
      try { await view.reply(id, input); return json(200, { ok: true }); }
      catch { return json(409, { error: "Request could not be answered. Refresh to check whether it is still pending." }); }
    }
    const allowed = create ? ["title"] : route === "comments" ? ["text"] : ["title", "description", "category", "source", "resultLinks", "status", "position"];
    if (!keys(input, allowed) || !Object.keys(input).length || (create && !text(input.title))
      || (route === "comments" && !text(input.text)) || input.status === "Running") return json(400, { error: "Invalid task fields." });
    try {
      await task({ action: create ? "add" : route === "comments" ? "comment" : "edit", ...(create ? {} : { id }), input }, { actor: "owner" });
      return json(200, { ok: true });
    } catch { return json(400, { error: "Could not save task. Check the fields and refresh before retrying." }); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/open/${entry}`,
    async stop() {
      if (stopping) return;
      stopping = true;
      const timeout = setTimeout(() => server.closeAllConnections(), 15_000);
      try { await new Promise((resolve) => server.close(resolve)); }
      finally { clearTimeout(timeout); }
    },
  };
}
