// Optional browser suite invoked by scripts/verification/task-ui-native-browser.mjs.
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const dist = process.env.TASK_UI_DIST;

test(
  "native task UI browser regression",
  { skip: !dist && "Run npm run test:task-ui:native for browser coverage" },
  async () => {
    const { chromium } = require("playwright");
    const credential = "fixture-browser-session";
    const task = {
      id: 1,
      title: "Fixture task",
      status: "Running",
      description: "Native request regression",
      history: [],
      comments: [],
      slackThreadUrl: "https://example.com/slack-thread",
      resultLinks: ["https://example.com/recorded-deliverable"],
    };
    const options = [
      { label: "A", value: "a" },
      { label: "B", value: "b" },
    ];
    const form = {
      id: "form",
      fields: [
        { key: "show", type: "boolean" },
        {
          key: "count",
          type: "integer",
          when: [{ key: "show", op: "eq", value: true }],
        },
        { key: "untouched", type: "multiselect", options },
        { key: "cleared", type: "multiselect", options },
        { key: "defaulted", type: "multiselect", options, default: ["a"] },
        { key: "external", type: "external", url: "https://example.com" },
        { key: "hidden", type: "string", hidden: true, default: "fixed" },
      ],
    };
    const comment =
      "Read (https://example.com/a_(b)), then https://example.com/path?x=1&y=2; finally https://example.com/end. Wrapped https://example.com/trim_(keep)" +
      ")".repeat(256) + ".";
    task.comments = [{ text: comment, displayAuthor: "Chopper" }];
    const completed = Array.from({ length: 12 }, (_, i) => ({
      ...task,
      id: i + 2,
      title: `Completed fixture ${i + 2}`,
      status: "Done",
      comments: [],
      history: [
        {
          action: "status",
          status: "Done",
          at: new Date(2026, 0, i + 1).toISOString(),
        },
      ],
    }));
    let interaction,
      mode,
      posts,
      pollFails = false;
    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/tasks" || req.url === "/api/tasks/1/interactions") {
        assert.equal(req.headers.authorization, `Bearer ${credential}`);
        res.setHeader("Content-Type", "application/json");
        if (req.method === "GET") {
          if (pollFails) {
            res.writeHead(typeof pollFails === "string" ? 404 : 503);
            return res.end(
              JSON.stringify({ error: typeof pollFails === "string" ? pollFails : "Temporary task polling error" }),
            );
          }
          return res.end(
            JSON.stringify({
              tasks: [task, ...completed],
              interactions: interaction ? [interaction] : [],
            }),
          );
        }
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/api/tasks/1/interactions");
        let body = "";
        for await (const chunk of req) body += chunk;
        posts.push(JSON.parse(body));
        if (mode === "busy") await new Promise((r) => setTimeout(r, 500));
        if (mode === "reject" || mode === "stale") {
          if (mode === "stale") interaction = null;
          res.writeHead(409);
          return res.end(
            JSON.stringify({
              error:
                "Request could not be answered. Refresh to check whether it is still pending.",
            }),
          );
        }
        interaction = null;
        return res.end("{}");
      }
      if (
        req.method !== "GET" ||
        !/^\/(?:assets\/[\w.-]+\.(?:js|css))?$/.test(req.url)
      ) {
        res.writeHead(404);
        return res.end();
      }
      const file = path.join(dist, req.url === "/" ? "index.html" : req.url);
      res.setHeader(
        "Content-Type",
        file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html",
      );
      res.end(fs.readFileSync(file));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    let browser;
    try {
      browser = await chromium.launch({
        ...(process.env.CHROME_BIN
          ? { executablePath: process.env.CHROME_BIN }
          : process.platform === "darwin"
            ? { channel: "chrome" }
            : {}),
        headless: true,
      });
      for (const width of [320, 390, 1280]) {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const capture = async (name) => {
          if (!process.env.TASK_UI_SCREENSHOTS || width === 320) return;
          const directory = process.env.TASK_UI_SCREENSHOTS;
          fs.mkdirSync(directory, { recursive: true });
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({
            path: path.join(directory, `${width}-${name}.png`),
            fullPage: true,
          });
        };
        const checkActions = async () => {
          const actions = page.locator('main [data-slot="button"]:visible');
          assert.ok(await actions.count());
          for (const action of await actions.all()) {
            assert.notEqual(await action.getAttribute("data-variant"), "link");
            const box = await action.boundingBox();
            assert.ok(box && box.height >= 44, "Visible action must be at least 44px tall");
            assert.equal(
              await action.evaluate(
                (e) => getComputedStyle(e).textDecorationLine,
              ),
              "none",
            );
            await action.hover();
            assert.equal(
              await action.evaluate(
                (e) => getComputedStyle(e).textDecorationLine,
              ),
              "none",
            );
            if (await action.isEnabled()) {
              await page.keyboard.press("Tab");
              await action.focus();
              assert.ok(
                await action.evaluate(
                  (e) =>
                    e.matches(":focus-visible") &&
                    getComputedStyle(e).outlineStyle === "solid",
                ),
              );
              assert.equal(
                await action.evaluate(
                  (e) => getComputedStyle(e).textDecorationLine,
                ),
                "none",
              );
            }
          }
          const anchors = page.locator(
            "main a:not(.task-row):not(.comment-link):visible",
          );
          for (const anchor of await anchors.all()) {
            assert.equal(await anchor.getAttribute("data-slot"), "button");
            assert.equal(await anchor.getAttribute("data-variant"), "outline");
            assert.equal(await anchor.getAttribute("role"), "link");
          }
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth > innerWidth,
            ),
            false,
          );
          assert.equal(
            await page
              .locator("main")
              .getByText(/read[- ]only/i)
              .count(),
            0,
          );
        };
        await page.addInitScript(
          (token) => sessionStorage.setItem("pipa-task-session", token),
          credential,
        );
        if (width === 320) {
          pollFails = "Not found. Run pipa task open.";
          await page.goto(`http://127.0.0.1:${server.address().port}/`);
          await page.getByText(pollFails, { exact: true }).waitFor();
          pollFails = false;
          await page.locator("#row-1").waitFor({ timeout: 8000 });
          assert.equal(await page.getByText("Not found. Run pipa task open.").count(), 0);
          const empty = page.locator(".needs .muted");
          assert.equal(await empty.evaluate(e => getComputedStyle(e).color), "rgb(15, 52, 51)");
          assert.notEqual(await empty.evaluate(e => getComputedStyle(e).color), await empty.evaluate(e => getComputedStyle(e.closest(".needs")).backgroundColor));
        }
        const open = async (type, request, busy = false) => {
          mode = "ok";
          task.title = "Fixture task";
          posts = [];
          interaction = {
            taskId: 1,
            type,
            sessionId: "fixture-session",
            request,
            busy,
          };
          await page.goto(`http://127.0.0.1:${server.address().port}/#task-1`);
          await page.locator(".request").waitFor();
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth > innerWidth,
            ),
            false,
          );
        };
        const expected = (decision) => ({
          type: interaction?.type ?? "permission",
          sessionId: "fixture-session",
          requestId: "permission",
          decision,
        });
        for (const [label, decision] of [
          ["Allow once", { type: "reply", reply: "once" }],
          ["Always allow", { type: "reply", reply: "always" }],
          ["Reject", { type: "reject" }],
        ]) {
          await open("permission", {
            id: "permission",
            permission: "Inspect files",
            patterns: ["example"],
          });
          if (label === "Allow once") {
            await checkActions();
            const slack = page.getByRole("link", { name: "Open Slack thread" });
            assert.equal(await slack.getAttribute("href"), task.slackThreadUrl);
            assert.equal(await slack.getAttribute("target"), "_blank");
            assert.equal(
              await slack.getAttribute("rel"),
              "noopener noreferrer",
            );
            await page.locator("h1").focus();
            await page.mouse.move(0, 0);
            await capture("permission");
          }
          const button = page.getByRole("button", { name: label, exact: true });
          assert.equal(await button.getAttribute("data-slot"), "button");
          assert.ok((await button.boundingBox()).height >= 44);
          await button.focus();
          assert.ok(await button.evaluate((e) => e.matches(":focus-visible")));
          await page.keyboard.press("Enter");
          await page.locator(".request").waitFor({ state: "detached" });
          assert.deepEqual(posts, [expected(decision)]);
        }
        await open("permission", { id: "permission" }, true);
        assert.equal(
          await page.getByRole("button", { name: "Allow once" }).isDisabled(),
          true,
        );
        assert.equal(posts.length, 0);
        await open("permission", { id: "permission" });
        mode = "busy";
        await page.getByRole("button", { name: "Allow once" }).click();
        await page
          .getByRole("button", { name: "Always allow" })
          .isDisabled()
          .then((v) => assert.equal(v, true));
        await page.locator(".request").waitFor({ state: "detached" });
        assert.equal(posts.length, 1);
        // A native response must not wait for an unrelated background GET.
        await open("permission", { id: "permission" });
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        const staleDelivered = Promise.withResolvers();
        await page.route(
          "**/api/tasks",
          async (route) => {
            const response = await route.fetch();
            started.resolve();
            await release.promise;
            await route.fulfill({ response });
            staleDelivered.resolve();
          },
          { times: 1 },
        );
        await started.promise;
        try {
          const response = page.waitForResponse(
            (r) => r.url().endsWith("/api/tasks/1/interactions") && r.ok(),
          );
          await page.getByRole("button", { name: "Allow once" }).click();
          await response;
          assert.deepEqual(posts, [expected({ type: "reply", reply: "once" })]);
          // The submission's fresh read must settle while the older response is held.
          await page.locator(".request").waitFor({ state: "detached" });
        } finally {
          release.resolve();
        }
        await staleDelivered.promise;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator(".request").count(), 0);
        await page.locator(".request").waitFor({ state: "detached" });
        assert.equal(posts.length, 1);
        await open("question", {
          id: "question",
          questions: [
            {
              header: "Single",
              question: "Choose one",
              options: [{ label: "Only" }],
            },
            {
              header: "Multiple",
              question: "Choose several",
              multiple: true,
              options: [{ label: "First" }, { label: "Second" }],
            },
          ],
        });
        const qgroups = page.locator(".request form fieldset");
        await page.getByRole("button", { name: "Submit answers" }).click();
        await page
          .getByRole("alert")
          .getByText("Select or enter an answer.")
          .waitFor();
        assert.equal(posts.length, 0);
        await qgroups.nth(0).getByLabel("Custom answer").fill("Custom single");
        await qgroups.nth(1).getByLabel("Second").check();
        await qgroups.nth(1).getByLabel("First").check();
        await qgroups.nth(1).getByLabel("Custom answer").fill("Extra");
        await page.getByRole("button", { name: "Submit answers" }).click();
        await page.locator(".request").waitFor({ state: "detached" });
        assert.deepEqual(posts, [
          {
            type: "question",
            sessionId: "fixture-session",
            requestId: "question",
            decision: {
              type: "answer",
              answers: [["Custom single"], ["First", "Second", "Extra"]],
            },
          },
        ]);
        await open("question", {
          id: "dismiss",
          questions: [{ question: "Dismiss me", options: [] }],
        });
        await page.getByRole("button", { name: "Dismiss" }).click();
        await page.locator(".request").waitFor({ state: "detached" });
        assert.deepEqual(posts, [
          {
            type: "question",
            sessionId: "fixture-session",
            requestId: "dismiss",
            decision: { type: "reject" },
          },
        ]);
        await open("form", form);
        await checkActions();
        assert.equal(
          await page
            .getByRole("link", { name: "Open link" })
            .getAttribute("href"),
          "https://example.com",
        );
        assert.equal(
          await page
            .getByRole("link", { name: "Open link" })
            .getAttribute("target"),
          "_blank",
        );
        await page.locator("h1").focus();
        await page.mouse.move(0, 0);
        await capture("form");
        const groups = page.locator(".request form fieldset");
        const number = groups.nth(1).locator("input");
        assert.equal(await number.isDisabled(), true);
        assert.ok(
          await number.evaluate((e) => !!e.closest("[data-slot=field]")),
        );
        await groups.nth(0).getByLabel("Yes").check();
        await number.fill("1.5");
        assert.equal(
          await page.locator("form").evaluate((e) => e.checkValidity()),
          false,
        );
        await groups.nth(0).getByLabel("No").check();
        assert.equal(await number.isDisabled(), true);
        assert.equal(
          await page.locator("form").evaluate((e) => e.checkValidity()),
          true,
        );
        await groups.nth(3).getByLabel("A").check();
        await groups.nth(3).getByLabel("A").uncheck();
        await groups.nth(4).getByLabel("A").uncheck();
        await groups.nth(5).getByLabel("I finished").check();
        task.title = "Updated fixture task";
        await page
          .getByRole("heading", { name: task.title, exact: true })
          .waitFor({ timeout: 8000 });
        assert.equal(await number.inputValue(), "1.5");
        assert.equal(await number.isDisabled(), true);
        mode = "reject";
        await page.getByRole("button", { name: "Submit form" }).click();
        await page
          .getByText("Request could not be answered.", { exact: false })
          .waitFor();
        assert.equal(await number.inputValue(), "1.5");
        assert.equal(
          await groups.nth(5).getByLabel("I finished").isChecked(),
          true,
        );
        assert.deepEqual(posts[0], {
          type: "form",
          sessionId: "fixture-session",
          requestId: "form",
          decision: {
            type: "answer",
            answer: {
              show: false,
              cleared: [],
              defaulted: [],
              external: true,
              hidden: "fixed",
            },
          },
        });
        mode = "stale";
        await page.getByRole("button", { name: "Submit form" }).click();
        await page.locator(".request").waitFor({ state: "detached" });
        assert.equal(posts.length, 2);
        assert.deepEqual(posts[0], posts[1]);
        assert.ok(
          await page
            .getByText("Request could not be answered.", { exact: false })
            .isVisible(),
        );
        // An ordinary successful poll must not erase a rejected native submission.
        task.title = "After rejected submission";
        await page
          .getByRole("heading", { name: task.title, exact: true })
          .waitFor({ timeout: 8000 });
        assert.ok(
          await page
            .getByText("Request could not be answered.", { exact: false })
            .isVisible(),
        );

        // Reload cleanly, then verify transient poll failures recover without a new action.
        await page.reload();
        await page
          .getByRole("heading", { name: task.title, exact: true })
          .waitFor();
        const links = page.locator(".comment-row a");
        assert.deepEqual(
          await links.evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute("href")),
          ),
          [
            "https://example.com/a_(b)",
            "https://example.com/path?x=1&y=2",
            "https://example.com/end",
            "https://example.com/trim_(keep)",
          ],
        );
        assert.ok(
          await links.evaluateAll((nodes) =>
            nodes.every(
              (node) =>
                !node.hasAttribute("data-slot") &&
                getComputedStyle(node).textDecorationLine.includes("underline"),
            ),
          ),
        );
        await checkActions();
        await page.locator("h1").focus();
        await page.mouse.move(0, 0);
        await capture("detail");
        assert.equal(
          await page
            .locator(".comment-row [data-slot=item-description]")
            .textContent(),
          comment,
        );
        pollFails = true;
        await page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/tasks") && response.status() === 503,
          { timeout: 8000 },
        );
        assert.ok(
          await page
            .getByRole("heading", { name: task.title, exact: true })
            .isVisible(),
        );
        assert.equal(await page.locator(".status-message").textContent(), "");
        pollFails = false;
        task.title = "Recovered task";
        await page
          .getByRole("heading", { name: task.title, exact: true })
          .waitFor({ timeout: 8000 });
        assert.equal(await page.locator(".status-message").textContent(), "");

        // Both explicit back links and browser Back restore the row, including history page two.
        await page.getByRole("link", { name: "Back to tasks" }).click();
        await page.locator("#row-1:focus").waitFor();
        await checkActions();
        for (const row of await page.locator("a.task-row").all()) {
          assert.equal(await row.getAttribute("data-slot"), "item");
          assert.ok(
            await row.evaluate((e) => !!e.closest('[data-slot="item-group"]')),
          );
          await row.hover();
          assert.ok(
            await row.evaluate((e) =>
              [
                e,
                ...e.querySelectorAll(
                  '[data-slot="item-title"],[data-slot="item-description"]',
                ),
              ].every(
                (node) => getComputedStyle(node).textDecorationLine === "none",
              ),
            ),
          );
        }
        await page.locator("#row-1").focus();
        assert.ok(
          await page
            .locator("#row-1")
            .evaluate(
              (e) =>
                e.matches(":focus-visible") &&
                getComputedStyle(e).outlineStyle === "solid",
            ),
        );
        await page.locator("h1").focus();
        await page.mouse.move(0, 0);
        await capture("list");
        await page.locator("#row-1").click();
        await page
          .getByRole("heading", { name: task.title, exact: true })
          .waitFor();
        await page.goBack();
        await page.locator("#row-1:focus").waitFor();
        await page.getByRole("link", { name: "See all done" }).click();
        await page.getByRole("heading", { name: "Completed tasks", exact: true }).waitFor();
        await page.getByText("Page 1 of 2", { exact: true }).waitFor();
        await checkActions();
        await page.getByRole("link", { name: "Next" }).click();
        await page.getByText("Page 2 of 2").waitFor();
        await checkActions();
        await page.locator("h1").focus();
        await page.mouse.move(0, 0);
        await capture("history");
        await page.locator("#row-2").click();
        await page
          .getByRole("heading", { name: "Completed fixture 2", exact: true })
          .waitFor();
        await page.goBack();
        await page.locator("#row-2:focus").waitFor();
        await page.getByText("Page 2 of 2").waitFor();
        await page.locator("#row-2").click();
        await page
          .getByRole("link", { name: "Back to completed tasks" })
          .click();
        await page.locator("#row-2:focus").waitFor();
        await page.getByText("Page 2 of 2").waitFor();
        assert.deepEqual(errors, []);
        await page.close();
        console.log(
          `PASS ${width}px native requests, conditional fields, submission errors, silent poll recovery, punctuation and browser/explicit back focus`,
        );
      }
    } finally {
      await browser?.close();
      server.close();
    }
  },
);
