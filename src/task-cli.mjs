import { parseArgs } from "node:util";
import { requestTask, requestTaskView, requestTaskShare } from "./dispatch.mjs";

const help = `Usage: pipa task <command> [--json]
  add --title <text> [--description <text>] [--category <text>] [--source <text>] [--status Inbox|Ready] [--result-link <url> ...]
  list [--done [--limit <1-100>] [--offset <number>]]
  open
  share --public  (share the task watchtower; anyone with the URL can use its supported actions)
  show <id>
  edit <id> [--title <text>] [--description <text>] [--category <text>] [--source <text>] [--status <status>] [--position <number>] [--result-link <url> ... | --clear-result-links]
  claim [<id>|next]
  comment <id> --text <text>

Uses the running local Pipa Socket profile. The owner can optionally supply a
Pipa-issued run reference with --run-ref or PIPA_TASK_RUN_REF; a session ID
is not an authenticated run reference. Results are returned as JSON.
`;

const editable = ["title", "description", "category", "source", "result-link"];
const optionsByAction = {
  add: [...editable, "status"], list: ["done", "limit", "offset"], show: [], edit: [...editable, "status", "position", "clear-result-links"], claim: [], comment: ["text"],
};

function invalid(message) {
  // Do not echo arbitrary option values, including opaque run references.
  throw Object.assign(new Error(message), { code: "invalid_arguments" });
}

export async function taskCli(argv, io, openUrl) {
  const action = argv[0];
  if (!action || ["--help", "-h"].includes(action) || (argv.length === 2 && ["--help", "-h"].includes(argv[1]))) return io.output.write(help);
  if (action === "open") {
    if (argv.length !== 1) invalid("Usage: pipa task open");
    const { url } = await requestTaskView();
    // Never hand an arbitrary or externally supplied URL to a platform launcher.
    if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/open\/[0-9a-f]{64}$/u.test(url) || Number(new URL(url).port) > 65535) throw new Error("Invalid local task view URL.");
    try { await openUrl(url); }
    catch { io.output.write(`Could not open the browser. Open this private local link: ${url}\n`); return; }
    io.output.write("Opened the local task view.\n");
    return;
  }
  if (action === "share") {
    if (argv.length !== 2 || argv[1] !== "--public") invalid("Usage: pipa task share --public");
    return followTaskShare(io.output);
  }
  if (!Object.hasOwn(optionsByAction, action)) invalid("Unknown task command. See pipa task --help.");
  const fields = optionsByAction[action];
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), allowPositionals: true, options: {
      json: { type: "boolean" }, "run-ref": { type: "string" },
      ...Object.fromEntries(fields.map((key) => [key, { type: ["clear-result-links", "done"].includes(key) ? "boolean" : "string", ...(key === "result-link" ? { multiple: true } : {}) }])),
    } });
  } catch { invalid("Invalid task options. See pipa task --help."); }
  const { values, positionals } = parsed;
  const body = { action };
  if (action === "claim" && (positionals.length === 0 || (positionals.length === 1 && positionals[0] === "next"))) body.id = null;
  else if (["show", "edit", "claim", "comment"].includes(action)) {
    const id = Number(positionals[0]);
    if (positionals.length !== 1 || !/^\d+$/u.test(positionals[0]) || !Number.isSafeInteger(id) || id < 1) invalid("A positive task ID is required.");
    body.id = id;
  } else if (positionals.length) invalid("This task command does not accept an ID.");
  if (action === "list") {
    if (values.done) {
      body.action = "listDone";
      body.input = {};
      for (const key of ["limit", "offset"]) {
        if (values[key] === undefined) continue;
        const number = Number(values[key]);
        if (!/^\d+$/u.test(values[key]) || !Number.isSafeInteger(number) || (key === "limit" && (number < 1 || number > 100))) invalid("Invalid Done page.");
        body.input[key] = number;
      }
    } else if (values.limit !== undefined || values.offset !== undefined) invalid("Use --done with pagination.");
  } else if (fields.length) {
    const input = {};
    for (const field of fields) {
      if (values[field] === undefined) continue;
      if (field === "result-link") input.resultLinks = values[field];
      else if (field === "clear-result-links") {
        if (values["result-link"]) invalid("Use either --result-link or --clear-result-links.");
        input.resultLinks = [];
      } else if (field === "position") {
        const position = Number(values[field]);
        if (!/^\d+$/u.test(values[field]) || !Number.isSafeInteger(position) || position < 1) invalid("A positive Ready position is required.");
        input.position = position;
      } else input[field] = values[field];
    }
    if (action === "add" && !input.title?.trim()) invalid("--title is required.");
    if (action === "comment" && !input.text?.trim()) invalid("--text is required.");
    if (action === "edit" && !Object.keys(input).length) invalid("At least one edit field is required.");
    body.input = input;
  }
  if (values["run-ref"] === "") invalid("--run-ref cannot be empty.");
  const runRef = values["run-ref"] ?? process.env.PIPA_TASK_RUN_REF;
  if (runRef) body.runRef = runRef;
  const result = await requestTask(body);
  io.output.write(`${values.json ? JSON.stringify({ ok: true, result }) : JSON.stringify(result, null, 2)}\n`);
}

// Keep the private owner lease open for exactly the foreground command lifetime.
async function followTaskShare(output) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const response = await requestTaskShare(undefined, controller.signal);
    for await (const chunk of response) output.write(chunk);
  } catch {
    if (!controller.signal.aborted) throw new Error("Task sharing failed.");
  } finally {
    controller.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
