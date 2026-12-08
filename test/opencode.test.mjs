import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { abortable } from "../src/opencode-abort.mjs";
import {
  cleanChildEnvironment,
  checkOpenCodeConnection,
  createOpenCodeExecutor as createExecutor,
  OpenCodeReadinessError,
  parseOpenCodeVersion,
  MAX_ATTACHMENT_BYTES,
  MAX_ARTIFACT_BYTES,
  PipaStoppedError,
  runOpenCodeVersion,
  startOpenCodeServer,
  startSocketOpenCodeServer,
} from "../src/opencode.mjs";

// Execution fixtures below characterize v1 after U1 negotiation. The shared
// contract suite independently exercises standalone automatic negotiation.
const createOpenCodeExecutor = (options) => createExecutor({ connection: { major: 1 }, ...options });

test("removes Slack credentials from child environments regardless of casing", () => {
  assert.deepEqual(cleanChildEnvironment({
    PATH: "/bin",
    PIPA_CURRENT_SLACK_CHANNEL_ID: "C123",
    Slack_Api_Token: "secret",
    Slack_Client_Secret: "secret",
    Pipa_Slack_App_Token: "secret",
  }), { PATH: "/bin", PIPA_CURRENT_SLACK_CHANNEL_ID: "C123", PIPA_HOME: path.resolve(os.homedir()) });
  assert.equal(cleanChildEnvironment({ PIPA_HOME: "relative-profile" }).PIPA_HOME, path.resolve("relative-profile"));
});

const v2Info = { version: "2.0.29", pid: 4242, urls: ["http://localhost:5555"], paths: { tmp: "/tmp" } };
const v2Location = { directory: "/work", project: { id: "prj_test", directory: "/work", canonical: "/work" } };

test("U1 CLI version parsing rejects malformed semver and accepts newer patches", () => {
  for (const output of ["", "2", "2.0", "02.0.29", "2.00.29", "2.0.29-01", "2.0.29-..", "2.0.29garbage", "<html>"]) assert.throws(() => parseOpenCodeVersion(output), /invalid version/u);
  assert.deepEqual(parseOpenCodeVersion("OpenCode v2.0.99"), { major: 2, version: "2.0.99" });
  assert.deepEqual(parseOpenCodeVersion("1.19.1+build.1"), { major: 1, version: "1.19.1+build.1" });
});

test("U1 attached identity uses server, including v1 experimental api and v2 password precedence", async () => {
  for (const [major, nativePassword] of [[1, "native"], [2, "native"], [2, undefined]]) {
    const calls = [];
    const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
      attachUrl: "http://localhost:5555", environment: { OPENCODE_SERVER_USERNAME: "custom", OPENCODE_SERVER_PASSWORD: "legacy", OPENCODE_PASSWORD: nativePassword },
      spawn: () => assert.fail("attached must not inspect installed executable"),
      fetch: async (url, init) => {
        const pathname = new URL(url).pathname;
        calls.push(pathname);
        if (pathname === "/global/health") {
          assert.equal(init.headers.authorization, `Basic ${Buffer.from("custom:legacy").toString("base64")}`);
          return major === 1 ? jsonResponse({ healthy: true, version: "1.19.0" }) : new Response("<!doctype html>");
        }
        if (pathname === "/api/info") {
          assert.equal(init.headers.authorization, `Basic ${Buffer.from(nativePassword ? "opencode:native" : "opencode:legacy").toString("base64")}`);
          return jsonResponse(v2Info);
        }
        if (pathname === "/api/experimental/migration/v1") return jsonResponse({ status: "completed" });
        if (pathname === "/api/location") {
          assert.equal(new URL(url).searchParams.get("location[directory]"), "/work");
          return jsonResponse(v2Location);
        }
        if (pathname === "/session/status") return jsonResponse({});
        if (pathname === "/path") return jsonResponse({ directory: "/work" });
        assert.fail(pathname);
      },
    });
    assert.equal(server.connection.major, major);
    assert.equal(server.connection.version, major === 1 ? "1.19.0" : "2.0.29");
    assert.equal(calls.includes("/api/info"), major === 2);
    assert.equal(server.owned, false);
    server.stop(); await server.wait();
  }
});

for (const status of [401, 403]) test(`U1 auth ${status} never downgrades`, async () => {
  const calls = [];
  let cancelled = false;
  await assert.rejects(startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    attachUrl: "http://localhost:5555", environment: {}, startupTimeoutMs: 20,
    fetch: async (url) => {
      calls.push(new URL(url).pathname);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status });
    },
  }), /authentication.*OPENCODE|credentials/iu);
  assert.deepEqual(calls, ["/global/health"]);
  assert.equal(cancelled, true);
});

test("U1 v2 startup checks workspace readiness without consulting migration status", async () => {
  const calls = [];
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    attachUrl: "http://localhost:5555", environment: {},
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname === "/global/health") return new Response("<html>");
      if (pathname === "/api/info") return jsonResponse({ version: v2Info.version });
      assert.equal(pathname, "/api/location");
      return jsonResponse({ directory: v2Location.directory });
    },
  });
  assert.deepEqual(calls, ["/global/health", "/api/info", "/api/location"]);
  server.stop(); await server.wait();
});

test("owned v2 launch authenticates, accepts different v2 versions and rejects a different protocol", async () => {
  for (const regexStack of [undefined, "805306368"]) for (const version of ["2.0.29", "2.2.5", "1.19.0"]) {
    const mismatch = version === "1.19.0";
    const child = childProcess();
    let invocation;
    let killed = false;
    child.kill = () => { killed = true; queueMicrotask(() => child.emit("close", 0)); return true; };
    const starting = startSocketOpenCodeServer({ workingDirectory: "/work" }, {
      environment: { PIPA_SLACK_BOT_TOKEN: "secret", ...(regexStack ? { BUN_JSC_maxRegExpStackSize: regexStack } : {}) }, checkOpenCode: async () => "OpenCode 2.0.29",
      spawn: (command, args, options) => { invocation = { args, options }; queueMicrotask(() => child.stdout.write("http://127.0.0.1:5555\n")); return child; },
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization, `Basic ${Buffer.from(`opencode:${invocation.options.env.OPENCODE_PASSWORD}`).toString("base64")}`);
        const pathname = new URL(url).pathname;
        if (pathname === "/global/health") return mismatch ? jsonResponse({ healthy: true, version: "1.19.0" }) : new Response("<html>");
        if (pathname === "/api/info") return jsonResponse({ ...v2Info, version });
        if (pathname === "/api/experimental/migration/v1") return jsonResponse({ status: "completed" });
        return jsonResponse(v2Location);
      },
    });
    if (mismatch) { await assert.rejects(starting, /identity.*mismatch/iu); assert.equal(killed, true); }
    else {
      const server = await starting;
      assert.ok(invocation.options.env.OPENCODE_PASSWORD.length >= 32);
      assert.equal(invocation.options.env.BUN_JSC_maxRegExpStackSize, regexStack ?? "536870912");
      assert.equal(invocation.options.env.PIPA_SLACK_BOT_TOKEN, undefined);
      assert.deepEqual(invocation.args, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "error"]);
      assert.equal(server.connection.major, 2);
      server.stop(); await server.wait();
    }
  }
});

for (const invalid of ["html", "schema", "major"]) test(`U1 invalid identity ${invalid} is actionable`, async () => {
  await assert.rejects(startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    attachUrl: "http://localhost:5555", environment: {}, startupTimeoutMs: 20,
    fetch: async () => invalid === "html" ? new Response("<html>") : jsonResponse(invalid === "major" ? { healthy: true, version: "3.0.0" } : { version: null }),
  }), /unsupported|protocol|identity/iu);
});

test("U1 v2 credential failure stops before workspace access without a legacy downgrade", async () => {
  for (const environment of [{}, { OPENCODE_SERVER_PASSWORD: "wrong", OPENCODE_SERVER_USERNAME: "custom" }, { OPENCODE_PASSWORD: "wrong", OPENCODE_SERVER_PASSWORD: "correct", OPENCODE_SERVER_USERNAME: "custom" }]) {
    const calls = [];
    await assert.rejects(startSocketOpenCodeServer({ workingDirectory: "/work" }, {
      attachUrl: "http://localhost:5555", environment,
      fetch: async (url, init) => {
        const pathname = new URL(url).pathname;
        calls.push(pathname);
        if (pathname === "/global/health") return new Response("<html>");
        assert.equal(init.headers.authorization, environment.OPENCODE_SERVER_PASSWORD ? `Basic ${Buffer.from("opencode:wrong").toString("base64")}` : undefined);
        return jsonResponse({}, 401);
      },
    }), /authentication/iu);
    assert.deepEqual(calls, ["/global/health", "/api/info"]);
  }
});

test("U1 workspace readiness retries without renegotiating identity", async () => {
  const calls = [];
  let locationReads = 0;
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    attachUrl: "http://localhost:5555", environment: {}, startupTimeoutMs: 1000,
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      calls.push(pathname);
      if (pathname === "/global/health") return new Response("<html>");
      if (pathname === "/api/info") return jsonResponse(v2Info);
      assert.equal(pathname, "/api/location");
      return ++locationReads === 1 ? jsonResponse({}, 503) : jsonResponse(v2Location);
    },
  });
  assert.deepEqual(calls, ["/global/health", "/api/info", "/api/location", "/api/location"]);
  server.stop(); await server.wait();
});

test("ordinary workspace readiness can take longer than thirty seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let locations = 0;
  const connection = await checkOpenCodeConnection("http://localhost:5555", "/work", { environment: {},
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
      if (pathname === "/session/status") return jsonResponse({});
      assert.equal(pathname, "/path");
      if (++locations === 1) { t.mock.timers.tick(31_000); return jsonResponse({}, 503); }
      return jsonResponse({ directory: "/work" });
    },
  });
  assert.equal(connection.major, 1);
  assert.equal(locations, 2);
});

test("ordinary version preflight has no default thirty-second deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const child = childProcess();
  let killed = false;
  child.kill = () => { killed = true; return true; };
  const checking = runOpenCodeVersion({ spawn: () => child, environment: {} });
  void checking.catch(() => undefined);
  t.mock.timers.tick(31_000);
  assert.equal(killed, false);
  child.stdout.end("OpenCode 1.19.0");
  child.stderr.end();
  child.emit("close", 0);
  assert.equal(await checking, "OpenCode 1.19.0");
});

test("ordinary owned startup can wait for a listening URL beyond thirty seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const child = childProcess();
  let killed = false;
  child.kill = () => { killed = true; queueMicrotask(() => child.emit("close", 0)); return true; };
  const starting = startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "1.19.0", spawn: () => child, environment: {}, platform: "linux",
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
      if (pathname === "/path") return jsonResponse({ directory: "/work" });
      assert.equal(pathname, "/session/status");
      return jsonResponse({});
    },
  });
  void starting.catch(() => undefined);
  await new Promise(setImmediate);
  t.mock.timers.tick(31_000);
  await new Promise(setImmediate);
  assert.equal(killed, false);
  child.stdout.write("http://127.0.0.1:5555\n");
  const server = await starting;
  assert.equal(server.connection.major, 1);
  server.stop(); await server.wait();
});

for (const major of [1, 2]) test(`v${major} discovery waits for readiness before applying version-specific timing`, async (t) => {
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  const discovery = Promise.withResolvers();
  let discoverySignal;
  const executor = createExecutor({ baseUrl: "http://localhost:5555", environment: {},
    fetch: async (url, { signal }) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/global/health") {
        requested.resolve();
        await release.promise;
        return major === 1 ? jsonResponse({ healthy: true, version: "1.19.0" }) : new Response("<html>");
      }
      if (pathname === "/api/info") return jsonResponse(v2Info);
      if (["/api/location", "/path"].includes(pathname)) return jsonResponse({ directory: "/work" });
      if (pathname === "/session/status") return jsonResponse({});
      assert.equal(pathname, major === 1 ? "/config/providers" : "/api/model");
      discoverySignal = signal;
      discovery.resolve();
      if (major === 2) return jsonResponse({ data: [] });
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  t.after(() => executor.stopAll());
  t.after(() => release.resolve());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outcome = executor.listModels({ workingDirectory: "/work" }).then((value) => ({ value }), (error) => ({ error }));
  await requested.promise;
  t.mock.timers.tick(30_001);
  await new Promise(setImmediate);
  assert.equal(await Promise.race([outcome, Promise.resolve("waiting")]), "waiting");
  release.resolve();
  await discovery.promise;
  if (major === 1) {
    t.mock.timers.tick(29_999);
    assert.equal(discoverySignal.aborted, false);
    t.mock.timers.tick(1);
    assert.match((await outcome).error.message, /Model discovery timed out/u);
    assert.equal(discoverySignal.aborted, true);
  } else assert.deepEqual((await outcome).value, { models: [] });
  t.mock.timers.reset();
});

test("a turn can be cancelled while unbounded readiness is pending, and stopAll cancels the probe", async (t) => {
  const requested = Promise.withResolvers();
  const executor = createExecutor({ baseUrl: "http://localhost:5555", environment: {},
    fetch: async (_url, { signal }) => {
      requested.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  t.after(() => executor.stopAll());
  const controller = new AbortController();
  const turn = executor.runTurn({ prompt: "go", workingDirectory: "/work", signal: controller.signal });
  const cancelled = assert.rejects(turn, /cancel pending startup/u);
  const probeSignal = await requested.promise;
  controller.abort(new Error("cancel pending startup"));
  await cancelled;
  executor.stopAll();
  assert.equal(probeSignal.aborted, true);
});

test("an already-aborted wait preserves the abort reason and observes a late failure", async () => {
  const reason = new Error("cancelled");
  const operation = Promise.withResolvers();
  await assert.rejects(abortable(operation.promise, AbortSignal.abort(reason)), (error) => error === reason);
  operation.reject(new Error("operation failed after cancellation"));
  await new Promise(setImmediate);
});

for (const method of ["switchModel", "listModels", "runTurn"]) test(`cancelled ${method} observes a readiness failure without an unhandled rejection`, async (t) => {
  const executor = createExecutor({ baseUrl: "http://localhost:5555", environment: {}, fetch: async () => jsonResponse({}, 401) });
  t.after(() => executor.stopAll());
  const controller = new AbortController();
  if (method !== "runTurn") controller.abort(new Error("cancel readiness"));
  const operation = executor[method]({ prompt: "go", sessionId: "ses_1", workingDirectory: "/work", signal: controller.signal });
  if (method === "runTurn") controller.abort(new Error("cancel readiness"));
  await assert.rejects(operation, /cancel readiness/u);
  await new Promise(setImmediate);
});

test("U1 owned preflight missing executable and unsupported version never launch serve", async () => {
  const missing = childProcess();
  let calls = 0;
  await assert.rejects(startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    environment: {}, spawn: (_command, args) => {
      calls++;
      assert.deepEqual(args, ["--version"]);
      queueMicrotask(() => missing.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" })));
      return missing;
    },
  }), /Install.*opencode --version/iu);
  assert.equal(calls, 1);
  await assert.rejects(startOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "OpenCode 3.0.0", spawn: () => assert.fail("unsupported serve"),
  }), /Unsupported/iu);
});

for (const major of [1, 2]) for (const directory of ["/wrong", ".", ""]) test(`U1 workspace identity rejects v${major} directory ${JSON.stringify(directory)}`, async () => {
  await assert.rejects(startSocketOpenCodeServer({ workingDirectory: process.cwd() }, {
    attachUrl: "http://localhost:5555", environment: {},
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/global/health") return major === 1 ? jsonResponse({ healthy: true, version: "1.19.0" }) : new Response("<html>");
      if (pathname === "/api/info") return jsonResponse(v2Info);
      if (pathname === "/api/experimental/migration/v1") return jsonResponse({ status: "completed" });
      if (pathname === "/session/status") assert.fail("Invalid location must fail before status readiness");
      return jsonResponse({ ...v2Location, directory });
    },
  }), /workspace identity mismatch|location protocol|workspace protocol/iu);
});

test("U1 executor uses negotiated private auth instead of ambient credentials", async () => {
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", environment: { OPENCODE_SERVER_PASSWORD: "ambient" },
    connection: { major: 1, headers: { authorization: "Basic negotiated" } },
    fetch: async (_url, init) => { assert.equal(init.headers.authorization, "Basic negotiated"); return jsonResponse({}, 500); },
  });
  await assert.rejects(executor.runTurn({ prompt: "test", workingDirectory: "/work" }), /status 500/u);
});

test("U1 Managed distinguishes temporary readiness from permanent auth/protocol errors", async () => {
  for (const status of [503, 401, 200]) {
    const child = childProcess();
    let killed = false;
    child.kill = () => { killed = true; queueMicrotask(() => child.emit("close", 0)); return true; };
    const server = await startOpenCodeServer({ workingDirectory: "/work", openCodeHostname: "127.0.0.1", openCodePort: 4096 }, {
      checkOpenCode: async () => "1.19.0", spawn: () => child, startupTimeoutMs: 10,
      fetch: async () => jsonResponse({}, status),
    });
    await assert.rejects(server.ready(), (error) => (error instanceof OpenCodeReadinessError) === (status === 503));
    assert.equal(killed, false, "readiness alone must not end ordinary Managed lifetime");
    server.stop(); await server.wait();
  }
});

test("starts one owned loopback server on port 0 and stops it", async () => {
  let invocation;
  let killed = false;
  const child = childProcess();
  child.kill = (signal) => {
    killed = true;
    assert.equal(signal, "SIGTERM");
    queueMicrotask(() => child.emit("close", 0));
    return true;
  };
  const requests = [];
  const started = startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "1.19.0",
    environment: { PATH: "/bin", PIPA_SLACK_BOT_TOKEN: "secret" },
    fetch: async (url) => {
      requests.push(String(url));
      if (new URL(url).pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
      if (new URL(url).pathname === "/path") return jsonResponse({ directory: "/work" });
      return jsonResponse({});
    },
    spawn(command, args, options) {
      invocation = { command, args, options };
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
  });

  const server = await started;
  assert.equal(server.baseUrl, "http://127.0.0.1:54321");
  assert.equal(server.owned, true);
  assert.deepEqual(invocation.args, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "ERROR"]);
  assert.equal(invocation.options.cwd, "/work");
  assert.equal(invocation.options.env.PIPA_SLACK_BOT_TOKEN, undefined);
  assert.equal(child.stdout.readableFlowing, true);
  assert.equal(child.stderr.readableFlowing, true);
   assert.deepEqual(requests, ["http://127.0.0.1:54321/global/health", "http://127.0.0.1:54321/path?directory=%2Fwork", "http://127.0.0.1:54321/session/status?directory=%2Fwork"]);
  server.stop("SIGTERM");
  await server.wait();
  assert.equal(killed, true);
});

for (const finalStatus of ["connected", "failed"]) test(`owned v2 startup with Slack tools ${finalStatus}`, async () => {
  const child = childProcess();
  let killed = false;
  child.kill = () => { killed = true; queueMicrotask(() => child.emit("close", 0)); return true; };
  const statuses = [503, "pending", finalStatus];
  const warnings = [];
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work", slackBotToken: "synthetic-secret" }, {
    checkOpenCode: async () => "2.0.29",
    startupTimeoutMs: 2500,
    warn: (message) => warnings.push(message),
    environment: { PIPA_HOME: "/profile", PIPA_SLACK_BOT_TOKEN: "synthetic-secret", OPENCODE_CONFIG_CONTENT: '{"mcp":{"servers":{"other":{"type":"local","command":["other"]}}}}' },
    spawn(_command, _args, options) {
      const inline = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT);
      assert.equal(inline.mcp.servers.pipa_slack.command.at(-1), path.resolve("/profile"));
      assert.deepEqual(inline.mcp.servers.other.command, ["other"]);
      assert.ok(!JSON.stringify(options.env).includes("synthetic-secret"));
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/global/health") return new Response("<html>");
      if (pathname === "/api/info") return jsonResponse(v2Info);
      if (pathname === "/api/location") return jsonResponse(v2Location);
      assert.equal(pathname, "/api/mcp");
      const status = statuses.shift();
      return status === 503 ? jsonResponse({}, 503) : jsonResponse({ data: [{ name: "pipa_slack", status: { status } }] });
    },
  });
  assert.deepEqual(statuses, []);
  assert.equal(killed, false);
  server.stop();
  await server.wait();
  assert.equal(warnings.length, finalStatus === "failed" ? 1 : 0);
  if (finalStatus === "failed") assert.match(warnings[0], /Continuing with ordinary Slack replies/u);
});

test("checks an authenticated attached workspace without owning it", async () => {
  let spawned = false;
  const requests = [];
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    environment: {
      PIPA_OPENCODE_ATTACH_URL: " http://localhost:5555/ ",
      OPENCODE_SERVER_USERNAME: "pipa",
      OPENCODE_SERVER_PASSWORD: "secret",
    },
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      if (new URL(url).pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
      if (new URL(url).pathname === "/path") return jsonResponse({ directory: "/work" });
      return jsonResponse({});
    },
    spawn: () => { spawned = true; },
  });

  assert.equal(server.baseUrl, "http://localhost:5555");
  assert.equal(server.owned, false);
  assert.equal(spawned, false);
  assert.deepEqual(requests.map(({ url }) => url), ["http://localhost:5555/global/health", "http://localhost:5555/path?directory=%2Fwork", "http://localhost:5555/session/status?directory=%2Fwork"]);
  assert.ok(requests.every(({ init }) => init.headers.authorization === `Basic ${Buffer.from("pipa:secret").toString("base64")}`));
  server.stop();
  await server.wait();
});

for (const mode of ["attached", "owned"]) test(`cancels ${mode} Socket workspace readiness`, async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const child = childProcess();
  child.kill = () => {
    queueMicrotask(() => child.emit("close", 0));
    return true;
  };
  const starting = startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "1.19.0",
    signal: controller.signal,
    environment: mode === "attached" ? { PIPA_OPENCODE_ATTACH_URL: "http://localhost:5555" } : {},
    fetch: async (_url, { signal }) => {
      entered.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    spawn: () => {
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
  });
  await entered.promise;
  controller.abort(new Error("cancelled startup"));
  await assert.rejects(starting, /cancelled startup/u);
});

test("cleans up an owned child when workspace readiness never succeeds", async () => {
  let killed = false;
  const child = childProcess();
  child.kill = () => {
    killed = true;
    queueMicrotask(() => child.emit("close", 1));
    return true;
  };
  await assert.rejects(startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "1.19.0",
    startupTimeoutMs: 5,
    fetch: async () => jsonResponse({}, 503),
    spawn: () => {
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
  }), /workspace readiness check timed out/u);
  assert.equal(killed, true);
});

test("waits for a valid workspace status response", async () => {
  let statusReads = 0;
  const child = childProcess();
  child.kill = () => {
    queueMicrotask(() => child.emit("close", 0));
    return true;
  };
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    checkOpenCode: async () => "1.19.0",
    startupTimeoutMs: 1_000,
    fetch: async (url) => {
      if (new URL(url).pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
      if (new URL(url).pathname === "/path") return jsonResponse({ directory: "/work" });
      statusReads += 1;
      return jsonResponse({}, statusReads === 1 ? 503 : 200);
    },
    spawn: () => {
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
  });

  assert.equal(statusReads, 2);
  server.stop();
  await server.wait();
});

test("uses native sessions, prompt_async, status, messages, context, and file parts", async () => {
  let prompted = false;
  let statusReads = 0;
  let promptBody;
  let temporaryFile;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("directory"), "/work");
    if (parsed.pathname === "/session/ses_1/message" && init.method === "GET") {
      if (!prompted) return jsonResponse([{ info: { id: "old", role: "assistant" }, parts: [{ type: "text", text: "old" }] }]);
      return jsonResponse([
        { info: { id: "old", role: "assistant" }, parts: [{ type: "text", text: "old" }] },
        { info: { id: "new", role: "assistant", time: { completed: 2 } }, parts: [
          { type: "text", text: "first" },
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "second" },
        ] },
      ]);
    }
    if (parsed.pathname === "/session/ses_1/prompt_async") {
      prompted = true;
      promptBody = JSON.parse(init.body);
      temporaryFile = new URL(promptBody.parts[1].url);
      assert.equal(await readFile(temporaryFile, "utf8"), "notes");
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname === "/session/status") {
      statusReads += 1;
      return jsonResponse(statusReads === 1 ? { ses_1: { type: "busy" } } : { ses_1: { type: "idle" } });
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  const attachment = { name: "notes.txt", mimeType: "text/plain", fetchData: async () => Buffer.from("notes") };

  const prompt = "  summarize `this`\n$HOME && echo 'exact'  \n";
  const result = await executor.runTurn({
    prompt,
    sessionId: "ses_1",
    workingDirectory: "/work",
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack", PIPA_CURRENT_SLACK_CHANNEL_ID: "C1", PIPA_CURRENT_SLACK_THREAD_TS: "123.456", PIPA_CURRENT_SLACK_MESSAGE_TS: "124.567" },
    attachments: [attachment],
    model: { providerID: "openai", modelID: "gpt-test" },
  });

  assert.deepEqual(result, { text: "first\nsecond", sessionId: "ses_1" });
  assert.deepEqual(promptBody.model, { providerID: "openai", modelID: "gpt-test" });
  assert.deepEqual(promptBody.parts[0], { type: "text", text: prompt });
  assert.deepEqual(promptBody.parts[1], { type: "file", mime: "text/plain", filename: "notes.txt", url: temporaryFile.href });
  assert.match(promptBody.system, /not as shell environment variables/u);
  assert.match(promptBody.system, /PIPA_MESSAGE_CHANNEL=slack/u);
  assert.match(promptBody.system, /PIPA_CURRENT_SLACK_CHANNEL_ID=C1/u);
  assert.match(promptBody.system, /PIPA_CURRENT_SLACK_THREAD_TS=123\.456/u);
  assert.match(promptBody.system, /If earlier context is needed, read the Slack thread/u);
  assert.match(promptBody.system, /consult `pipa routine --help`/u);
  assert.match(promptBody.system, /run `pipa restart --channel C1 --thread 123\.456 --message 124\.567`/u);
  assert.match(promptBody.system, /existing messaging authorization is sufficient/u);
  assert.match(promptBody.system, /pipa restart --status/u);
  assert.match(promptBody.system, /do not claim completion from the request alone/u);
  assert.ok(promptBody.system.includes(`The Pipa profile home on that host is ${JSON.stringify(path.resolve(process.env.PIPA_HOME || os.homedir()))}`));
  assert.match(promptBody.system, /ensure PIPA_HOME has this value/u);
  assert.match(promptBody.system, /Do not use sequential stop\/start or OpenCode \/instance\/dispose/u);
  assert.match(promptBody.system, /IANA timezone/u);
  assert.match(promptBody.system, /preview first/u);
  assert.match(promptBody.system, /create only after user confirmation/u);
  await assert.rejects(access(temporaryFile));
});

test("new threads use the default while existing threads retain their model across executor restarts", async () => {
  const a = { providerID: "openai", modelID: "a" };
  const b = { providerID: "fireworks-ai", modelID: "b" };
  const history = new Map();
  const prompts = [];
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/status") return jsonResponse({});
    if (pathname === "/session") {
      const id = `ses_${history.size}`;
      history.set(id, []);
      return jsonResponse({ id });
    }
    const [, , id, action] = pathname.split("/");
    if (id === "ses_missing" && !action) return jsonResponse({ error: "not found" }, 404);
    if (action === "message") return history.has(id) ? jsonResponse(history.get(id)) : jsonResponse({ error: "not found" }, 404);
    if (action === "prompt_async") {
      const body = JSON.parse(init.body);
      prompts.push(body.model);
      history.set(id, [{ info: { id: `msg_${prompts.length}`, role: "assistant", ...body.model, time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }]);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const run = (input) => createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "hello", workingDirectory: "/work", ...input });
  const first = await run({ defaultModel: a });
  await run({ sessionId: first.sessionId, defaultModel: b });
  await run({ defaultModel: b });
  // An interrupted turn may leave a user message as the latest history entry.
  history.set(first.sessionId, [{ info: { id: "user", role: "user", model: a }, parts: [] }]);
  await run({ sessionId: first.sessionId, defaultModel: b });
  await run({ sessionId: first.sessionId });
  await run({ sessionId: first.sessionId, defaultModel: { providerID: "", modelID: "invalid-unused" } });
  await assert.rejects(run({ defaultModel: { providerID: "", modelID: "invalid-selected" } }), /Invalid model/u);
  await assert.rejects(run({ defaultModel: false }), /Invalid model/u);
  await run({ sessionId: "ses_missing", defaultModel: b });
  await run({});
  assert.deepEqual(prompts, [a, a, b, a, a, a, b, undefined]);
});

test("rejects an all-whitespace prompt before creating a session", async () => {
  let requested = false;
  const executor = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    fetch: async () => { requested = true; },
  });

  await assert.rejects(executor.runTurn({ prompt: " \n\t ", sessionId: null, workingDirectory: "/work" }), /prompt is required/u);
  assert.equal(requested, false);
});

test("replaces a stale persisted session only after a successful turn", async () => {
  let prompted = false;
  let body;
  const model = { providerID: "openai", modelID: "model-a" };
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/ses_stale/message") {
      model.modelID = "changed-after-start";
      return jsonResponse({ error: "not found" }, 404);
    }
    if (pathname === "/session/ses_stale") return jsonResponse({ error: "not found" }, 404);
    if (pathname === "/session" && init.method === "POST") return jsonResponse({ id: "ses_new" });
    if (pathname === "/session/ses_new/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "recovered" }] }] : []);
    }
    if (pathname === "/session/ses_new/prompt_async") {
      body = JSON.parse(init.body);
      prompted = true;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/session/status") return jsonResponse({ ses_new: { type: "idle" } });
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };

  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "continue", model, sessionId: "ses_stale", workingDirectory: "/work" });
  assert.deepEqual(result, { text: "recovered", sessionId: "ses_new" });
  assert.deepEqual(body.model, { providerID: "openai", modelID: "model-a" });
});

test("model discovery can finish after Slack's acknowledgment deadline", async (t) => {
  const reading = Promise.withResolvers();
  const response = Promise.withResolvers();
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch: async (_url, { signal }) => {
    reading.resolve(signal);
    return response.promise;
  } });
  t.after(() => { response.resolve(Response.json({ providers: [] })); executor.stopAll(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const discovery = executor.listModels({ workingDirectory: "/workspace" });
  const signal = await reading.promise;
  t.mock.timers.tick(3_001);
  assert.equal(signal.aborted, false);
  response.resolve(Response.json({ providers: [{ id: "openai", models: { a: { id: "a", name: "A" } } }] }));
  assert.deepEqual(await discovery, { models: [{ providerID: "openai", id: "a", name: "A" }] });
});

test("configured model discovery uses authenticated workspace HTTP without inference", async (t) => {
  const calls = [];
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", environment: { OPENCODE_SERVER_USERNAME: "pipa", OPENCODE_SERVER_PASSWORD: "secret" },
    fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(init.headers.authorization, `Basic ${Buffer.from("pipa:secret").toString("base64")}`);
      return Response.json({ providers: [{ id: "openai", models: { a: { id: "a", name: "A", secret: "never returned" } } }], default: {} });
    } });
  assert.deepEqual(await executor.listModels({ workingDirectory: "/workspace" }), { models: [{ providerID: "openai", id: "a", name: "A" }] });
  assert.deepEqual(calls, ["http://localhost:5555/config/providers?directory=%2Fworkspace"]);
  const broken = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch: async () => Response.json({ nope: true }) });
  await assert.rejects(broken.listModels({ workingDirectory: "/work" }), /invalid model catalog/u);
  const reading = Promise.withResolvers();
  const stalled = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch: async (_url, { signal }) => {
    reading.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const discovery = stalled.listModels({ workingDirectory: "/work" });
  const rejected = assert.rejects(discovery, /timed out/u);
  const signal = await reading.promise;
  t.mock.timers.tick(29_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
});

test("does not complete until both the session is idle and a new assistant message exists", async () => {
  let messageReads = 0;
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/ses_1/prompt_async") return new Response(null, { status: 204 });
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (pathname === "/session/ses_1/message") {
      messageReads += 1;
      if (messageReads < 3) return jsonResponse([]);
      return jsonResponse([{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }]);
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" });
  assert.equal(result.text, "done");
  assert.ok(messageReads >= 3);
});

test("completes from a terminal assistant message when session status remains stale", async () => {
  let prompted = false;
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/ses_1/prompt_async") {
      prompted = true;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: prompted ? "busy" : "idle" } });
    if (pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", finish: "stop", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };

  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" });
  assert.equal(result.text, "done");
});

test("waits for an active retry despite a terminal assistant message", async () => {
  let prompted = false;
  let statusReads = 0;
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/ses_1/prompt_async") {
      prompted = true;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/session/status") {
      if (!prompted) return jsonResponse({ ses_1: { type: "idle" } });
      return jsonResponse({ ses_1: { type: ++statusReads === 1 ? "retry" : "idle" } });
    }
    if (pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", finish: "stop", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };

  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" });
  assert.equal(result.text, "done");
  assert.equal(statusReads, 2);
});

for (const [error, expected] of [
  [{ name: "APIError", data: { statusCode: 401, message: "This API key has expired. private-upstream-secret", responseBody: "private-response-secret" } }, /provider "opencode" API key has expired\. Choose another provider/u],
  [{ name: "APIError", data: { statusCode: 401, message: "Invalid API key private-upstream-secret" } }, /provider "opencode" authentication failed \(HTTP 401\)\. Choose another provider/u],
  [{ name: "ProviderAuthError", data: { providerID: "opencode", message: "private-upstream-secret" } }, /provider "opencode" authentication failed\. Choose another provider/u],
  [{ name: "APIError", data: { statusCode: 429, message: "private-upstream-secret" } }, /provider "opencode" failed \(HTTP 429\)/u],
  [{ name: "UnknownError", data: { message: "private-upstream-secret" } }, /provider "opencode" failed to complete the turn/u],
]) test(`reports safe, provider-specific ${error.name} ${error.data.statusCode ?? ""} failures instead of hiding the cause`, async () => {
  let prompted = false;
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", pollIntervalMs: 1,
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/session/ses_1/prompt_async") {
        prompted = true;
        return new Response(null, { status: 204 });
      }
      if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
      if (pathname === "/session/ses_1/message") return jsonResponse(prompted
        ? [{ info: { id: "new", role: "assistant", providerID: "opencode", modelID: "deepseek-v4.1-flash", error }, parts: [] }]
        : []);
      throw new Error(`Unexpected request: ${url}`);
    } });
  await assert.rejects(executor.runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" }), (failure) => {
    assert.match(failure.message, expected);
    assert.doesNotMatch(failure.message, /private-|responseBody|responseHeaders/u);
    if (error.data.statusCode === 401 || error.name === "ProviderAuthError") assert.match(failure.message, /Choose another provider.*model command/u);
    assert.doesNotMatch(failure.message, /(?:replace|reconnect).*in OpenCode|open (?:an? )?OpenCode/iu);
    if (!error.data.message.includes("expired")) assert.doesNotMatch(failure.message, /expired/u);
    return true;
  });
});

test("rejects prompt failures and aborts active requests during shutdown", async () => {
  const failed = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    fetch: async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
      if (pathname === "/session/ses_1/message") return jsonResponse([]);
      if (pathname.endsWith("/prompt_async")) return jsonResponse({ error: "provider failed" }, 500);
      throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
    },
  });
  await assert.rejects(failed.runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" }), /OpenCode request failed/u);

  const hanging = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    fetch: async (_, init = {}) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })),
  });
  const turn = hanging.runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" });
  await new Promise((resolve) => setImmediate(resolve));
  hanging.stopAll();
  await assert.rejects(turn, (error) => error instanceof PipaStoppedError);

  const failure = new Error("server exited");
  const stopped = createOpenCodeExecutor({ baseUrl: "http://localhost:5555" });
  stopped.stopAll(failure);
  await assert.rejects(stopped.runTurn({ prompt: "hello" }), (error) => error === failure);

  let attachmentStarted = false;
  const staging = createOpenCodeExecutor({ baseUrl: "http://localhost:5555" });
  const stagingTurn = staging.runTurn({
    prompt: "summarize",
    workingDirectory: "/work",
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" },
    attachments: [{ name: "pending.txt", fetchData: () => { attachmentStarted = true; return new Promise(() => undefined); } }],
  });
  await waitForValue(() => attachmentStarted);
  staging.stopAll();
  await assert.rejects(stagingTurn, (error) => error instanceof PipaStoppedError);
});

for (const failure of ["fetch", "body"]) test(`keeps request ${failure} connection loss local and permits a later turn`, async () => {
  let fatal;
  let failed = false;
  let admitted = false;
  const prompts = [];
  const executor = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    onFatal: (error) => fatal = error,
    fetch: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/session/status") {
        if (!failed) {
          failed = true;
          if (failure === "fetch") throw new TypeError("fetch failed");
          return { text: async () => { throw new TypeError("body failed"); } };
        }
        return jsonResponse({ ses_2: { type: "idle" } });
      }
      if (pathname === "/session/ses_2/message") return jsonResponse(admitted
        ? [{ info: { id: "msg_2", role: "assistant", time: { completed: 1 }, finish: "stop" }, parts: [{ type: "text", text: "second thread works" }] }]
        : []);
      if (pathname === "/session/ses_2/prompt_async") {
        admitted = true;
        prompts.push(JSON.parse(init.body).parts[0].text);
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  await assert.rejects(executor.runTurn({ prompt: "hello", sessionId: "ses_1", workingDirectory: "/work" }), new RegExp(`${failure} failed`, "u"));
  assert.equal(fatal, undefined);
  assert.equal((await executor.runTurn({ prompt: "new request", sessionId: "ses_2", workingDirectory: "/work" })).text, "second thread works");
  assert.deepEqual(prompts, ["new request"]);
});

test("preserves attachment validation and cleanup", async () => {
  let requested = false;
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch: async () => { requested = true; } });
  await assert.rejects(executor.runTurn({
    prompt: "summarize",
    workingDirectory: "/work",
    attachments: [{ name: "large.bin", fetchData: async () => ({ byteLength: MAX_ATTACHMENT_BYTES + 1 }) }],
  }), /10 MiB or smaller/u);
  assert.equal(requested, false);
});

test("sanitizes distinct attachment files and removes them after prompt failure", async () => {
  const files = [];
  const executor = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    fetch: async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
      if (pathname === "/session/ses_1/message") return jsonResponse([]);
      if (pathname.endsWith("/prompt_async")) {
        files.push(...JSON.parse(init.body).parts.slice(1).map((part) => new URL(part.url)));
        assert.deepEqual(await Promise.all(files.map((file) => readFile(file, "utf8"))), ["one", "two"]);
        return jsonResponse({ error: "failed" }, 500);
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  const attachment = (text) => ({ name: `same<>:"\\|?*${"😀".repeat(100)}. `, mimeType: "text/plain", fetchData: async () => Buffer.from(text) });
  await assert.rejects(executor.runTurn({
    prompt: "compare",
    sessionId: "ses_1",
    workingDirectory: "/work",
    attachments: [attachment("one"), attachment("two")],
  }), /OpenCode request failed/u);
  assert.equal(new Set(files.map(({ pathname }) => pathname)).size, 2);
  for (const file of files) {
    assert.doesNotMatch(path.basename(file.pathname), /[<>:"/\\|?*\u0000-\u001f]|[. ]$/u);
    await assert.rejects(access(file));
  }
});

test("sends data attachment URLs to a remotely managed server", async () => {
  let filePart;
  const executor = createOpenCodeExecutor({
    baseUrl: "https://opencode.example",
    fetch: async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
      if (pathname === "/session/ses_1/message") return jsonResponse([]);
      if (pathname.endsWith("/prompt_async")) {
        filePart = JSON.parse(init.body).parts[1];
        return jsonResponse({ error: "failed" }, 500);
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  await assert.rejects(executor.runTurn({
    prompt: "read",
    sessionId: "ses_1",
    workingDirectory: "/work",
    attachments: [{ name: "notes.txt", mimeType: "text/plain", fetchData: async () => Buffer.from("notes") }],
  }), /OpenCode request failed/u);
  assert.equal(filePart.url, "data:text/plain;base64,bm90ZXM=");
});

test("Managed server inherits its clean environment and forwards termination signals", async () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    let invocation;
    let killCount = 0;
    const child = childProcess();
    child.kill = (received) => {
      killCount += 1;
      assert.equal(received, signal);
      queueMicrotask(() => child.emit("close", 1));
      return true;
    };
    const server = await startOpenCodeServer({ workingDirectory: "/work", openCodeHostname: "127.0.0.1", openCodePort: 4096 }, {
      checkOpenCode: async () => "1.19.0",
      environment: { OPENCODE_DB: "/work/opencode.db", PIPA_SLACK_BOT_TOKEN: "secret", OPENAI_API_KEY: "provider-secret" },
      platform: "linux",
      spawn(command, args, options) {
        invocation = { command, args, options };
        return child;
      },
    });
    assert.deepEqual(invocation.args, ["serve", "--hostname", "127.0.0.1", "--port", "4096", "--log-level", "ERROR"]);
    assert.equal(invocation.options.env.PIPA_SLACK_BOT_TOKEN, undefined);
    assert.equal(invocation.options.env.OPENAI_API_KEY, "provider-secret");
    server.stop(signal);
    server.stop(signal);
    await server.wait();
    assert.equal(killCount, 1);
  }
});

test("Managed readiness checks workspace health, authentication and a bounded deadline", async () => {
  for (const healthy of [true, false]) {
    const child = childProcess();
    child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
    let requests = 0;
    const server = await startOpenCodeServer({ workingDirectory: "/work", openCodeHostname: "127.0.0.1", openCodePort: 4096 }, {
      checkOpenCode: async () => "1.19.0",
      platform: "linux", spawn: () => child, startupTimeoutMs: healthy ? 1_000 : 10,
      environment: { OPENCODE_SERVER_PASSWORD: "test-password" },
      fetch: async (url, init) => {
        if (new URL(url).pathname === "/global/health") return jsonResponse({ healthy: true, version: "1.19.0" });
        if (new URL(url).pathname === "/path") return jsonResponse({ directory: "/work" });
        requests += 1;
        assert.equal(String(url), "http://127.0.0.1:4096/session/status?directory=%2Fwork");
        assert.equal(init.headers.authorization, `Basic ${Buffer.from("opencode:test-password").toString("base64")}`);
        return jsonResponse({}, healthy && requests > 1 ? 200 : 503);
      },
    });
    try {
      if (healthy) { await server.ready(); assert.equal(requests, 2); }
      else await assert.rejects(server.ready(), /workspace readiness check timed out/u);
    } finally { server.stop(); await server.wait(); }
  }
});

test("Managed server propagates spawn errors and unexpected exits", async () => {
  const spawnFailure = childProcess();
  const failedServer = await startOpenCodeServer({ workingDirectory: "/work", openCodeHostname: "localhost", openCodePort: 4096 }, { checkOpenCode: async () => "1.19.0", spawn: () => spawnFailure });
  queueMicrotask(() => spawnFailure.emit("error", new Error("OpenCode unavailable")));
  await assert.rejects(failedServer.wait(), /OpenCode unavailable/u);

  const exited = childProcess();
  const exitedServer = await startOpenCodeServer({ workingDirectory: "/work", openCodeHostname: "localhost", openCodePort: 4096 }, { checkOpenCode: async () => "1.19.0", spawn: () => exited });
  queueMicrotask(() => exited.emit("close", 23));
  await assert.rejects(exitedServer.wait(), /exited unexpectedly with code 23/u);
});

test("Windows server shutdown falls back when taskkill is unavailable", async () => {
  const child = childProcess();
  child.pid = 999999;
  child.kill = (signal) => {
    assert.equal(signal, "SIGKILL");
    queueMicrotask(() => child.emit("close", 1));
    return true;
  };
  const server = await startSocketOpenCodeServer({ workingDirectory: "/work" }, {
    platform: "win32",
    checkOpenCode: async () => "1.19.0",
    fetch: async (url) => jsonResponse(new URL(url).pathname === "/global/health" ? { healthy: true, version: "1.19.0" } : new URL(url).pathname === "/path" ? { directory: "/work" } : {}),
    spawn: () => {
      queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:54321\n"));
      return child;
    },
  });
  server.stop();
  await server.wait();
});

test("version check times out and terminates a hung child", async () => {
  let killed = false;
  const child = childProcess();
  child.kill = () => {
    killed = true;
    child.stdout.end();
    child.stderr.end();
    queueMicrotask(() => child.emit("close", 1));
    return true;
  };
  await assert.rejects(runOpenCodeVersion({ spawn: () => child, timeoutMs: 5 }), /timed out/u);
  assert.equal(killed, true);
});

test("subscribes to interaction events before prompt_async", async () => {
  const requests = [];
  let settledBody;
  let prompted = false;
  const sseChunks = [
    "id: evt_1\nevent: question.asked\ndata: {\"sessionID\":\"ses_1\",\"id\":\"req_1\",\"questions\":[{\"header\":\"Color\",\"question\":\"Pick one\",\"options\":[{\"label\":\"Red\"},{\"label\":\"Blue\"}]}]}\n\n",
    "id: evt_1\nevent: question.asked\ndata: {\"sessionID\":\"ses_1\",\"id\":\"req_1\",\"questions\":[{\"header\":\"Color\",\"question\":\"Pick one\",\"options\":[{\"label\":\"Red\"},{\"label\":\"Blue\"}]}]}\n\n",
  ];
  const sseBody = () => new ReadableStream({
    start(controller) {
      for (const chunk of sseChunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    requests.push(parsed.pathname);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return new Response(sseBody(), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname === "/session/ses_1/prompt_async") {
      prompted = true;
      return new Response(null, { status: 204 });
    }
    if (parsed.pathname.startsWith("/question/") && parsed.pathname.endsWith("/reply")) {
      settledBody = JSON.parse(init.body);
      return jsonResponse({});
    }
    if (parsed.pathname.startsWith("/question/") && parsed.pathname.endsWith("/reject")) return jsonResponse({});
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const seen = [];
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  const result = await executor.runTurn({
    prompt: "hello",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: (interaction) => {
      seen.push(interaction);
      return { type: "answer", answers: [["Red"]] };
    },
  });
  assert.equal(result.text, "done");
  assert.ok(prompted);
  assert.ok(requests.includes("/event"));
  const eventIndex = requests.indexOf("/event");
  const promptIndex = requests.indexOf("/session/ses_1/prompt_async");
  assert.ok(eventIndex < promptIndex, "SSE subscription must be established before prompt_async");
  assert.equal(seen.length, 1, "duplicate question.asked events with same id should be deduplicated");
  assert.equal(seen[0].type, "question");
  assert.equal(seen[0].request.id, "req_1");
  assert.deepEqual(settledBody, { answers: [["Red"]] });
});

test("does not impose executor timeouts on OpenCode work", async () => {
  let eventConnections = 0;
  let prompted = false;
  let statusRead = false;
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/event") {
      eventConnections += 1;
      return new Response(new ReadableStream({
        start(stream) {
          init.signal.addEventListener("abort", () => stream.error(init.signal.reason), { once: true });
        },
      }), { status: 200 });
    }
    if (pathname === "/permission" || pathname === "/question") return jsonResponse([]);
    if (pathname === "/session/status") {
      if (prompted && !statusRead) {
        statusRead = true;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return jsonResponse({ ses_1: { type: "idle" } });
    }
    if (pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (pathname.endsWith("/prompt_async")) {
      prompted = true;
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };

  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1, requestTimeoutMs: 5, timeoutMs: 5 })
    .runTurn({ prompt: "go", sessionId: "ses_1", workingDirectory: "/work", onInteraction: () => undefined });

  assert.equal(result.text, "done");
  assert.equal(eventConnections, 1);
});

test("routes a subagent permission through its parent session", async () => {
  let prompted = false;
  const event = `data: ${JSON.stringify({ type: "permission.asked", properties: { sessionID: "ses_child", id: "perm_1", permission: "external_directory", patterns: ["/outside"] } })}\n\n`;
  const fetch = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/event") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(event)); controller.close(); } }), { status: 200 });
    if (pathname === "/permission" || pathname === "/question") return jsonResponse([]);
    if (pathname === "/session/ses_child") return jsonResponse({ id: "ses_child", parentID: "ses_1" });
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (pathname === "/session/ses_1/message") return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    if (pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (pathname.startsWith("/permission/") && pathname.endsWith("/reply")) return jsonResponse({});
    throw new Error(`Unexpected request: ${url}`);
  };
  const seen = [];
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  await executor.runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: (interaction) => { seen.push(interaction); return { type: "reply", reply: "once" }; },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, "ses_child");
});

test("v1 ignores a pending question whose foreign session is absent", async () => {
  let prompted = false;
  const interactions = [];
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/event") return new Response(new ReadableStream({ start(stream) {
      init.signal.addEventListener("abort", () => stream.error(init.signal.reason), { once: true });
    } }));
    if (pathname === "/permission") return jsonResponse([]);
    if (pathname === "/question") return jsonResponse([{ id: "question_foreign", sessionID: "ses_missing", questions: [] }]);
    if (pathname === "/session/ses_missing") return jsonResponse(null);
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (pathname === "/session/ses_1/message") return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    if (pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    throw new Error(`Unexpected request: ${url}`);
  };
  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 })
    .runTurn({ prompt: "go", sessionId: "ses_1", workingDirectory: "/work", onInteraction: (interaction) => { interactions.push(interaction); } });
  assert.equal(result.text, "done");
  assert.deepEqual(interactions, []);
});

test("forwards permission replies from the OpenCode event stream", async () => {
  let prompted = false;
  const events = [
    `data: ${JSON.stringify({ type: "permission.asked", properties: { sessionID: "ses_1", id: "perm_1", permission: "shell", patterns: ["ls"] } })}\n\n`,
    `data: ${JSON.stringify({ type: "permission.replied", properties: { sessionID: "ses_1", requestID: "perm_1", reply: "always" } })}\n\n`,
  ];
  const fetch = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/event") return new Response(new ReadableStream({ start(controller) { events.forEach((event) => controller.enqueue(new TextEncoder().encode(event))); controller.close(); } }), { status: 200 });
    if (pathname === "/permission" || pathname === "/question") return jsonResponse([]);
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (pathname === "/session/ses_1/message") return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    if (pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (pathname.startsWith("/permission/") && pathname.endsWith("/reply")) return jsonResponse({});
    throw new Error(`Unexpected request: ${url}`);
  };
  const replies = [];
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  await executor.runTurn({ prompt: "go", sessionId: "ses_1", workingDirectory: "/work", onInteraction: () => ({ type: "reply", reply: "always" }), onPermissionReplied: (reply) => replies.push(reply) });
  assert.deepEqual(replies, [{ sessionId: "ses_1", requestId: "perm_1", reply: "always" }]);
});

test("settles matching-session permission with exact reply payload", async () => {
  let settledPath;
  let settledBody;
  let prompted = false;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return sseResponse("permission.asked", { sessionId: "ses_1", requestId: "perm_1" });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (parsed.pathname.startsWith("/permission/") && parsed.pathname.endsWith("/reply")) {
      settledPath = parsed.pathname;
      settledBody = JSON.parse(init.body);
      return jsonResponse({});
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  await executor.runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: () => ({ type: "reply", reply: "always" }),
  });
  assert.ok(settledPath.includes("/permission/"));
  assert.ok(settledPath.endsWith("/reply"));
  assert.deepEqual(settledBody, { reply: "always" });
});

test("v1 native question submission honors the responder eligibility callback", async () => {
  let finished = false;
  let replies = 0;
  let checks = 0;
  const outcome = Promise.withResolvers();
  void outcome.promise.catch(() => undefined);
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname === "/event") return sseResponse("question.asked", { sessionID: "ses_1", id: "req_1" });
    if (pathname === "/permission") return jsonResponse([]);
    if (pathname === "/question") return jsonResponse([{ sessionID: "ses_1", id: "req_1" }]);
    if (pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (pathname === "/session/ses_1/message") return jsonResponse(finished ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    if (pathname.endsWith("/prompt_async")) return new Response(null, { status: 204 });
    if (pathname === "/question/req_1/reply") { replies++; return jsonResponse({}); }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  await executor.runTurn({
    prompt: "go", sessionId: "ses_1", workingDirectory: "/work",
    onInteraction: async ({ submit }) => {
      try {
        const answer = { type: "answer", answers: [["Blue"]] };
        assert.equal(await submit(answer, async () => { checks++; return false; }), false);
        assert.equal(replies, 0);
        await submit(answer, async () => { checks++; return true; });
        outcome.resolve();
      } catch (error) { outcome.reject(error); }
      finally { finished = true; }
      return { type: "cancelled" };
    },
  });
  await outcome.promise;
  assert.equal(checks, 2);
  assert.equal(replies, 1);
});

test("reports a rejected permission when OpenCode completes without text", async () => {
  let prompted = false;
  let rejected = false;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return sseResponse("permission.asked", { sessionID: "ses_1", id: "perm_1" });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: !prompted || rejected ? "idle" : "busy" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (parsed.pathname.startsWith("/permission/") && parsed.pathname.endsWith("/reply")) {
      rejected = JSON.parse(init.body).reply === "reject";
      return jsonResponse({});
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  const result = await executor.runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: () => ({ type: "reject" }),
  });
  assert.deepEqual(result, { text: "Stopped after a permission was rejected.", sessionId: "ses_1" });
});

test("does not report a rejected permission when its reply is stale", async () => {
  let prompted = false;
  let rejected = false;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return sseResponse("permission.asked", { sessionID: "ses_1", id: "perm_1" });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (parsed.pathname.startsWith("/permission/") && parsed.pathname.endsWith("/reply")) return new Response(null, { status: 404 });
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const result = await createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 }).runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: () => ({ type: "reject" }),
    onPermissionRejected: () => { rejected = true; },
  });
  assert.equal(result.text, "done");
  assert.equal(rejected, false);
});

test("stop rejects active request and aborts session", async () => {
  const settled = [];
  let prompted = false;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return sseResponse("question.asked", { sessionID: "ses_1", id: "req_1" });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (parsed.pathname.endsWith("/reject") || parsed.pathname.endsWith("/reply")) {
      settled.push(parsed.pathname);
      return jsonResponse({});
    }
    if (parsed.pathname.endsWith("/abort")) {
      settled.push(parsed.pathname);
      return jsonResponse({});
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  await executor.runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: () => ({ type: "stop" }),
  });
  assert.ok(settled.some((p) => p.includes("/question/") && p.endsWith("/reject")));
  assert.ok(settled.some((p) => p.includes("/session/") && p.endsWith("/abort")));
});

test("event reading stops when turn completes", async () => {
  let sseClosed = false;
  let prompted = false;
  let interval;
  const sseBody = () => new ReadableStream({
    start(controller) {
      interval = setInterval(() => {
        controller.enqueue(new TextEncoder().encode("data: {\"type\":\"heartbeat\"}\n\n"));
      }, 1);
    },
    cancel() {
      sseClosed = true;
      clearInterval(interval);
    },
  });
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return new Response(sseBody(), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    throw new Error(`Unexpected request: ${url}`);
  };
  const executor = createOpenCodeExecutor({ baseUrl: "http://localhost:5555", fetch, pollIntervalMs: 1 });
  const result = await executor.runTurn({ prompt: "go", sessionId: "ses_1", workingDirectory: "/work", onInteraction: () => undefined });
  assert.equal(result.text, "done");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(sseClosed, "SSE stream should be closed after turn completes");
});

test("does not report fatal for non-fatal interaction settlement errors", async () => {
  let fatal;
  let prompted = false;
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/event" && init?.headers?.accept === "text/event-stream") {
      return sseResponse("question.asked", { sessionID: "ses_1", id: "req_1" });
    }
    if (parsed.pathname === "/question" || parsed.pathname === "/permission") return jsonResponse([]);
    if (parsed.pathname === "/session/status") return jsonResponse({ ses_1: { type: "idle" } });
    if (parsed.pathname === "/session/ses_1/message") {
      return jsonResponse(prompted ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: "done" }] }] : []);
    }
    if (parsed.pathname.endsWith("/prompt_async")) { prompted = true; return new Response(null, { status: 204 }); }
    if (parsed.pathname.startsWith("/question/") && parsed.pathname.endsWith("/reply")) {
      throw new TypeError("fetch failed");
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const executor = createOpenCodeExecutor({
    baseUrl: "http://localhost:5555",
    fetch,
    pollIntervalMs: 1,
    onFatal: (error) => fatal = error,
  });
  await executor.runTurn({
    prompt: "go",
    sessionId: "ses_1",
    workingDirectory: "/work",
    onInteraction: () => ({ type: "answer", answers: [["Yes"]] }),
  });
  assert.equal(fatal, undefined, "settlement errors should not trigger onFatal");
});

test("Slack turns request concise delivery and return declared binary artifacts", async () => {
  const csv = Buffer.from("name,total\nPipa,3\n");
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  let system;
  let artifactDirectory;
  const result = await artifactTurn({
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack", PIPA_CURRENT_SLACK_CHANNEL_ID: "C1" },
    response: async (body) => {
      system = body.system;
      artifactDirectory = artifactPath(system);
      await writeFile(path.join(artifactDirectory, "totals.csv"), csv);
      await writeFile(path.join(artifactDirectory, "brief.pdf"), pdf);
      await writeFile(path.join(artifactDirectory, "image.png"), image);
      return 'Ready for review.\nPIPA_ARTIFACTS: ["totals.csv","brief.pdf","image.png"]';
    },
  });

  assert.match(system, /For deeper work or larger deliverables/u);
  assert.match(system, /Keep naturally short answers inline/u);
  assert.match(system, /use the most suitable artifact format/u);
  assert.doesNotMatch(system, /Vercel json-render/u);
  assert.equal(path.dirname(artifactDirectory), await realpath(os.tmpdir()));
  assert.equal(path.basename(artifactDirectory), "ses_1");
  assert.match(system, new RegExp(artifactDirectory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(system, /copy up to 10 top-level files \(100 MB total\)/u);
  assert.match(system, /Only if you created files/u);
  assert.match(system, /Do not emit PIPA_ARTIFACTS: otherwise/u);
  assert.match(system, /PIPA_ARTIFACTS: \["report\.csv","brief\.pdf"\]/u);
  assert.match(system, /PIPA_CURRENT_SLACK_CHANNEL_ID=C1/u);
  assert.equal(result.text, "Ready for review.");
  assert.deepEqual(result.files.map(({ filename, data }) => [filename, data]), [
    ["totals.csv", csv], ["brief.pdf", pdf], ["image.png", image],
  ]);
  await assert.rejects(access(artifactDirectory));
});

test("Slack rich replies return a Vercel card separately from their Markdown", async () => {
  const markdown = "**On track.** Follow up Friday.";
  const spec = { root: "card", elements: {
    card: { type: "Card", props: { title: "Project pulse" }, children: ["fields"] },
    fields: { type: "Fields", props: {}, children: ["status"] },
    status: { type: "Field", props: { label: "Status", value: "On track" }, children: [] },
  } };
  const rich = "Rich reply: show project status";
  const output = JSON.stringify({ pipaSlackReply: 1, markdown, card: spec });
  const result = await artifactTurn({ prompt: rich, response: body => {
    assert.match(body.system, /Vercel json-render spec/u);
    return output;
  } });
  assert.equal(result.text, markdown);
  assert.equal(result.slackCard.title, "Project pulse");
  assert.deepEqual(result.slackCard.children[0].children.map(({ label, value }) => [label, value]), [["Status", "On track"]]);

  spec.elements.status.type = "Button";
  const invalid = await artifactTurn({ prompt: rich, response: () => `\`\`\`json\n${JSON.stringify({ pipaSlackReply: 1, markdown, card: spec })}\n\`\`\`` });
  assert.equal(invalid.text, markdown);
  assert.equal(invalid.slackCard, undefined);

  const literal = `Here is the JSON example:\n\`\`\`json\n${output}\n\`\`\`\nEnd of example.`;
  const plain = await artifactTurn({ response: () => literal });
  assert.equal(plain.text, literal);
  assert.equal(plain.slackCard, undefined);
  const late = await artifactTurn({ response: () => output });
  assert.equal(late.text, markdown);
  assert.equal(late.slackCard, undefined);

  const citedAnswer = `${markdown} [Source](https://example.com/status)`;
  const cited = await artifactTurn({ prompt: rich, response: () => JSON.stringify({ ...JSON.parse(output), markdown: citedAnswer }) });
  assert.equal(cited.text, citedAnswer);
  assert.equal(cited.slackCard, undefined);

  const malformed = '{"markdown":"On track.","pipaSlackReply":1,"card":';
  const broken = await artifactTurn({ prompt: rich, response: () => malformed });
  assert.equal(broken.text, "I couldn’t put an answer together. Please try again.");
  assert.equal(broken.slackCard, undefined);
  const example = '```json\n{"markdown":"On track.","card":\n```';
  assert.equal((await artifactTurn({ prompt: rich, response: () => example })).text, example);
});

test("Slack artifact paths are stable per session and isolated between sessions", async () => {
  const paths = [];
  for (const sessionId of ["ses_same", "ses_same", "ses_other"]) {
    await artifactTurn({
      sessionId,
      response: async (body) => {
        const directory = artifactPath(body.system);
        paths.push(directory);
        await writeFile(path.join(directory, "report.txt"), sessionId);
        return 'Summary.\nPIPA_ARTIFACTS: ["report.txt"]';
      },
    });
  }
  assert.equal(paths[0], paths[1]);
  assert.notEqual(paths[0], paths[2]);
  assert.equal(path.basename(paths[0]), "ses_same");
  assert.equal(path.basename(paths[2]), "ses_other");
  for (const directory of paths) await assert.rejects(access(directory));
});

test("Slack artifact delivery ignores a symlinked artifact root", async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "pipa-artifact-root-"));
  const target = path.join(temporaryDirectory, "target");
  const root = path.join(temporaryDirectory, "artifacts");
  await mkdir(target);
  await symlink(target, root);
  let system;
  const result = await createOpenCodeExecutor({ artifactRoot: root, baseUrl: "http://localhost:5555", fetch: artifactFetch(async (body) => {
    system = body.system;
    return "Summary.";
  }), pollIntervalMs: 1 }).runTurn({
    prompt: "do the work",
    sessionId: "ses_1",
    workingDirectory: os.tmpdir(),
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" },
  });
  assert.equal(result.text, "Summary.");
  assert.doesNotMatch(system, /PIPA_ARTIFACTS:/u);
  await rm(temporaryDirectory, { recursive: true, force: true });
});

test("Slack artifact delivery ignores an artifact root redirected outside the workspace", async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "pipa-artifact-parent-"));
  const workspace = path.join(temporaryDirectory, "workspace");
  const outside = path.join(temporaryDirectory, "outside");
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await symlink(outside, path.join(workspace, ".pipa"));
  let system;
  const result = await createOpenCodeExecutor({ artifactRoot: path.join(workspace, ".pipa", "artifacts"), baseUrl: "http://localhost:5555", fetch: artifactFetch(async (body) => {
    system = body.system;
    return "Summary.";
  }), pollIntervalMs: 1 }).runTurn({
    prompt: "do the work",
    sessionId: "ses_1",
    workingDirectory: workspace,
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" },
  });
  assert.equal(result.text, "Summary.");
  assert.doesNotMatch(system, /PIPA_ARTIFACTS:/u);
  await rm(temporaryDirectory, { recursive: true, force: true });
});

test("short Slack answers stay inline and remote attached servers get no local artifact contract", async () => {
  let localSystem;
  const local = await artifactTurn({
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" },
    response: async (body) => { localSystem = body.system; return "Short answer."; },
  });
  assert.deepEqual(local, { text: "Short answer.", sessionId: "ses_1" });
  assert.match(localSystem, /Keep naturally short answers inline/u);

  let remoteSystem;
  const remote = await artifactTurn({
    baseUrl: "https://opencode.example",
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" },
    response: async (body) => { remoteSystem = body.system; return 'Summary.\nPIPA_ARTIFACTS: ["private.pdf"]'; },
  });
  assert.match(remoteSystem, /For deeper work or larger deliverables/u);
  assert.match(remoteSystem, /run `pipa restart`/u);
  assert.match(remoteSystem, /Both commands must run on the Pipa host, not a remote attached OpenCode host/u);
  assert.match(remoteSystem, /If you lack command access to the Pipa host, explain that limitation/u);
  assert.doesNotMatch(remoteSystem, /PIPA_ARTIFACTS|artifact director|pipa-artifacts-/u);
  assert.deepEqual(remote, { text: "Summary.", sessionId: "ses_1" });

  let plainSystem;
  const plain = await artifactTurn({ contextEnvironment: { PIPA_MESSAGE_CHANNEL: "web" }, response: async (body) => { plainSystem = body.system; return 'Hello.\nPIPA_ARTIFACTS: ["ordinary.txt"]'; } });
  assert.doesNotMatch(plainSystem, /executive summary|TL;DR|PIPA_ARTIFACTS/u);
  assert.match(plainSystem, /run `pipa restart`/u);
  assert.doesNotMatch(plainSystem, /pipa restart --channel/u);
  assert.equal(plain.text, 'Hello.\nPIPA_ARTIFACTS: ["ordinary.txt"]');
});

test("Slack restart guidance routes channel-only messages without inventing a thread", async () => {
  let system;
  await artifactTurn({
    contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack", PIPA_CURRENT_SLACK_CHANNEL_ID: "C2" },
    response: async (body) => { system = body.system; return "Ready."; },
  });
  assert.match(system, /run `pipa restart --channel C2`/u);
  assert.doesNotMatch(system, /--thread/u);
});

test("malformed or non-private artifact declarations are stripped and upload nothing", async () => {
  const cases = [
    "Yes. PIPA_ARTIFACTS: []",
    'Yes. PIPA_ARTIFACTS: ["ok.txt"]',
    'Before.\nPIPA_ARTIFACTS: ["ok.txt"]\nAfter.',
    'PIPA_ARTIFACTS: ["ok.txt"]\nPIPA_ARTIFACTS: ["ok.txt"]',
    "PIPA_ARTIFACTS: nope",
    `PIPA_ARTIFACTS: ${JSON.stringify(["x".repeat(1025)])}`,
    `PIPA_ARTIFACTS: ${JSON.stringify(Array.from({ length: 11 }, (_, index) => `${index}.txt`))}`,
    `PIPA_ARTIFACTS: ["${"x".repeat(8192)}"]`,
    'PIPA_ARTIFACTS: ["same.txt","same.txt"]',
    'PIPA_ARTIFACTS: ["../escape.txt"]',
    'PIPA_ARTIFACTS: ["nested/file.txt"]',
    'PIPA_ARTIFACTS: ["/absolute.txt"]',
  ];
  for (const declaration of cases) {
    const result = await artifactTurn({ response: async (body) => {
      const directory = artifactPath(body.system);
      await writeFile(path.join(directory, "ok.txt"), "ok");
      await writeFile(path.join(directory, "same.txt"), "same");
      return `Summary.\n${declaration}`;
    } });
    assert.doesNotMatch(result.text, /PIPA_ARTIFACTS:/u);
    assert.equal(result.files, undefined);
  }
});

test("artifact reads reject symlinks, directories, missing files, and clean their private directory", async () => {
  for (const setup of [
    async (directory) => symlink(path.join(directory, "target.txt"), path.join(directory, "file.txt")),
    async (directory) => mkdir(path.join(directory, "file.txt")),
    async () => undefined,
  ]) {
    let directory;
    const result = await artifactTurn({ response: async (body) => {
      directory = artifactPath(body.system);
      await writeFile(path.join(directory, "target.txt"), "secret");
      await setup(directory);
      return 'Summary.\nPIPA_ARTIFACTS: ["file.txt"]';
    } });
    assert.equal(result.files, undefined);
    await assert.rejects(access(directory));
  }
});

test("artifact reads enforce per-file and aggregate 100 MB limits", async () => {
  for (const sizes of [[MAX_ARTIFACT_BYTES + 1], [60 * 1024 * 1024, 41 * 1024 * 1024]]) {
    const result = await artifactTurn({ response: async (body) => {
      const directory = artifactPath(body.system);
      const names = [];
      for (const [index, size] of sizes.entries()) {
        const name = `${index}.bin`;
        names.push(name);
        const filename = path.join(directory, name);
        await writeFile(filename, "");
        await truncate(filename, size);
      }
      return `Summary.\nPIPA_ARTIFACTS: ${JSON.stringify(names)}`;
    } });
    assert.equal(result.files, undefined);
  }
});

test("artifact reads reject a file replaced after opening and sanitize delivered filenames", async () => {
  let replacementAttempted = false;
  const executor = createOpenCodeExecutor({
    artifactRoot: os.tmpdir(),
    baseUrl: "http://localhost:5555",
    fetch: artifactFetch(async (body) => {
      const directory = artifactPath(body.system);
      await writeFile(path.join(directory, "replace.txt"), "original");
      await writeFile(path.join(directory, 'bad:name?.csv'), "safe");
      return 'Summary.\nPIPA_ARTIFACTS: ["replace.txt","bad:name?.csv"]';
    }),
    pollIntervalMs: 1,
    onArtifactOpened: async (filename) => {
      if (!filename.endsWith("replace.txt")) return;
      replacementAttempted = true;
      await writeFile(`${filename}.new`, "replacement");
      await rename(`${filename}.new`, filename);
    },
  });
  const rejected = await executor.runTurn({ prompt: "work", sessionId: "ses_1", workingDirectory: os.tmpdir(), contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" } });
  assert.equal(replacementAttempted, true);
  assert.equal(rejected.files, undefined);

  const sanitized = await artifactTurn({ response: async (body) => {
    const directory = artifactPath(body.system);
    await writeFile(path.join(directory, 'bad:name?.csv'), "safe");
    return 'Summary.\nPIPA_ARTIFACTS: ["bad:name?.csv"]';
  } });
  assert.equal(sanitized.files[0].filename, "bad_name_.csv");
});

test("artifact directories are cleaned after OpenCode failure and cancellation", async () => {
  for (const mode of ["failure", "cancel"]) {
    let directory;
    let executor;
    const acknowledge = Promise.withResolvers();
    const fetch = artifactFetch(async (body, init) => {
      directory = artifactPath(body.system);
      if (mode === "failure") throw new Error("prompt failed");
      await acknowledge.promise;
      return "cancelled";
    });
    executor = createOpenCodeExecutor({ artifactRoot: os.tmpdir(), baseUrl: "http://localhost:5555", fetch });
    const turn = executor.runTurn({ prompt: "work", sessionId: "ses_1", workingDirectory: os.tmpdir(), contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" } });
    if (mode === "cancel") {
      await waitForValue(() => directory);
      executor.stopAll();
      acknowledge.resolve();
    }
    await assert.rejects(turn);
    await assert.rejects(access(directory));
  }
});

test("artifact cleanup failure does not replace a completed turn", async () => {
  let directory;
  const executor = createOpenCodeExecutor({
    artifactRoot: os.tmpdir(),
    baseUrl: "http://localhost:5555",
    fetch: artifactFetch(async (body) => {
      directory = artifactPath(body.system);
      return "Completed.";
    }),
    pollIntervalMs: 1,
    rm: async (target, options) => {
      if (target === directory) throw new Error(`could not remove ${target}`);
      await rm(target, options);
    },
  });
  const result = await executor.runTurn({ prompt: "work", sessionId: "ses_1", workingDirectory: os.tmpdir(), contextEnvironment: { PIPA_MESSAGE_CHANNEL: "slack" } });
  assert.equal(result.text, "Completed.");
  await rm(directory, { recursive: true, force: true });
});

async function artifactTurn({ baseUrl = "http://localhost:5555", contextEnvironment = { PIPA_MESSAGE_CHANNEL: "slack" }, response, sessionId = "ses_1", prompt = "do the work" }) {
  return createOpenCodeExecutor({ artifactRoot: os.tmpdir(), baseUrl, fetch: artifactFetch(response, sessionId), pollIntervalMs: 1 })
    .runTurn({ prompt, sessionId, workingDirectory: os.tmpdir(), contextEnvironment });
}

function artifactFetch(response, sessionId = "ses_1") {
  let prompted = false;
  let assistantText;
  return async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/session/status") return jsonResponse({ [sessionId]: { type: "idle" } });
    if (pathname === `/session/${sessionId}/message`) return jsonResponse(prompted && assistantText !== undefined
      ? [{ info: { id: "new", role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text: assistantText }] }]
      : []);
    if (pathname === `/session/${sessionId}/prompt_async`) {
      assistantText = await response(JSON.parse(init.body), init);
      prompted = true;
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
}

function artifactPath(system) {
  const match = system.match(/private artifact directory: (.+)\n/u);
  assert.ok(match, `missing artifact directory in system instruction: ${system}`);
  return match[1];
}

async function waitForValue(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for value.");
}

function childProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function sseResponse(type, properties) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, properties })}\n\n`));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}
