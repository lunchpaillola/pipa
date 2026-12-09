import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Item,
  ItemGroup,
  ItemContent,
  ItemTitle,
  ItemDescription,
} from "./components/ui/item";
import { ActionLink } from "./action-link";
import { NativeRequest } from "./native-request";
import "./fonts.css";
import "./style.css";

type Task = {
  id: number;
  title: string;
  status: string;
  description?: string;
  slackThreadUrl?: string;
  history: { status?: string; action: string; at: string }[];
  comments: {
    text: string;
    author?: string;
    displayAuthor?: string;
    at?: string;
  }[];
  resultLinks?: string[];
};
type Interaction = {
  taskId: number;
  type: string;
  sessionId: string;
  request: any;
  busy?: boolean;
};
type Snapshot = { tasks: Task[]; interactions: Interaction[] };
const timestamp = (task: Task) =>
  task.history.findLast(
    (e) =>
      e.status === task.status && ["add", "status", "claim"].includes(e.action),
  )?.at;
const fmt = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
function safeUrl(value: string | undefined) {
  try {
    const url = new URL(value ?? "");
    return ["http:", "https:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
function External({
  value,
  children,
}: {
  value: string;
  children?: React.ReactNode;
}) {
  const href = safeUrl(value);
  return href ? (
    <a
      className="comment-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children ?? value}
    </a>
  ) : (
    <>{children ?? value}</>
  );
}
function LinkedText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https?:\/\/[^\s<>"']+)/g).map((part, i) => {
        if (!(i % 2)) return part;
        let value = part;
        // Keep paired URL delimiters, but leave surrounding prose punctuation outside the link.
        const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
        const counts = new Map<string, number>();
        for (const character of value)
          counts.set(character, (counts.get(character) ?? 0) + 1);
        let end = value.length;
        while (end > 0) {
          const last = value[end - 1];
          const open = pairs[last];
          if (
            /[.,;:!?]/.test(last) ||
            (open && (counts.get(last) ?? 0) > (counts.get(open) ?? 0))
          ) {
            counts.set(last, (counts.get(last) ?? 0) - 1);
            end--;
          } else break;
        }
        value = value.slice(0, end);
        return (
          <React.Fragment key={i}>
            <External value={value} />
            {part.slice(value.length)}
          </React.Fragment>
        );
      })}
    </>
  );
}
async function request(path: string, method = "GET", data?: unknown) {
  const response = await fetch(path, {
    method,
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${sessionStorage.getItem("pipa-task-session") ?? ""}`,
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  if (!response.ok)
    throw new Error(
      (await response.json().catch(() => ({}))).error ||
        "Request failed. Refresh and try again.",
    );
  return method === "GET" ? response.json() : undefined;
}
function Native({
  task,
  interaction,
  submit,
  busy,
}: {
  task: Task;
  interaction: Interaction;
  submit: (
    task: Task,
    interaction: Interaction,
    decision: unknown,
  ) => Promise<void>;
  busy: boolean;
}) {
  return (
    <section className="decision">
      <NativeRequest
        interaction={interaction}
        send={(decision) => submit(task, interaction, decision)}
        disabled={busy || !!interaction.busy}
      />
      {(busy || interaction.busy) && <p role="status">Response in progress…</p>}
    </section>
  );
}
function Comments({ task }: { task: Task }) {
  return (
    <section className="comments">
      <h2>Comments</h2>
      {task.comments.length ? (
        <ItemGroup className="comment-group">
          {[...task.comments]
            .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
            .map((c, i) => (
              <div role="listitem" key={i}>
                <Item className="comment-row" size="sm">
                  <ItemContent>
                    <ItemTitle className="comment-meta">
                      <span>
                        {c.displayAuthor || c.author || "Unknown author"}
                      </span>
                      {c.at && <time dateTime={c.at}>{fmt(c.at)}</time>}
                    </ItemTitle>
                    <ItemDescription className="preserved">
                      <LinkedText text={c.text} />
                    </ItemDescription>
                  </ItemContent>
                </Item>
              </div>
            ))}
        </ItemGroup>
      ) : (
        <p className="muted">No comments yet.</p>
      )}
      {task.resultLinks?.some(safeUrl) && (
        <div>
          <h3>Recorded task links</h3>
          <div className="comment-links">
            {task.resultLinks.filter(safeUrl).map((link, i) => (
              <ActionLink
                key={i}
                href={safeUrl(link)}
                target="_blank"
                rel="noopener noreferrer"
              >
                {link}
              </ActionLink>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [route, setRoute] = useState(location.hash);
  const [submissionError, setSubmissionError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const polling = useRef<Promise<void> | null>(null);
  const readGeneration = useRef(0);
  const previousRoute = useRef(route);
  const heading = useRef<HTMLHeadingElement>(null);
  const readSnapshot = async () => {
    const generation = readGeneration.current;
    try {
      const next = await request("/api/tasks");
      if (generation === readGeneration.current) {
        setSnapshot(next);
        setLoadError("");
      }
    } catch (error) {
      if (generation === readGeneration.current)
        setLoadError(error instanceof Error ? error.message : "Could not load tasks.");
    }
  };
  const refresh = () => {
    if (polling.current || writing.current) return;
    const work = readSnapshot().finally(() => {
      if (polling.current === work) polling.current = null;
    });
    polling.current = work;
  };
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 5000);
    const change = () => setRoute(location.hash);
    window.addEventListener("hashchange", change);
    return () => {
      clearInterval(timer);
      window.removeEventListener("hashchange", change);
    };
  }, []);
  useEffect(() => {
    const previous = previousRoute.current;
    previousRoute.current = route;
    const detail = previous.match(/^#task-(\d+)(?:-from-(\d+))?$/);
    const origin = detail?.[2] ? `#history-${detail[2]}` : "";
    const row =
      detail && route === origin
        ? document.getElementById(`row-${detail[1]}`)
        : null;
    (row ?? heading.current)?.focus();
  }, [route]);
  async function submit(
    task: Task,
    interaction: Interaction,
    decision: unknown,
  ) {
    if (writing.current || interaction.busy) return;
    writing.current = true;
    // A write must not wait on a background read or allow its old result to win.
    readGeneration.current++;
    polling.current = null;
    setBusy(true);
    setSubmissionError("");
    try {
      await request(`/api/tasks/${task.id}/interactions`, "POST", {
        type: interaction.type,
        sessionId: interaction.sessionId,
        requestId: interaction.request.id,
        decision,
      });
    } catch (error) {
      setSubmissionError((error as Error).message);
    } finally {
      await readSnapshot();
      writing.current = false;
      setBusy(false);
    }
  }
  const pending = (id: number) =>
    snapshot?.interactions.filter((i) => i.taskId === id) ?? [];
  const tasks = snapshot?.tasks.filter((t) => t.status !== "Inbox") ?? [];
  const done = tasks
    .filter((t) => t.status === "Done")
    .sort((a, b) => (timestamp(b) ?? "").localeCompare(timestamp(a) ?? ""));
  const match = route.match(/^#task-(\d+)(?:-from-(\d+))?$/);
  const task = match && tasks.find((t) => t.id === Number(match[1]));
  const pageCount = Math.max(1, Math.ceil(done.length / 10));
  const page = Math.min(
    pageCount,
    Math.max(1, Number(route.match(/^#history-(\d+)$/)?.[1] ?? 1)),
  );
  const history = route.startsWith("#history-");
  const row = (t: Task, next = false, origin = "") => (
    <div role="listitem" key={t.id}>
      <Item
        size="sm"
        className="task-row"
        render={<a id={`row-${t.id}`} href={`#task-${t.id}${origin}`} />}
      >
        <ItemContent>
          <ItemTitle>{t.title}</ItemTitle>
          <ItemDescription>
            {pending(t.id).length ? "Needs response · " : next ? "Next · " : ""}
            #{t.id} · {t.status}
          </ItemDescription>
        </ItemContent>
        {["Running", "Done"].includes(t.status) && timestamp(t) && (
          <time className="date" dateTime={timestamp(t)}>
            {fmt(timestamp(t)!)}
          </time>
        )}
      </Item>
    </div>
  );
  const group = (title: string, items: Task[], attention = false) => (
    <section className={attention ? "needs" : undefined}>
      <h2>{title}</h2>
      <ItemGroup className="group">
        {items.map((t, i) => row(t, title === "Ready" && i === 0))}
      </ItemGroup>
      {!items.length && <p className="muted">No tasks</p>}
    </section>
  );
  const status = (
    <p role="status" className="status-message">
      {submissionError}
    </p>
  );
  if (!snapshot)
    return (
      <main>
        <h1>Tasks</h1>
        {status}
        <p>{loadError || "Loading tasks…"}</p>
      </main>
    );
  if (task)
    return (
      <main className="detail">
        <ActionLink
          className="back"
          href={match![2] ? `#history-${match![2]}` : "#"}
        >
          ← {match![2] ? "Back to completed tasks" : "Back to tasks"}
        </ActionLink>
        <h1 ref={heading} tabIndex={-1}>
          {task.title}
        </h1>
        <p className="meta">
          Pipa #{task.id} · {task.status}
        </p>
        {safeUrl(task.slackThreadUrl) && (
          <ActionLink
            className="thread-action"
            href={safeUrl(task.slackThreadUrl)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Slack thread
          </ActionLink>
        )}
        {status}
        {pending(task.id).map((i) => (
          <Native
            key={JSON.stringify([i.type, i.sessionId, i.request])}
            task={task}
            interaction={i}
            submit={submit}
            busy={busy}
          />
        ))}
        <section className="description">
          <h2>Description</h2>
          <p className="preserved">{task.description || "No description."}</p>
        </section>
        <Comments task={task} />
      </main>
    );
  if (history)
    return (
      <main>
        <ActionLink className="back" href="#">
          ← Back to tasks
        </ActionLink>
        <h1 ref={heading} tabIndex={-1}>
          Completed tasks
        </h1>
        {status}
        <ItemGroup className="group">
          {done
            .slice((page - 1) * 10, page * 10)
            .map((t) => row(t, false, `-from-${page}`))}
        </ItemGroup>
        <nav className="pagination" aria-label="History pages">
          {page > 1 && (
            <ActionLink href={`#history-${page - 1}`}>Previous</ActionLink>
          )}
          <span>
            Page {page} of {pageCount}
          </span>
          {page < pageCount && (
            <ActionLink href={`#history-${page + 1}`}>Next</ActionLink>
          )}
        </nav>
      </main>
    );
  const needs = tasks.filter(
    (t) => pending(t.id).length || t.status === "Review",
  );
  const rest = tasks.filter((t) => !needs.includes(t));
  return (
    <main>
      <h1 ref={heading} tabIndex={-1}>
        Tasks
      </h1>
      {status}
      {group("Needs you", needs, true)}
      {group(
        "Running",
        rest.filter((t) => t.status === "Running"),
      )}
      {group(
        "Ready",
        rest.filter((t) => t.status === "Ready"),
      )}
      {group(
        "Recently done",
        done.filter((t) => !needs.includes(t)).slice(0, 3),
      )}
      <ActionLink href="#history-1">See all done</ActionLink>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
