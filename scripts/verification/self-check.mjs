import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { access, readFile, rm } from "node:fs/promises";
import { createRuntimeFixture, waitFor, FIXTURE_TEARDOWN_TIMEOUT_MS } from "../../test/helpers/runtime-fixture.mjs";
import { assertTurnOutcome } from "../../test/helpers/opencode-contract.mjs";
import { assertPin, compatibilityExit, selectGate, recordCase, finishCell, unobservedPlatforms, CELL_WORKER_TIMEOUT_MS, PINS, MODES, BETA_PINS, BETA_CASE_IDS } from "../test-opencode-matrix.mjs";
import { waitForManagedReadiness, preserveStartupFailure, observeRuntimeReadiness, observeNativeAdmissions, assertRestartRoutineAdmission, releaseCases, runCell, protectedToolCommand, recordSharedCase } from "./opencode-release-cases.mjs";
import { checkOpenCodeConnection } from "../../src/opencode.mjs";
import { createWireFixture, loadWireFixture } from "../../test/helpers/opencode-contract.mjs";
import { createProvider } from "./opencode-provider.mjs";
import { command } from "../test-opencode-matrix.mjs";
import { fileURLToPath } from "node:url";
import { MIGRATION_TARGET_PIN, selectMigrationTarget } from "./opencode-migration.mjs";

const facade = { checkOpenCodeConnection };

test("fixture launches Node without injecting arguments or a spawn supervisor", async (t) => {
  const runtime = await createRuntimeFixture();
  t.after(() => runtime.teardown());
  const script = "process.stdout.write(JSON.stringify(process.execArgv))";
  assert.deepEqual(JSON.parse(await command(runtime, process.execPath, ["-e", script])), ["-e", script]);
});

test("fixture runs explicit resource shutdown before its direct-process fallback", async () => {
  const runtime = await createRuntimeFixture();
  let worker;
  runtime.defer(async () => {
    assert.equal(worker.child.exitCode, null);
    assert.equal(worker.child.signalCode, null);
    worker.child.kill("SIGTERM");
    await worker.exited;
  }, "explicit worker shutdown");
  worker = runtime.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  await runtime.teardown();
  assert.ok(worker.child.exitCode !== null || worker.child.signalCode !== null);
  await assert.rejects(access(runtime.root), { code: "ENOENT" });
});

test("timed-out native workers retain bounded progress diagnostics", async (t) => {
  const runtime = await createRuntimeFixture({ timeoutMs: 5000 });
  t.after(() => runtime.teardown());
  await assert.rejects(command(runtime, process.execPath, ["-e", "process.stderr.write('case-progress:synthetic-barrier'); setInterval(() => {}, 1000)"], { timeoutMs: 500 }), error => {
    assert.match(error.message, /timed out/u);
    assert.match(error.message, /case-progress:synthetic-barrier/u);
    return true;
  });
});

test("protected shell admission accepts only loopback bypasses without exposing environment values", () => {
  const sentinel = { PIPA_INTEGRATION_SENTINEL: "matrix-integration" };
  const marker = "SYNTHETIC_ENV_OK";
  assert.doesNotMatch(protectedToolCommand(marker), /[\r\n]/u, "cmd.exe must receive one physical command line");
  const probe = (env) => spawnSync(protectedToolCommand(marker), { shell: true, env, encoding: "utf8", timeout: 5000 });
  for (const env of [sentinel, ...["localhost", "127.0.0.1", "::1", "[::1]", "localhost,127.0.0.1,::1,[::1]", " localhost , 127.0.0.1 "].map(value => ({ ...sentinel, NO_PROXY: value, no_proxy: value }))]) {
    const result = probe(env);
    assert.equal(result.status, 0, "Loopback-only tool environment must be admitted");
    assert.equal(result.stdout, `${marker}\n`);
    assert.equal(result.stderr, "");
  }
  const rejected = [
    {}, { PIPA_INTEGRATION_SENTINEL: "mutated" },
    ...["NODE_OPTIONS", "HTTP_PROXY", "https_proxy", "ALL_PROXY", "CUSTOM_PROXY", "SLACK_BOT_TOKEN", "PIPA_SLACK_APP_SECRET", "PIPA_OPENCODE_ATTACH_URL"].map(key => ({ ...sentinel, [key]: key === "NODE_OPTIONS" ? "--no-warnings" : "synthetic-private-value" })),
    ...["NO_PROXY", "no_proxy"].flatMap(key => ["", " ", "*", "localhost,", ",127.0.0.1", "localhost,,::1", "localhost,example.com", "127.0.0.2", ".localhost", "localhost:80", "127.0.0.1/8"].map(value => ({ ...sentinel, [key]: value }))),
  ];
  for (const env of rejected) {
    const result = probe(env);
    assert.equal(result.status, 23, "Unsafe tool environment must be rejected");
    assert.equal(result.stdout, "", "Rejection must not print environment values");
    assert.equal(result.stderr, "");
  }
  // Windows child environments keep only the first lexicographically sorted key
  // for case-insensitive duplicates; the discarded value never reaches the tool.
  const collision = probe({ ...sentinel, NO_PROXY: "localhost", no_proxy: "*" });
  assert.equal(collision.status, process.platform === "win32" ? 0 : 23);
  assert.equal(collision.stdout, process.platform === "win32" ? `${marker}\n` : "");
  assert.equal(collision.stderr, "");
});

test("shared cell failure retains both diagnostics, blocks pending-work contamination, and still stops and cleans up", async () => {
  let server;
  const provider = await createProvider({ listen: async (listener) => {
    server = listener;
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  } });
  const cell = { cases: [] };
  let pending = false;
  let nextRan = false;
  let stopped = false;
  let cleaned = false;
  try {
    await recordSharedCase(cell.cases, { id: "questions-permissions-tools" }, async () => {
      pending = true;
      assert.equal((await fetch(`${provider.url}/unknown`)).status, 500);
      throw new Error("Observer timed out with work pending");
    }, provider);
    await recordSharedCase(cell.cases, { id: "artifact-bytes" }, async () => {
      nextRan = true;
      assert.equal(pending, false, "Artifact staging contaminated by pending work");
    }, provider);
    await recordSharedCase(cell.cases, { id: "stop-ownership" }, async () => { pending = false; stopped = true; }, provider);
  } finally {
    await finishCell(cell, { teardown: async () => {
      pending = false;
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      cleaned = true;
    } });
  }
  assert.deepEqual({ statuses: cell.cases.map(row => row.status), primary: cell.cases[0].observed.includes("Observer timed out with work pending"), provider: cell.cases[0].observed.includes("Unexpected provider method"), initiatingId: cell.cases[1].observed.includes("questions-permissions-tools"), nextRan, stopped, cleaned, pending, cleanup: cell.cleanup.status },
    { statuses: ["FAIL", "BLOCKED", "PASS"], primary: true, provider: true, initiatingId: true, nextRan: false, stopped: true, cleaned: true, pending: false, cleanup: "PASS" });
});

test("restarted native routine receipts reject trimmed/mutated prompt bytes and wrong attribution", async () => {
  const prompt = "  MATRIX_routine_nonce\nexact saved prompt  \n";
  for (const version of [1, 2]) {
    const admissions = [];
    const response = Response.json({}, { status: 202 });
    const observed = observeNativeAdmissions(async (request, init) => {
      assert.equal(await request.clone().text(), JSON.stringify(version === 1 ? { parts: [{ type: "text", text: prompt }] } : { text: prompt }));
      assert.equal(init, undefined);
      return response;
    }, admissions);
    const request = new Request(`http://127.0.0.1:4096/${version === 2 ? "api/" : ""}session/ses_routine/${version === 1 ? "prompt_async" : "prompt"}`, {
      method: "POST", headers: { authorization: "Basic private-marker" },
      body: JSON.stringify(version === 1 ? { parts: [{ type: "text", text: prompt }] } : { text: prompt }),
    });
    assert.equal(await observed(request), response, "Observer must return the real response unchanged");
    assert.doesNotMatch(JSON.stringify(admissions), /authorization|private-marker|127\.0\.0\.1/iu);
    const snapshot = { pid: 42, admissions };
    const expected = { pid: 42, prompt, marker: "MATRIX_routine_nonce", sessionId: "ses_routine" };
    assertRestartRoutineAdmission(snapshot, expected);
    for (const mutation of [prompt.trim(), prompt.replace("exact saved", "changed saved")]) {
      assert.throws(() => assertRestartRoutineAdmission({ ...snapshot, admissions: [{ ...admissions[0], prompt: mutation }] }, expected), /prompt/iu);
    }
    for (const mutate of [value => { value.pid = 99; }, value => { value.admissions[0].path = "/session/ses_other/prompt"; }, value => { value.admissions[0].status = 401; }, value => { value.admissions.push(value.admissions[0]); }]) {
      const changed = structuredClone(snapshot); mutate(changed);
      assert.throws(() => assertRestartRoutineAdmission(changed, expected));
    }
  }
});

test("wrong reported pin fails, including prefixed output", () => {
  assert.deepEqual(PINS, ["1.18.35", "1.19.0", "2.0.29", "2.2.5"]);
  assertPin("OpenCode 2.0.29", "2.0.29");
  assertPin("OpenCode 2.2.5", "2.2.5");
  assert.throws(() => assertPin("2.0.29", "2.2.5"));
  assert.throws(() => assertPin("2.2.5", "2.0.29"));
  assert.throws(() => assertPin("1.19.0", "1.18.35"));
  assert.throws(() => assertPin("2.0.29\n1.18.35", "2.0.29"));
});

test("migration selects exact 2.2.5 target without falling back to historical 2.0.29", async () => {
  assert.equal(MIGRATION_TARGET_PIN, "2.2.5");
  const manifest = JSON.parse(await readFile(new URL("../../test/fixtures/opencode-migration/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.targetPin, MIGRATION_TARGET_PIN);
  const binaries = Object.fromEntries(PINS.map((pin) => [pin, `/synthetic/${pin}/opencode`]));
  for (const sourcePin of ["1.18.35", "1.19.0"]) {
    assert.equal(selectMigrationTarget(binaries, sourcePin), "2.2.5");
    const withoutHistorical = { ...binaries };
    delete withoutHistorical["2.0.29"];
    assert.equal(selectMigrationTarget(withoutHistorical, sourcePin), "2.2.5");
    const withoutTarget = { ...binaries };
    delete withoutTarget["2.2.5"];
    assert.throws(() => selectMigrationTarget(withoutTarget, sourcePin), /target 2\.2\.5/u);
    const withoutSource = { ...binaries };
    delete withoutSource[sourcePin];
    assert.throws(() => selectMigrationTarget(withoutSource, sourcePin), /verified source/u);
  }
});

test("native readiness observer validates generation, auth and configured workspace without inspecting migration", async () => {
  const runtime = await createRuntimeFixture();
  try {
    for (const generation of ["v1", "v2"]) {
      const document = await loadWireFixture(generation, runtime);
      const wire = createWireFixture(document);
      const identityPath = generation === "v1" ? "/global/health" : "/api/info";
      const calls = [];
      const connection = await observeRuntimeReadiness({ facade, baseUrl: "http://127.0.0.1:4096", workingDirectory: runtime.workspace, environment: { OPENCODE_SERVER_PASSWORD: "synthetic" }, pin: document.version,
        fetch: (url, init) => {
          calls.push({ path: new URL(url).pathname, authenticated: Boolean(init.headers?.authorization) });
          if (!init.headers?.authorization) return Promise.resolve(Response.json({}, { status: 401 }));
          return wire.fetch(url, init);
        },
      });
      assert.equal(connection.major, generation === "v1" ? 1 : 2);
      assert.equal(connection.workingDirectory, runtime.workspace);
      assert.deepEqual(calls.at(-1), { path: identityPath, authenticated: false });
      assert.equal(calls.some(call => call.path === "/api/experimental/migration/v1"), false, "Runtime readiness must never inspect migration status");
    }
    const common = { facade, baseUrl: "http://127.0.0.1:4096", workingDirectory: runtime.workspace, environment: { OPENCODE_SERVER_PASSWORD: "synthetic" }, pin: "2.0.29", startupTimeoutMs: 20 };
    for (const defect of ["pin", "location", "unauthenticated", "HTML"]) {
      const calls = [];
      await assert.rejects(observeRuntimeReadiness({ ...common, fetch: async (url, init) => {
        const pathname = new URL(url).pathname;
        calls.push(pathname);
        assert.notEqual(pathname, "/api/experimental/migration/v1", "Unexpected runtime migration request");
        if (!init.headers?.authorization) return Response.json({}, { status: defect === "unauthenticated" ? 200 : 401 });
        if (pathname === "/global/health") return new Response("<html>");
        if (pathname === "/api/info") return defect === "HTML" ? new Response("<html>") : Response.json({ version: defect === "pin" ? "2.0.30" : "2.0.29", pid: 1, urls: [], paths: { tmp: runtime.temp } });
        return Response.json({ directory: defect === "location" ? runtime.home : runtime.workspace, project: { id: "prj_test", directory: runtime.workspace, canonical: runtime.workspace } });
      } }), defect === "pin" ? /exact pin/u : defect === "location" ? /workspace identity mismatch/u : defect === "unauthenticated" ? /require authentication/u : /identity protocol/u);
      assert.equal(calls.includes("/api/experimental/migration/v1"), false);
    }
  } finally { await runtime.teardown(); }
});

test("Managed startup reuses the first successful readiness connection", async () => {
  const connection = { major: 2, version: "2.2.5", headers: { authorization: "synthetic" } };
  let observations = 0;
  const result = await waitForManagedReadiness({ waitFor, exitCode: () => null, health: async () => {
    assert.equal(++observations, 1);
    return connection;
  } });
  assert.equal(result, connection);
  assert.equal(observations, 1);
});

test("Managed readiness failure reports only the last safe stage and survives fallback failure", async () => {
  let observations = 0;
  let evidence;
  const unsafe = "secret header /private/workspace";
  const timeout = new Error(unsafe);
  let primaryFailure;
  await assert.rejects(waitForManagedReadiness({
    waitFor: async (check, options) => {
      assert.equal(options.timeoutMs, 30_000);
      assert.equal(await check(), false);
      assert.equal(await check(), false);
      throw timeout;
    },
    exitCode: () => null,
    health: async (onStage) => {
      onStage(++observations === 1 ? "authenticated-workspace" : "authentication-required");
      throw new Error(unsafe);
    },
    onFailure: (value) => { evidence = value; },
  }), (error) => {
    primaryFailure = error;
    return error.cause === timeout;
  });
  assert.equal(evidence.stage, "authentication-required");
  assert.equal(evidence.category, "error");
  assert.ok(Number.isSafeInteger(evidence.elapsedMs) && evidence.elapsedMs >= 0);
  assert.ok(!JSON.stringify(evidence).includes(unsafe));
  const rows = [];
  const row = await recordCase(rows, releaseCases.find((item) => item.id === "startup-readiness"), () =>
    preserveStartupFailure(primaryFailure, async () => { throw new Error("fallback: " + unsafe); }));
  assert.equal(row.status, "FAIL");
  assert.match(row.observed, /^Managed readiness failed: stage=authentication-required category=error elapsedMs=\d+$/u);
  assert.ok(!row.observed.includes(unsafe));
  assert.equal(row.observed, primaryFailure.message);
});

const gateFixture = () => ({
  releaseQualified: false, cleanup: { status: "PASS" },
  cells: PINS.flatMap((engine) => MODES.map((mode) => ({ engine, mode, cleanup: { status: "PASS" },
    cases: releaseCases.map((definition) => ({ id: definition.id, status: definition.lane === "live" || !definition.modes.includes(mode) ? "BLOCKED" : !definition.generations.includes(engine.split(".")[0]) ? "NOT_APPLICABLE" : "PASS", observed: "fixture" })),
  }))),
  unobservedPlatforms: [{ platform: "linux", status: "BLOCKED", observed: "separate host required" }],
});

test("beta smoke requires every selected journey and cleanup without qualifying the full matrix", () => {
  const report = gateFixture();
  report.cells = report.cells.filter((cell) => BETA_PINS.includes(cell.engine));
  for (const cell of report.cells) cell.cases = cell.cases.filter((row) => BETA_CASE_IDS.includes(row.id));
  const options = { gate: "beta-smoke", pins: BETA_PINS };
  const before = JSON.stringify(report);
  const smoke = selectGate(report, options);
  assert.equal(smoke.exitCode, 0);
  assert.equal(smoke.included.filter((row) => BETA_CASE_IDS.includes(row.id)).length, 24);
  assert.equal(selectGate(report, { pins: BETA_PINS }).exitCode, 1);
  assert.equal(selectGate(report, { gate: "release", pins: BETA_PINS }).exitCode, 1);
  assert.equal(JSON.stringify(report), before);
  assert.equal(report.releaseQualified, false);
  for (const defect of ["missing", "duplicate", "failed", "cleanup", "worker"]) {
    const changed = structuredClone(report);
    const cell = changed.cells[0];
    const row = cell.cases.find((row) => row.id === "startup-readiness");
    if (defect === "missing") cell.cases.splice(cell.cases.indexOf(row), 1);
    if (defect === "duplicate") cell.cases.push({ ...row });
    if (defect === "failed") row.status = "FAIL";
    if (defect === "cleanup") cell.cleanup.status = "FAIL";
    if (defect === "worker") cell.cases.push({ id: "worker", status: "FAIL" });
    assert.equal(selectGate(changed, options).exitCode, 1, defect);
  }
});

test("targeted cell diagnostics reject invalid selections and cannot qualify the full gate", async () => {
  for (const caseIds of [[], ["unknown"], ["startup-readiness", "startup-readiness"], "startup-readiness"]) await assert.rejects(runCell({ caseIds }), /Invalid targeted case selection/u);
  const report = gateFixture();
  report.cells[0].collection = "targeted-diagnostic";
  report.cells[0].caseSelection = ["startup-readiness", "stop-ownership"];
  report.cells[0].cases = report.cells[0].cases.filter((row) => report.cells[0].caseSelection.includes(row.id));
  assert.equal(selectGate(report).exitCode, 1, "Missing turn/recovery cases must remain gating");
});

test("generated missing-platform evidence covers only other Linux/macOS hosts", () => {
  for (const [host, expected] of [["linux", ["darwin"]], ["darwin", ["linux"]], ["win32", ["linux", "darwin"]]]) {
    const rows = unobservedPlatforms(host);
    assert.deepEqual(rows.map((row) => row.platform), expected);
    assert.ok(rows.every((row) => row.status === "BLOCKED" && row.observed.includes("separate OS CI evidence required")));
  }
});

test("release platform scope omits Windows without waiving Linux, macOS or other gates", () => {
  const report = gateFixture();
  report.unobservedPlatforms = [{ platform: "win32", status: "BLOCKED", observed: "not run" }];
  for (const cell of report.cells) for (const row of cell.cases) {
    const definition = releaseCases.find((definition) => definition.id === row.id);
    if (definition.modes.includes(cell.mode) && definition.generations.includes(cell.engine.split(".")[0])) row.status = "PASS";
  }
  const before = JSON.stringify(report);
  const selected = selectGate(report, { gate: "release" });
  assert.equal(selected.exitCode, 0, "Windows absence alone must not block the selected release scope");
  assert.ok(selected.excluded.some((row) => row.platform === "win32" && /outside current native release scope/iu.test(row.reason)));
  assert.equal(JSON.stringify(report), before);
  assert.equal(report.releaseQualified, false);
  for (const platform of ["linux", "darwin"]) {
    const changed = structuredClone(report);
    changed.unobservedPlatforms.push({ platform, status: "BLOCKED", observed: "not run" });
    assert.equal(selectGate(changed, { gate: "release" }).exitCode, 1, platform);
  }
  report.cells[0].cases.find((row) => row.id === "live-slack-provider").status = "BLOCKED";
  assert.equal(selectGate(report, { gate: "release" }).exitCode, 1, "Live evidence remains required");
  assert.equal(selectGate(gateFixture(), { gate: "release" }).exitCode, 1, "Scope change cannot qualify existing gaps");
});

test("declarative gates select applicable cases across every mode and generation without mutating evidence", () => {
  const report = gateFixture();
  const before = JSON.stringify(report);
  const selected = selectGate(report);
  assert.equal(selected.gate, "deterministic");
  assert.equal(selected.exitCode, 0);
  for (const engine of PINS) {
    for (const id of ["chat-continuation", "questions-permissions-tools", "routine-once", "reconnect-stream", "socket-fixture-restart"]) {
      assert.ok(selected.excluded.some((entry) => entry.engine === engine && entry.mode === "managed" && entry.id === id));
      for (const mode of ["socket-owned", "attached"]) assert.ok(selected.included.some((entry) => entry.engine === engine && entry.mode === mode && entry.id === id));
    }
    for (const id of ["managed-restart", "managed-restart-unready", "managed-restart-startup-failure"]) {
      assert.ok(selected.included.some((entry) => entry.engine === engine && entry.mode === "managed" && entry.id === id));
      for (const mode of ["socket-owned", "attached"]) assert.ok(selected.excluded.some((entry) => entry.engine === engine && entry.mode === mode && entry.id === id));
    }
    assert.ok(selected.included.some((entry) => entry.engine === engine && entry.mode === "managed" && entry.id === "exact-prompt-continuation"));
    assert.ok((engine.startsWith("2.") ? selected.included : selected.excluded).some((entry) => entry.engine === engine && entry.id === "models-switch"));
  }
  for (const cell of report.cells) for (const definition of releaseCases) {
    const excluded = definition.lane === "live" || !definition.modes.includes(cell.mode) || !definition.generations.includes(cell.engine.split(".")[0]);
    const entries = excluded ? selected.excluded : selected.included;
    assert.ok(entries.some((entry) => entry.engine === cell.engine && entry.mode === cell.mode && entry.id === definition.id && entry.reason));
  }
  const release = selectGate(report, { gate: "release" });
  assert.equal(release.exitCode, 1);
  for (const id of ["remote-host", "live-slack-provider", "operator-integrations", "visible-interaction-client", "slack-editable-retry-controls", "socket-detached-restart"]) {
    assert.ok(selected.excluded.some((entry) => entry.id === id));
    assert.ok(release.included.some((entry) => entry.id === id && entry.status === "BLOCKED"));
  }
  assert.equal(JSON.stringify(report), before);
  assert.equal(report.releaseQualified, false);
  assert.throws(() => selectGate(report, { gate: "baseline" }));
});

test("required deterministic defects, missing cases/cells, diagnostics and empty evidence fail closed", () => {
  for (const engine of PINS) for (const mode of MODES) for (const status of ["FAIL", "BLOCKED", "NOT_APPLICABLE"]) {
    const report = gateFixture();
    const cell = report.cells.find((cell) => cell.engine === engine && cell.mode === mode);
    for (const id of ["exact-prompt-continuation", "crash-after-admission", "crash-after-completion", ...(mode === "managed" ? ["managed-restart"] : ["socket-fixture-restart"]), ...(engine.startsWith("2.") ? ["definitions-command", "models-default", "models-switch", "models-variants", "models-reset"] : [])]) {
      const row = cell.cases.find((row) => row.id === id);
      row.status = status;
      assert.equal(selectGate(report).exitCode, 1, `${engine} ${mode} ${id} ${status}`);
      row.status = "PASS";
    }
    cell.cases = cell.cases.filter((row) => row.id !== "exact-prompt-continuation");
    assert.equal(selectGate(report).exitCode, 1);
  }
  for (const id of ["worker", "engine-preflight", "cleanup"]) {
    const report = gateFixture();
    report.cells[0].cases.push({ id, status: "FAIL" });
    assert.equal(selectGate(report).exitCode, 1);
  }
  for (const mutate of [report => { report.cells.pop(); }, report => { report.cells[0].cases = []; }, report => { report.cells = []; }, report => { report.cleanup.status = "FAIL"; }, report => { report.cells[0].cleanup.status = "FAIL"; }]) {
    const report = gateFixture(); mutate(report);
    assert.equal(selectGate(report).exitCode, 1);
  }
  assert.equal(compatibilityExit([]), 1);
});

test("v2-only native command gates preserve excluded v1 failure evidence", () => {
  const report = gateFixture();
  for (const cell of report.cells.filter(cell => cell.engine.startsWith("1."))) {
    cell.cases.find(row => row.id === "definitions-command").status = "FAIL";
  }
  const before = JSON.stringify(report);
  const selected = selectGate(report);
  assert.equal(selected.exitCode, 0);
  for (const id of ["definitions-command"]) {
    assert.ok(selected.excluded.some(row => row.engine.startsWith("1.") && row.id === id && /outside applicable generations/u.test(row.reason)));
    assert.ok(selected.included.some(row => row.engine.startsWith("2.") && row.id === id));
  }
  assert.equal(JSON.stringify(report), before, "Scope classification must never rewrite raw outcomes");
  report.cells[0].cleanup.status = "FAIL";
  assert.equal(selectGate(report).exitCode, 1, "Excluded feature failures cannot waive ownership cleanup");
});

test("migration is opt-in collection, never a waiver of required transition evidence or baseline failures", () => {
  const report = gateFixture();
  report.collection = "pre-port-baseline";
  for (const cell of report.cells.filter((cell) => cell.engine.startsWith("1."))) {
    for (const row of cell.cases.filter((row) => row.id.startsWith("migration-"))) row.status = "BLOCKED";
  }
  assert.equal(selectGate(report).exitCode, 1);
  assert.ok(selectGate(report).included.some((entry) => entry.id === "migration-upgrade" && entry.status === "BLOCKED"));
  assert.ok(selectGate(report).excluded.some((entry) => entry.engine === "2.0.29" && entry.id === "migration-upgrade"));
});

test("live FAIL and missing host evidence are release requirements, never reason-string exclusions", () => {
  const report = gateFixture();
  for (const cell of report.cells) {
    for (const row of cell.cases) {
      row.observed = "No live credentials; Managed intentionally has no Chat; missing adapter";
      if (releaseCases.find((definition) => definition.id === row.id).lane === "live") row.status = "FAIL";
    }
  }
  assert.equal(selectGate(report).exitCode, 0);
  assert.equal(selectGate(report, { gate: "release" }).exitCode, 1);
  const attached = report.cells.find((cell) => cell.mode === "attached");
  attached.cases = attached.cases.filter((row) => row.id !== "remote-host");
  assert.ok(selectGate(report, { gate: "release" }).included.some((entry) => entry.id === "remote-host" && entry.mode === "attached" && entry.missing));
  attached.cases.find((row) => row.id === "exact-prompt-continuation").status = "BLOCKED";
  assert.equal(selectGate(report).exitCode, 1);
  attached.cases.find((row) => row.id === "live-slack-provider").status = "SKIP";
  assert.throws(() => selectGate(report), /Invalid evidence status/u);
});

test("failed executor outcome cannot be success", () => {
  assert.throws(() => assertTurnOutcome({ sessionId: "test", text: "OK", error: new Error("failed") }, { sessionId: "test", text: "OK" }));
});

test("unexpected provider routes and unregistered prompts are sticky failures", async () => {
  const runtime = await createRuntimeFixture();
  try {
    const provider = await createProvider(runtime);
    assert.equal((await fetch(`${provider.url}/unknown`)).status, 500);
    assert.equal((await fetch(`${provider.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "matrix", messages: [{ role: "user", content: "unexpected" }] }) })).status, 500);
    assert.throws(() => provider.assertClean(), /Unexpected/u);
  } finally { await runtime.teardown(); }
});

test("provider preserves UTF-8 characters split across request chunks", async () => {
  const runtime = await createRuntimeFixture();
  try {
    const firstChunk = Promise.withResolvers();
    const provider = await createProvider({ listen: server => {
      server.prependListener("request", req => req.once("data", () => firstChunk.resolve()));
      return runtime.listen(server);
    } });
    const prompt = "SPLIT_\u20ac_PROMPT";
    provider.register({ prompt, text: "DONE", verify: messages => assert.equal(messages[0].content, prompt) });
    const body = Buffer.from(JSON.stringify({ model: "matrix", messages: [{ role: "user", content: prompt }] }));
    const split = body.indexOf(Buffer.from("\u20ac")) + 1;
    const response = Promise.withResolvers();
    void response.promise.catch(() => undefined);
    const req = request(`${provider.url}/chat/completions`, { method: "POST" }, res => {
      res.resume();
      res.once("end", () => response.resolve(res.statusCode));
      res.once("error", response.reject);
    });
    req.once("error", response.reject);
    req.write(body.subarray(0, split));
    await runtime.waitFor(() => firstChunk.promise.then(() => true));
    req.end(body.subarray(split));
    assert.equal(await response.promise, 200);
    provider.assertClean();
  } finally { await runtime.teardown(); }
});

test("native Code Mode catalog update preserves the registered prompt and tool result boundary", async () => {
  const runtime = await createRuntimeFixture();
  try {
    const provider = await createProvider(runtime);
    provider.register({ prompt: "REGISTERED_PROMPT", text: "DONE" });
    const request = (messages) => fetch(`${provider.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "matrix", messages }) });
    const messages = [{ role: "user", content: "REGISTERED_PROMPT" }, { role: "tool", content: "Custom answer", tool_call_id: "test" }];
    const update = { role: "user", content: "<system-update>\nThe Code Mode tool catalog has changed.\n\nNew tools are available in addition to those previously listed:\n  - tools.matrix.nonce(): Promise&lt;unknown&gt; // Return a synthetic matrix marker\n</system-update>" };
    const response = await request([...messages, update]);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, "DONE");
    assert.deepEqual(provider.receipts[0].toolResults, [messages[1]]);
    provider.assertClean();
    assert.equal((await request([...messages, { role: "user", content: "unregistered real prompt" }, update])).status, 500, "must not search past an unknown user prompt");
    assert.equal((await request([...messages, { role: "user", content: "<system-update>arbitrary unknown input</system-update>" }])).status, 500);
  } finally { await runtime.teardown(); }
});

test("evidence refuses unknown status and common N/A; baseline remains strict", async () => {
  const rows = [];
  await recordCase(rows, { id: "red", expected: "pass" }, async () => { throw new Error("observed failure"); });
  assert.equal(rows[0].status, "FAIL");
  assert.equal(compatibilityExit(rows), 1);
  assert.equal(compatibilityExit([{ status: "BLOCKED" }]), 1);
  assert.equal(compatibilityExit([{ status: "PASS" }]), 0);
  assert.throws(() => compatibilityExit([{ status: "SKIP" }]));
  await assert.rejects(recordCase([], { id: "common" }, async () => ({ status: "NOT_APPLICABLE", observed: "missing" })));
});

test("cleanup failure fails even an otherwise passing cell and retains resource", async () => {
  const runtime = await createRuntimeFixture({ cleanupTimeoutMs: 50 });
  runtime.defer(() => { throw new Error("cleanup defect"); }, "owned sentinel");
  const cell = { cases: [{ id: "green", status: "PASS" }] };
  await finishCell(cell, runtime);
  assert.equal(cell.cleanup.status, "FAIL");
  assert.match(cell.cleanup.observed, /owned sentinel/u);
  assert.equal(compatibilityExit(cell.cases), 1);
  await rm(runtime.root, { recursive: true, force: true });
});

test("fixture environment excludes ambient credentials, proxies, Node options and attach", async () => {
  const runtime = await createRuntimeFixture({ environment: { PATH: process.env.PATH, OPENAI_API_KEY: "ambient", PIPA_SLACK_BOT_TOKEN: "ambient", NODE_OPTIONS: "ambient", HTTPS_PROXY: "ambient", PIPA_OPENCODE_ATTACH_URL: "ambient" } });
  try {
    for (const key of ["OPENAI_API_KEY", "PIPA_SLACK_BOT_TOKEN", "NODE_OPTIONS", "HTTPS_PROXY", "PIPA_OPENCODE_ATTACH_URL"]) assert.equal(runtime.env[key], undefined);
  } finally { await runtime.teardown(); }
});

test("an already-aborted poll starts no orphan promise", () => {
  const signal = AbortSignal.abort(new Error("closed"));
  assert.throws(() => waitFor(() => assert.fail("must not poll"), { signal }), /closed/u);
});

test("default test discovery cannot download or launch engines", async () => {
  const runtime = await createRuntimeFixture({ timeoutMs: 5000 });
  try {
    const script = fileURLToPath(new URL("../test-opencode-matrix.mjs", import.meta.url));
    const output = await command(runtime, process.execPath, ["--test", script]);
    assert.doesNotMatch(output, /Report:|socket-owned|Registry/u);
  } finally { await runtime.teardown(); }
});

test("cell worker deadline exceeds bounded cell plus teardown", () => {
  assert.ok(CELL_WORKER_TIMEOUT_MS > 7 * 60_000 + FIXTURE_TEARDOWN_TIMEOUT_MS);
});
