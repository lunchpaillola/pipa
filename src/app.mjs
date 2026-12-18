import { randomUUID } from "node:crypto";
import path from "node:path";
import { Chat, Modal, TextInput } from "chat";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { canonicalWorkingDirectory, createModelSetting, createSessionStore, loadConfig, pipaPaths, saveConfig, slackCommandName, slackCommandNames } from "./state.mjs";
import { createModelPicker } from "./models.mjs";
import { richSlackReply } from "./slack-cards.mjs";
import { formQuestion, textAnswer } from "./slack-forms.mjs";
import { safeError } from "./errors.mjs";
import { warnMissingSlackScopes } from "./slack-permissions.mjs";
import { createVoiceTranscriber, synthesizeVoice, VoiceSetupError } from "./slack-voice.mjs";
import { createTaskStore } from "./tasks.mjs";
import { createTaskService, taskSigningKey } from "./task-service.mjs";
import { checkOpenCodeConnection, createOpenCodeExecutor, MAX_ATTACHMENT_BYTES, parseOpenCodeVersion, PipaRestartingError, PipaStoppedError, runOpenCodeVersion, startSocketOpenCodeServer } from "./opencode.mjs";
import { assertRoutineDestinationAllowed, createRoutineScheduler, loadRoutineState } from "./routines.mjs";

class RoutineDeniedError extends Error {}

export async function initializePipa(input, options = {}) {
  const paths = options.paths ?? pipaPaths();
  slackCommandName(input.botName);
  const config = {
    botName: input.botName.trim(),
    slackAppToken: requireToken(input.slackAppToken, "Slack app token", "xapp-"),
    slackBotToken: requireToken(input.slackBotToken, "Slack bot token", "xoxb-"),
    workingDirectory: await canonicalWorkingDirectory(input.workingDirectory),
    allowedSlackChannelIds: normalizeIdList(input.allowedSlackChannelIds),
    allowedSlackUserIds: normalizeIdList(input.allowedSlackUserIds),
    allowedSlackBotIds: normalizeIdList(input.allowedSlackBotIds),
    mentionOnly: input.mentionOnly === true,
  };
  const environment = options.environment ?? process.env;
  const attachUrl = environment.PIPA_OPENCODE_ATTACH_URL?.trim();
  if (attachUrl) await checkOpenCodeConnection(attachUrl, config.workingDirectory, options);
  else parseOpenCodeVersion(await (options.checkOpenCode ?? runOpenCodeVersion)(options));
  await (options.checkSlackAppToken ?? checkSlackAppToken)(config.slackAppToken);
  const slackAuth = await (options.checkSlackToken ?? checkSlackToken)(config.slackBotToken);
  warnMissingSlackScopes(slackAuth, options.warn);

  await saveConfig(config, paths);
  return { config, paths };
}

export async function startPipa(options = {}) {
  options.signal?.throwIfAborted();
  const paths = options.paths ?? pipaPaths();
  const config = options.config ?? await loadConfig(paths.config);
  const commands = slackCommandNames(config.botName);
  const loadCurrentConfig = options.loadCurrentConfig ?? (() => loadConfig(paths.config));
  options.signal?.throwIfAborted();
  const slackAuth = await (options.checkSlackToken ?? checkSlackToken)(config.slackBotToken);
  options.signal?.throwIfAborted();
  warnMissingSlackScopes(slackAuth, options.warn);
  const sessionStore = options.sessionStore ?? await createSessionStore(paths.sessions);
  const taskStore = createTaskStore(path.join(paths.directory, "tasks.json"));
  const tasks = createTaskService(taskStore, await taskSigningKey(path.join(paths.directory, "task-key.json")));
  const concreteThread = key => /^slack:([CG][A-Z0-9]+):(\d+\.\d+)$/u.exec(key ?? "");
  const mappedThreads = id => sessionStore.keys().filter(key => concreteThread(key) && sessionStore.get(key) === id);
  const allowedThread = (key, current) => {
    const match = concreteThread(key);
    return match && (!current.allowedSlackChannelIds?.length || current.allowedSlackChannelIds.includes(match[1])) ? match : null;
  };
  const retainThread = (task, key) => taskStore.retainThread(task.id, task.sessionId, task.history.findLastIndex(event => event.action === "claim"), key);
  const bindingTails = new Map();
  async function bindSession(key, id, isCurrent = () => true) {
    // Routine results and conversation turns can rebind the same thread concurrently.
    const binding = (bindingTails.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (!isCurrent()) return;
      const previous = sessionStore.get(key);
      if (previous && previous !== id && mappedThreads(previous).length === 1 && concreteThread(key)) {
        try {
          const current = await loadCurrentConfig();
          if (allowedThread(key, current)) {
            for (const task of await taskStore.list()) if (task.sessionId === previous) await retainThread(task, key);
          }
        } catch { options.warn?.("Could not retain the previous task Slack thread."); }
      }
      if (!isCurrent()) return;
      await sessionStore.set(key, id);
      return previous;
    });
    bindingTails.set(key, binding);
    try { return await binding; }
    finally { if (bindingTails.get(key) === binding) bindingTails.delete(key); }
  }
  const nonOwnerSessionAuthor = (author, task) => typeof author === "string" && author !== "profile owner"
    && (/^ses_[A-Za-z0-9]+$/u.test(author) || task.history.some(event => event.action === "claim" && event.sessionId === author));
  async function listTaskView() {
    const current = await loadCurrentConfig();
    return (await tasks.task({ action: "list" }, { actor: "owner" })).map(task => {
      const { slackThreadKey, ...record } = task;
      const mappings = task.sessionId ? mappedThreads(task.sessionId) : [];
      const key = mappings.length === 1 ? mappings[0] : mappings.length === 0 && task.sessionId ? slackThreadKey : undefined;
      const match = allowedThread(key, current);
      return { ...record, ...(match ? { slackThreadUrl: new URL(`/archives/${match[1]}/p${match[2].replace(".", "")}`, slackAuth.url || "https://app.slack.com").href } : {}),
        comments: task.comments.map(comment => ({ ...comment, ...(nonOwnerSessionAuthor(comment.author, task) ? { displayAuthor: current.botName } : {}) })) };
    });
  }
  options.signal?.throwIfAborted();
  const state = options.state ?? createMemoryState();
  const chat = options.chat ?? new Chat({
    adapters: {
      slack: createPipaSlackAdapter({
        appToken: config.slackAppToken,
        botToken: config.slackBotToken,
        mode: "socket",
        userName: config.botName,
        webClientOptions: { timeout: 30_000, retryConfig: { retries: 0 } },
      }),
    },
    concurrency: "concurrent",
    state,
    userName: config.botName,
  });
  const server = options.server ?? (options.executor ? null : await (options.startServer ?? startSocketOpenCodeServer)(config, {
    startupTimeoutMs: options.startupTimeoutMs,
    signal: options.signal,
    warn: options.warn,
  }));
  let executor;
  try {
    options.signal?.throwIfAborted();
    executor = options.executor ?? (options.createExecutor ?? createOpenCodeExecutor)({
      artifactRoot: path.join(config.workingDirectory, ".pipa", "artifacts"),
      baseUrl: server.baseUrl,
      taskRunReference: tasks.reference,
      connection: server.connection,
    });
    await executor.ready?.(config.workingDirectory);
    options.signal?.throwIfAborted();
  } catch (error) {
    server?.stop();
    await withTimeout(server?.wait(), options.shutdownTimeoutMs ?? 15_000, "OpenCode shutdown timed out.").catch(() => undefined);
    throw error;
  }
  const runner = createConversationRunner({ sessionStore, bindSession, abortTurn: executor.abortTurn,
    interruptPrevious: () => !executor.capabilities?.backgroundResponses, runTurn: async (input) => {
    const { prepareTurn, ...turn } = input;
    const prepared = await prepareTurn(input.signal);
    input.signal.throwIfAborted();
    return executor.runTurn({ ...turn, ...prepared });
  } });
  let accepting = true;
  const interactions = createPendingInteractions(config.allowedSlackUserIds, async () => accepting ? tasks.task({ action: "list" }, { actor: "owner" }) : []);
  const pendingReactions = new Map();
  const dispatches = new Set();
  const dispatchShutdown = new AbortController();
  async function runAndDeliver(task, { authorize, signal, onSession, abort, requesterId = "", isDispatch = false }) {
    const destinationDenied = {
      status: "denied", errorCode: "destination_denied",
      errorSummary: isDispatch ? "Slack destination is not allowed." : "Routine destination is no longer allowed.",
    };
    let authorization;
    try {
      authorization = await authorize();
    } catch (error) {
      if (error instanceof RoutineDeniedError) return destinationDenied;
      throw error;
    }
    const { channelId, threadTs } = task.destination;
    const thread = chat.thread(slackDestinationId(task.destination));
    const model = task.model ?? authorization?.defaultModel;
    const firstDelivery = executor.capabilities?.backgroundResponses ? Promise.withResolvers() : null;
    let delivering = false;
    let linkedThread;
    let sessionId;
    async function forwardUpdate(update, followSignal) {
      const resultThread = await firstDelivery.promise;
      if (!resultThread) return;
      await postResult(resultThread, update, followSignal, undefined, async () => {
        if (!accepting || signal.aborted || followSignal.aborted) return false;
        try { await authorize(true); } catch { return false; }
        return !signal.aborted && !followSignal.aborted
          && (isDispatch || sessionStore.get(resultThread.id) === result.sessionId);
      });
    }
    let denied = false;
    async function authorizeInteraction(isObsolete = () => false) {
      try {
        return await authorize();
      } catch (error) {
        if ((!isDispatch || !delivering) && !isObsolete()) {
          denied = error instanceof RoutineDeniedError;
          await abort(error);
        }
        throw error;
      }
    }
    function interactionThread() {
      if (!isDispatch || !firstDelivery || !delivering) return thread;
      return linkedThread ?? firstDelivery.promise.then(async (target) => {
        if (target) await authorizeInteraction();
        return target;
      });
    }
    let result;
    try {
      result = await executor.runTurn({
        prompt: task.prompt,
        ...(model ? { model } : {}),
        sessionId: null,
        workingDirectory: config.workingDirectory,
        contextEnvironment: {
          PIPA_MESSAGE_CHANNEL: "slack",
          PIPA_CURRENT_SLACK_CHANNEL_ID: channelId,
          PIPA_CURRENT_SLACK_THREAD_TS: threadTs ?? "",
          PIPA_REQUESTER_SLACK_USER_ID: requesterId,
        },
        signal,
        onSession: (id) => {
          sessionId = id;
          return onSession?.(id);
        },
        onInteraction: async (interaction) => {
          const target = await interactionThread();
          if (!target || interaction.signal.aborted) return { type: "cancelled" };
          let expired = false;
          if (!isDispatch && firstDelivery) interaction.settled?.then(() => { expired = true; });
          return interactions.onInteraction({
            thread: target,
            async beforePost() {
              try {
                if (mappedThreads(interaction.sessionId).length) return;
                const matches = (await taskStore.list()).filter(task => ["Running", "Review"].includes(task.status) && task.sessionId === interaction.sessionId);
                if (matches.length !== 1) return;
                return async key => {
                  try {
                    if (mappedThreads(interaction.sessionId).length === 0 && allowedThread(key, await loadCurrentConfig())) await retainThread(matches[0], key);
                  } catch { options.warn?.("Could not retain the task Slack interaction thread."); }
                };
              } catch { options.warn?.("Could not read tasks for Slack thread association."); }
            },
            authorize: () => authorizeInteraction(() => !isDispatch && firstDelivery && (delivering || expired)),
            ...(isDispatch && firstDelivery ? { resolveThread: interactionThread, reauthorizeSubmission: true } : {}),
            loadAllowedUserIds: async (current) => (isDispatch ? current : await loadConfig(paths.config)).allowedSlackUserIds ?? [],
          }, interaction);
        },
        onPermissionReplied: interactions.onPermissionReplied,
        onPermissionsReconciled: interactions.onPermissionsReconciled,
        ...(firstDelivery ? {
          waitForFirstResponse: true,
          onResponse: forwardUpdate,
          ...(isDispatch
            ? { onError: (error, followSignal) => forwardUpdate({ text: `${config.botName} failed: ${safeError(error)}` }, followSignal) }
            : { initialInteractionsOnly: true }),
        } : {}),
      });
    } catch (error) {
      delivering = true;
      firstDelivery?.resolve(null);
      if (!isDispatch && firstDelivery && sessionId) await executor.retireRoutineObserver?.(sessionId);
      if (denied) return destinationDenied;
      if (signal.aborted) throw error;
      return { status: "failed", errorCode: "executor_failed",
        errorSummary: isDispatch ? safeError(error) || "OpenCode execution failed." : "Routine execution failed." };
    }
    const outcome = { status: "succeeded", ...(isDispatch ? { sessionId: result.sessionId } : {}) };
    delivering = true;
    try {
      await authorize();
      signal.throwIfAborted();
      const files = isDispatch ? result.files ?? [] : [];
      if (isDispatch && !result.text?.trim() && !result.slackCard && !files.length) {
        return { ...outcome, status: "failed", errorCode: "no_result", errorSummary: "OpenCode returned no result to deliver." };
      }
      const bindResult = async (message) => {
        const resultThreadTs = threadTs ?? message?.id;
        if (isDispatch && !resultThreadTs) throw new Error("Slack did not return a result message.");
        if (!resultThreadTs || (!isDispatch && !result.sessionId)) return;
        const key = slackDestinationId({ channelId, threadTs: resultThreadTs });
        const resultThread = chat.thread(key);
        if (isDispatch) outcome.threadUrl = new URL(`/archives/${channelId}/p${resultThreadTs.replace(".", "")}`, slackAuth.url || "https://app.slack.com").href;
        if (result.sessionId) {
          const previous = await bindSession(key, result.sessionId);
          try {
            await resultThread.subscribe();
            linkedThread = resultThread;
            firstDelivery?.resolve(resultThread);
          } finally {
            if (!isDispatch && firstDelivery && threadTs && previous && previous !== result.sessionId) await executor.retireRoutineObserver?.(previous);
          }
        }
        return resultThread;
      };
      let resultThread;
      const message = await postResult(thread, files.length ? { text: result.text || "Files from this OpenCode run." } : result, signal,
        isDispatch ? async (firstMessage) => {
          resultThread = await bindResult(firstMessage);
          return resultThread;
        } : undefined);
      if (isDispatch) {
        signal.throwIfAborted();
        if (!resultThread) throw new Error("Slack did not return a result message.");
        if (files.length) {
          await authorize();
          signal.throwIfAborted();
          // Empty Markdown tells Chat SDK this is a file-only reply.
          await resultThread.post({ markdown: "", files });
        }
      } else {
        await bindResult(message);
      }
    } catch (error) {
      if (signal.aborted || error instanceof PipaStoppedError) throw error;
      if (error instanceof RoutineDeniedError) return { ...outcome, ...destinationDenied };
      return { ...outcome, status: "failed", errorCode: "delivery_failed",
        errorSummary: outcome.threadUrl ? "Slack result posted, but delivery or thread setup was incomplete."
          : isDispatch ? "Slack result delivery failed." : "Routine result delivery failed." };
    } finally {
      firstDelivery?.resolve(null);
      if (!isDispatch && firstDelivery && !linkedThread && sessionId) await executor.retireRoutineObserver?.(sessionId);
    }
    return outcome;
  }

  function authorizeDestination(destination, current) {
    try {
      return assertRoutineDestinationAllowed(destination, current.allowedSlackChannelIds ?? []);
    } catch {
      throw new RoutineDeniedError();
    }
  }

  const routinesEnabled = options.routinesEnabled !== false;
  const routineScheduler = routinesEnabled ? (options.createRoutineScheduler ?? createRoutineScheduler)({
    paths,
    intervalMs: options.routineIntervalMs,
    setInterval: options.setRoutineInterval,
    clearInterval: options.clearRoutineInterval,
    now: options.routineNow,
    abortTurn: executor.abortTurn,
    onError: () => process.stderr.write("Pipa routine reconciliation failed.\n"),
    execute: (snapshot, run) => runAndDeliver(snapshot, { ...run, authorize: async (following) => {
      const current = (await loadRoutineState(paths.routines)).routines.find((routine) => routine.id === snapshot.id);
      if (!current || (snapshot.status === "active" && current.status !== "active"
        && !(following && current.status === "completed"))) throw new PipaStoppedError();
      authorizeDestination(snapshot.destination, await loadConfig(paths.config));
    } }),
  }) : null;
  const spokenChannels = new Set();
  const enablingSpokenChannels = new Set();
  const modelPicker = createModelPicker({ chat, botName: config.botName, commands, loadConfig: loadCurrentConfig,
    listModels: async (signal) => {
      const catalog = await executor.listModels({ workingDirectory: config.workingDirectory, signal });
      return catalog.models.map((model) => ({ providerID: model.providerID, modelID: model.id, name: model.name }));
    }, setting: createModelSetting(paths.config), setVoice });
  async function setVoice(event, reply) {
    if (!accepting) return;
    const current = await loadCurrentConfig();
    if (!accepting) return;
    const channelId = event.channel.id.split(":")[1];
    if (!/^[CG][A-Z0-9]+$/u.test(channelId ?? "") || event.channel.isDM || event.channel.channelVisibility === "external"
      || event.adapter?.getChannelVisibility?.(event.channel.id) === "external" || !event.user?.userId || event.user.isBot
      || !isAuthorized(event.channel, { author: event.user }, current)) return reply("You can't change voice replies in this channel.");
    if (spokenChannels.delete(channelId)) return reply("Voice replies are off in this channel.");
    if (enablingSpokenChannels.has(channelId)) return reply("Voice replies are still off while Slack confirms the private notice.");
    enablingSpokenChannels.add(channelId);
    try {
      const disclosure = await reply(`Voice replies are on in this channel. Pipa sends its reply text to Microsoft to generate audio. Run ${commands[0]} voice again to turn it off.`);
      if (!disclosure?.id || disclosure.raw?.ok !== true || !accepting) return;
      const latest = await loadCurrentConfig();
      if (accepting && isAuthorized(event.channel, { author: event.user }, latest)) spokenChannels.add(channelId);
    } catch {
      process.stderr.write("Pipa could not confirm the private spoken-reply notice in Slack.\n");
    } finally {
      enablingSpokenChannels.delete(channelId);
    }
  }
  chat.onAction?.(interactions.onAction);
  chat.onModalSubmit?.("pipa_custom", interactions.onCustomAnswer);

  const finishPendingReactions = async (conversationKey, currentMessage, emoji) => {
    const pending = pendingReactions.get(conversationKey) ?? [];
    if (pending.at(-1)?.message !== currentMessage) return;
    pendingReactions.delete(conversationKey);
    for (const entry of pending) await finishReaction(entry.thread, entry.message, entry.message === currentMessage ? emoji : null);
  };

  async function postReply(thread, result, signal, speak) {
    if (await postResult(thread, result, signal) && result.text) await speak?.(result.text, signal);
  }

  function followCallbacks(thread, message, speak) {
    const allowed = async (signal) => {
      if (!accepting || signal?.aborted) return false;
      const current = await loadCurrentConfig();
      return isAuthorized(thread, message, current);
    };
    return {
      onResponse: async (result, signal) => {
        if (!await allowed(signal)) return;
        await postReply(thread, result, signal, speak);
        if (message) await finishPendingReactions(thread.id, message, "white_check_mark");
      },
      onError: async (error, signal) => {
        if (!await allowed(signal)) return;
        await thread.post(`${config.botName} failed: ${safeError(error)}`);
        if (message) await finishPendingReactions(thread.id, message, "warning");
      },
      onInteraction: (interaction) => interactions.onInteraction({ thread, authorize: async () => {
        if (!await allowed(interaction.signal)) throw new Error("Slack destination is no longer allowed.");
      }, loadAllowedUserIds: async () => (await loadCurrentConfig()).allowedSlackUserIds ?? [] }, interaction),
      onPermissionReplied: interactions.onPermissionReplied,
      onPermissionsReconciled: interactions.onPermissionsReconciled,
    };
  }

  async function dispatch(tasks, { authorize = loadCurrentConfig, requesterId = "" } = {}) {
    dispatchShutdown.signal.throwIfAborted();
    if (!Array.isArray(tasks) || !tasks.length) throw new Error("Provide a non-empty task list.");
    const pending = Promise.all(tasks.map(async (task, index) => {
      const failure = (errorCode, errorSummary) => ({ status: "failed", errorCode, errorSummary });
      if (!task || typeof task.prompt !== "string" || !task.prompt.trim()
        || typeof task.channel !== "string" || !/^[CG][A-Z0-9]+$/u.test(task.channel)) {
        return { index, ...failure("invalid_task", "Invalid prompt or Slack destination.") };
      }
      const destination = { channelId: task.channel };
      const controller = new AbortController();
      const signal = AbortSignal.any([dispatchShutdown.signal, controller.signal]);
      const authorizeTask = async () => {
        signal.throwIfAborted();
        const current = await authorize(signal);
        authorizeDestination(destination, current);
        return current;
      };
      try {
        let sessionId;
        const outcome = await runAndDeliver({ prompt: task.prompt, destination }, {
          authorize: authorizeTask,
          signal, requesterId, isDispatch: true,
          onSession: (id) => { sessionId = id; },
          async abort(reason) {
            controller.abort(reason);
            if (sessionId) await executor.abortTurn?.(sessionId, reason);
          },
        });
        return { index, ...outcome };
      } catch (error) {
        if (signal.aborted) return { index, ...failure("aborted", "Dispatch was stopped.") };
        return { index, ...failure("dispatch_failed", "Dispatch could not complete.") };
      }
    }));
    dispatches.add(pending);
    try { return await pending; }
    finally { dispatches.delete(pending); }
  }

  const voiceTranscriber = options.transcribeVoice ? undefined : createVoiceTranscriber(paths.directory);
  const handle = async (thread, message, subscribe) => {
    const attachments = message.attachments ?? [];
    const isVoice = (_, index) => message.raw?.files?.[index]?.subtype === "slack_audio";
    const voiceNotes = attachments.filter(isVoice);
    const allowed = (current) => isAuthorized(thread, message, current)
      && !shouldIgnore(thread, message, current, voiceNotes.length)
      && (!current.mentionOnly || subscribe || message.isMention);
    if (!accepting || !allowed(config)) return;
    let messageText = subscribe || message.isMention ? stripMention(message.text) : (message.text ?? "").trim();
    // Chat SDK can turn the leading bot mention into its display name.
    const botMention = `<@${thread.adapter?.botUserId}>`;
    const rawText = message.raw?.text?.trimStart();
    if (rawText?.startsWith(botMention)) {
      const request = rawText.slice(botMention.length).trim();
      if (richSlackReply.test(request)) messageText = request;
    }
    const missingLinks = (message.links ?? []).map((link) => link.url)
      .filter((url) => typeof url === "string" && !messageText.split(/\s+/u).includes(url));
    const prompt = missingLinks.length ? `${messageText}\n\nFull links:\n${[...new Set(missingLinks)].join("\n")}` : messageText;
    if (!prompt && !voiceNotes.length) return;
    const currentTs = message.raw?.ts ?? message.id;
    const threadTs = message.raw?.thread_ts;
    const existingThread = Boolean(threadTs && currentTs && threadTs !== currentTs);
    const authorize = async (signal) => {
      signal?.throwIfAborted();
      if (!accepting) throw new PipaStoppedError();
      const current = await withTimeout(loadCurrentConfig(), undefined, "", signal);
      if (!allowed(current)) throw new Error("Slack destination or requester is no longer allowed.");
      return current;
    };
    if (!message.author?.isBot && rawText?.startsWith(botMention)) {
      const command = /^\s*dispatch:\s*([\s\S]*)$/iu.exec(rawText.slice(botMention.length));
      if (command) {
        if (!await authorize().catch(() => null)) return;
        let tasks;
        const input = command[1].trim();
        const json = /^(?<fence>`{1,3})\s*([\s\S]*?)\s*\k<fence>$/u.exec(input)?.[2] ?? input;
        try { tasks = JSON.parse(json.replace(/&(amp|lt|gt);/gu, (_, entity) => ({ amp: "&", lt: "<", gt: ">" })[entity])); } catch {}
        try {
          if (!Array.isArray(tasks) || !tasks.length) {
            await thread.post('Mention the bot, type `dispatch:`, then paste the task list as code: `[{"channel":"C123","prompt":"Task instructions"}]`.');
            return;
          }
          const results = await dispatch(tasks.map((task) => ({ channel: task?.channel, prompt: task?.prompt })), {
            authorize, requesterId: message.author.userId,
          });
          if (!await authorize().catch(() => null)) return;
          const summary = results.map(({ index, threadUrl, status, errorSummary }) => {
            const label = `Task ${index + 1}`;
            const detail = (errorSummary ?? status).replace(/[&<>]/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]);
            return `${threadUrl ? `<${threadUrl}|${label}>` : label}: ${detail}`;
          });
          for (const raw of splitSlackMarkdown(summary.join("\n"))) await thread.post({ raw });
        } catch {
          process.stderr.write("Pipa could not deliver a Slack dispatch summary.\n");
        }
        return;
      }
    }
    if (subscribe) await thread.subscribe();
    const modelAttachments = voiceNotes.length ? attachments.filter((attachment, index) => !isVoice(attachment, index)) : attachments;
    if (modelAttachments.some(({ size }) => size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES))) {
      await thread.post("Pipa can read files up to 10 MiB each.");
      return;
    }
    if (!accepting) return;

    let voiceReplyPending = voiceNotes.length > 0;
    const speak = voiceReplyPending ? async (text, signal) => {
      if (!voiceReplyPending) return;
      voiceReplyPending = false;
      const channelId = thread.id.split(":")[1];
      if (!spokenChannels.has(channelId)) return;
      try {
        await authorize(signal);
        if (!accepting || signal?.aborted || !spokenChannels.has(channelId)
          || thread.adapter.getChannelVisibility?.(thread.id) === "external") return;
        const data = await (options.synthesizeVoice ?? synthesizeVoice)(text, signal);
        await authorize(signal);
        if (!accepting || signal?.aborted || !spokenChannels.has(channelId)) return;
        await thread.post({ markdown: "", files: [{ filename: "voice-reply.mp3", data }] });
      } catch (error) {
        if (!signal?.aborted) process.stderr.write(error instanceof VoiceSetupError
          ? `${error.message}\n` : "Pipa could not deliver a spoken Slack reply.\n");
      }
    } : undefined;
    await react(thread, message, "eyes");
    const pending = pendingReactions.get(thread.id) ?? [];
    pending.push({ thread, message });
    pendingReactions.set(thread.id, pending);
    try {
      const interactionContext = { thread, authorizeOwner: () => authorize() };
      const result = await runner.enqueue(thread.id, {
        prepareTurn: async (signal) => {
          const current = await authorize(signal);
          if (!voiceNotes.length) return { prompt, defaultModel: current.defaultModel };
          const transcripts = [];
          try {
            for (const note of voiceNotes) {
              signal.throwIfAborted();
              const data = await withTimeout(note.fetchData(), undefined, "", signal);
              const transcript = (await (voiceTranscriber
                ? voiceTranscriber.transcribe(data, signal, async (setupSignal) => {
                  await authorize(setupSignal);
                  setupSignal.throwIfAborted();
                  await thread.post("Pipa is downloading its Whisper model for local voice transcription. I’ll transcribe this clip once it’s ready.");
                })
                : options.transcribeVoice(data, signal)))?.trim();
              if (!transcript) throw new Error();
              transcripts.push(transcript);
            }
          } catch (error) {
            signal.throwIfAborted();
            if (voiceTranscriber && error instanceof VoiceSetupError) throw error;
            throw new Error("I couldn't transcribe the Slack voice note. Try recording it again or send it as text.");
          }
          const latest = await authorize(signal);
          return { prompt: [prompt, `Voice note transcript:\n${transcripts.join("\n\n")}`].filter(Boolean).join("\n\n"),
            defaultModel: latest.defaultModel };
        },
        attachments: modelAttachments,
        workingDirectory: config.workingDirectory,
        contextEnvironment: slackContext(thread, message),
        onSession: () => undefined,
        beforeLocationRetry: async (_metadata, signal) => {
          await authorize(signal);
          void Promise.resolve().then(() => thread.post("The old working folder is no longer available.")).catch(() => undefined);
        },
        onInteraction: (interaction) => interactions.onInteraction(interactionContext, interaction),
        onPermissionReplied: interactions.onPermissionReplied,
        onPermissionsReconciled: interactions.onPermissionsReconciled,
        ...(executor.capabilities?.backgroundResponses ? followCallbacks(thread, message, speak) : {}),
        startTyping: () => thread.startTyping("Working on it..."),
        deliver: async (result, signal) => {
          if (existingThread) await authorize(signal);
          await postReply(thread, result, signal, speak);
        },
        deliverFailure: async (error, signal) => {
          if (signal?.aborted) return;
          if (existingThread || voiceNotes.length) {
            try { await authorize(signal); } catch { return; }
          }
          return thread.post(error instanceof PipaRestartingError
          ? `${config.botName} is restarting. I'll post here when it's ready.`
          : error instanceof PipaStoppedError
          ? `${config.botName} was stopped. It won't respond until it starts again.`
          : `${config.botName} failed: ${safeError(error)}`);
        },
      });
      if (result.superseded) return;
      if (result.pending) return;
      await finishPendingReactions(thread.id, message, result.error instanceof PipaStoppedError ? null : result.error ? "warning" : "white_check_mark");
    } catch (error) {
      await finishPendingReactions(thread.id, message, "warning");
      process.stderr.write("Pipa could not complete or deliver a Slack turn.\n");
    }
  };

  chat.onNewMention((thread, message) => { void handle(thread, message, true); });
  chat.onSubscribedMessage((thread, message) => { void handle(thread, message, false); });
  const stop = (reason = new PipaStoppedError()) => {
    if (!accepting) return;
    accepting = false;
    voiceTranscriber?.stop();
    dispatchShutdown.abort(reason);
    modelPicker.close();
    routineScheduler?.stop(reason);
    runner.close(reason);
    executor.stopAll(reason);
  };
  const cancelled = () => stop();
  options.signal?.addEventListener("abort", cancelled, { once: true });
  try {
    options.signal?.throwIfAborted();
    await state.connect();
    options.signal?.throwIfAborted();
    for (const conversationKey of sessionStore.keys()) {
      await chat.thread(conversationKey).subscribe();
      options.signal?.throwIfAborted();
    }
    await withTimeout(chat.initialize(), options.startupTimeoutMs, "Slack Socket Mode startup timed out.", options.signal);
    options.signal?.throwIfAborted();
    await routineScheduler?.start();
    options.signal?.throwIfAborted();
  } catch (error) {
    options.signal?.removeEventListener("abort", cancelled);
    modelPicker.close();
    routineScheduler?.stop(error);
    await routineScheduler?.drain();
    await withTimeout(interactions.close(), options.shutdownTimeoutMs ?? 15_000, "Interaction shutdown timed out.").catch(() => undefined);
    executor.stopAll();
    await withTimeout(chat.shutdown(), options.shutdownTimeoutMs ?? 15_000, "Slack shutdown timed out.").catch(() => undefined);
    server?.stop();
    await withTimeout(server?.wait(), options.shutdownTimeoutMs ?? 15_000, "OpenCode shutdown timed out.").catch(() => undefined);
    throw error;
  }

  return {
    dispatch,
    task: tasks.task,
    taskReview: interactions.taskReview,
    listTaskView,
    server: server ? { baseUrl: server.baseUrl, owned: server.owned } : null,
    async wait() {
      try {
        return await (server?.wait() ?? new Promise(() => undefined));
      } catch (error) {
        stop(error);
        throw error;
      }
    },
    stop,
    async acknowledgeRestart(destination) {
      if (!destination?.messageTs) return;
      const key = slackDestinationId(destination);
      const pending = pendingReactions.get(key);
      const index = pending?.findIndex((entry) => entry.message.id === destination.messageTs) ?? -1;
      if (index === -1) return;
      const [entry] = pending.splice(index, 1);
      if (pending.length === 0) pendingReactions.delete(key);
      await withTimeout(finishReaction(entry.thread, entry.message, "white_check_mark"), 2_000,
        "Slack restart acknowledgment timed out.", options.signal).catch(() => undefined);
    },
    async postRestartReady(destination) {
      assertRoutineDestinationAllowed(destination, config.allowedSlackChannelIds ?? []);
      return chat.thread(slackDestinationId(destination)).post(`${config.botName} restarted and is ready.`);
    },
    async shutdown() {
      options.signal?.removeEventListener("abort", cancelled);
      stop();
      await tasks.close();
      try {
        await withTimeout((async () => {
          await interactions.close();
          await modelPicker.drain();
          await routineScheduler?.drain();
          await Promise.allSettled([...dispatches]);
          await runner.drain();
          await voiceTranscriber?.drain();
          await executor.drain?.();
          await chat.shutdown();
          server?.stop();
          await server?.wait();
        })(), options.shutdownTimeoutMs ?? 15_000, "Pipa shutdown timed out.");
      } finally {
        server?.stop();
      }
    },
  };
}

export function createPipaSlackAdapter(options, drainTimeoutMs = 3_000) {
  const adapter = createSlackAdapter(options);
  const slashCommand = adapter.handleSlashCommand.bind(adapter);
  const commands = slackCommandNames(options.userName ?? "Pipa");
  adapter.handleSlashCommand = async (params, context) => {
    if (!adapter.chat || !commands.includes(params.get("command")) || params.get("text")?.trim() !== "model") return slashCommand(params, context);
    // The pinned SDK awaits users.info before dispatch. Picker authorization needs
    // only envelope IDs; optional profile enrichment must not expire the trigger.
    const userId = params.get("user_id") ?? "";
    adapter.chat.processSlashCommand({
      command: params.get("command"), text: params.get("text"),
      user: { userId, userName: params.get("user_name") || userId, fullName: params.get("user_name") || userId, isBot: false, isMe: false },
      adapter, raw: Object.fromEntries(params), triggerId: params.get("trigger_id") || undefined,
      channelId: params.get("channel_id") ? `slack:${params.get("channel_id")}` : "",
    }, context);
    return new Response("", { status: 200 });
  };
  const route = adapter.routeSocketEvent.bind(adapter);
  const disconnect = adapter.disconnect.bind(adapter);
  const startSocketMode = adapter.startSocketMode.bind(adapter);
  const pending = new Set();
  let disconnecting;
  // SDK auth may settle after shutdown; do not create a socket in that case.
  adapter.startSocketMode = (...args) => disconnecting ? Promise.resolve() : startSocketMode(...args);
  // The pinned adapter's async EventEmitter listener neither observes route
  // rejections nor drains acknowledgments before closing its Socket Mode client.
  adapter.routeSocketEvent = (body, eventType, ack, options, retryNum) => {
    if (disconnecting) return Promise.resolve();
    const task = (async () => {
      try {
        await route(body, eventType, async (response) => {
          // shortcut: 19 KiB stalls live Slack; keep 12 KiB until larger replies pass live trials.
          while (response?.options?.length && Buffer.byteLength(JSON.stringify(response)) > 12 * 1024) response.options.pop();
          await ack(response);
        }, options, retryNum);
      } catch {
        // SDK errors can contain payloads/tokens; keep diagnostics credential-free.
        adapter.logger.error("Pipa Slack Socket Mode event failed.");
      }
    })();
    pending.add(task);
    void task.then(() => pending.delete(task));
    return task;
  };
  adapter.disconnect = () => disconnecting ??= (async () => {
    // Stop ingress before draining; otherwise a new envelope can arrive while
    // SocketModeClient.disconnect() is closing the WebSocket and fail its ack.
    adapter.socketClient?.removeAllListeners("slack_event");
    try {
      await withTimeout(Promise.all([...pending]), drainTimeoutMs, "Slack acknowledgment drain timed out.");
    } catch {
      adapter.logger.error("Pipa Slack acknowledgment drain timed out.");
    } finally {
      await disconnect();
    }
  })();
  return adapter;
}

export function createPendingInteractions(allowedUserIds = [], listTasks = async () => []) {
  const pending = new Map();
  const permissionRequests = new Map();
  const tails = new Map();

  async function onInteraction(context, interaction) {
    const token = randomUUID().replaceAll("-", "");
    const entry = {
      token,
      type: interaction.type,
      request: interaction.request,
      sessionId: interaction.sessionId,
      requestId: interaction.request.requestID ?? interaction.request.requestId ?? interaction.request.id,
      questionIndex: 0,
      answers: [],
      formAnswer: Object.create(null),
      resolve: null,
      threadId: context.thread.id,
      loadAllowedUserIds: context.loadAllowedUserIds,
      authorize: context.authorize,
      authorizeOwner: context.authorizeOwner ?? context.authorize,
      native: typeof interaction.submit === "function",
    };
    entry.choose = async (value, user, authorizeOwner) => {
      if (entry.busy || entry.decision !== undefined) return;
      entry.busy = true;
      try {
        const submitted = await interaction.submit?.(value, authorizeOwner ?? (context.reauthorizeSubmission ? () => canRespond(entry, user) : undefined));
        if (submitted === false) return false;
        if (!interaction.signal.aborted && entry.decision === undefined) {
          if (authorizeOwner && entry.type === "question" && value.type === "answer") entry.answers = value.answers;
          entry.resolve(value);
          return true;
        }
      } catch {
        if (entry.decision !== undefined || interaction.signal.aborted) return;
        entry.questionIndex = 0;
        entry.error = "OpenCode rejected or could not confirm this response. Edit your answer and retry.";
        await entry.message?.edit();
        if (authorizeOwner) throw new Error(entry.error);
      } finally { entry.busy = false; }
    };
    const decision = new Promise((resolve, reject) => {
      const abort = () => { entry.decision ??= { type: "stopped" }; reject(interaction.signal.reason); };
      entry.resolve = (value) => {
        if (entry.decision !== undefined) return;
        entry.decision = value;
        interaction.signal.removeEventListener("abort", abort);
        resolve(value);
      };
      if (interaction.signal.aborted) abort();
      else interaction.signal.addEventListener("abort", abort, { once: true });
    });
    // A queued card can be cancelled before its predecessor releases the thread.
    void decision.catch(() => undefined);
    pending.set(token, entry);
    // Native settlement is independent of the responder callback (another client
    // may answer or a location reload may cancel while this card is queued).
    interaction.settled?.then(() => entry.resolve({ type: "cancelled" }), () => entry.resolve({ type: "cancelled" }));
    const requestId = interaction.request.requestID ?? interaction.request.requestId ?? interaction.request.id;
    const permissionKey = interaction.type === "permission" && requestId ? `${interaction.sessionId}:${requestId}` : null;
    if (permissionKey) permissionRequests.set(permissionKey, entry);
    let conversationKey;
    let release;
    function queueThread(id) {
      release?.();
      conversationKey = id;
      const previous = tails.get(id) ?? Promise.resolve();
      const tail = Promise.withResolvers();
      tails.set(id, tail.promise);
      release = () => {
        // A cancelled card can finish early without releasing cards behind its predecessor.
        void previous.then(() => {
          tail.resolve();
          if (tails.get(id) === tail.promise) tails.delete(id);
        });
      };
      return Promise.race([previous, decision]);
    }
    function changeDestination(target) {
      if (!target || target.id === conversationKey || entry.decision !== undefined) return target;
      return queueThread(target.id).then(async () => {
        if (entry.decision === undefined) await entry.authorize?.();
        return target;
      });
    }
    try {
      await queueThread(context.thread.id);
      if (entry.decision === undefined) {
        await entry.authorize?.();
        const retainReceipt = await context.beforePost?.();
        entry.message = await postInteraction(context.thread, entry, context.resolveThread && (() => {
          const target = context.resolveThread();
          return target?.then ? target.then(changeDestination) : changeDestination(target);
        }));
        if (!entry.message) entry.resolve({ type: "cancelled" });
        else {
          if (entry.threadId.endsWith(":")) entry.threadId += entry.message.id;
          await retainReceipt?.(entry.threadId);
        }
        if (interaction.signal.aborted) throw interaction.signal.reason;
      }
      const result = await decision;
      await submit(entry, result);
      return result;
    } finally {
      if (!entry.submitted) {
        entry.resolve?.({ type: "stopped" });
        await submit(entry, { type: "stopped" }).catch(() => undefined);
      }
      pending.delete(token);
      if (permissionKey) permissionRequests.delete(permissionKey);
      release();
    }
  }

  function onPermissionReplied({ sessionId, requestId, reply }) {
    const entry = permissionRequests.get(`${sessionId}:${requestId}`);
    if (entry?.native) return;
    entry?.resolve?.(reply === "reject" ? { type: "reject" } : { type: "reply", reply });
  }

  function onPermissionsReconciled({ sessionId, requestIds }) {
    for (const entry of permissionRequests.values()) {
      if (!entry.native && entry.sessionId === sessionId && !requestIds.has(entry.requestId)) entry.resolve?.({ type: "cancelled" });
    }
  }

  async function close() {
    const entries = [...pending.values()];
    for (const entry of entries) entry.resolve?.({ type: "stopped" });
    await Promise.all(entries.map((entry) => submit(entry, { type: "stopped" })));
  }

  async function onAction(event) {
    const token = interactionToken(event);
    const entry = pending.get(token);
    if (!entry) return;
    if ((event.threadId ?? event.thread?.id) !== entry.threadId) return;
    if (entry.busy || entry.decision !== undefined) return;
    if (!await canRespond(entry, event.user)) return;
    if (entry.busy || entry.decision !== undefined) return;
    if (event.actionId === `pipa_details_${entry.token}`) {
      await entry.message?.edit();
      return;
    }
    if (event.actionId?.startsWith("pipa_dismiss_")) {
      await entry.choose({ type: "stop" }, event.user);
      return;
    }
    if (entry.type === "permission") {
      const reply = String(event.value ?? "").split(".")[1];
      if (!["once", "always", "reject"].includes(reply)) return;
      const selectedBy = displayName(event.user?.fullName ?? event.user?.userName);
      await entry.choose(reply === "reject" ? { type: "reject", ...(selectedBy ? { selectedBy } : {}) } : { type: "reply", reply, ...(selectedBy ? { selectedBy } : {}) }, event.user);
      return;
    }
    if (event.actionId?.startsWith("pipa_custom_")) {
      const question = currentQuestion(entry);
      if (question.unsupported || question.completed || question.url) return;
      await event.openModal?.(Modal({ callbackId: "pipa_custom", privateMetadata: `${token}.${entry.questionIndex}`, title: "Custom answer", submitLabel: "Submit", children: [TextInput({ id: "answer", label: question.numbered ? "Choice numbers (comma-separated for multiple)" : question.multiple ? "Answer (replaces checkbox selections)" : "Answer", optional: question.required === false, multiline: !question.numbered && (!question.field || question.field.type === "string" || question.field.type === "multiselect") })] }));
      return;
    }
    if (!["question", "form"].includes(entry.type)) return;
    const question = currentQuestion(entry);
    if (question.unsupported) return;
    if (entry.type === "form" && event.actionId === `pipa_finished_${entry.token}_${entry.questionIndex}` && question.url) {
      entry.formAnswer[question.field.key] = true;
      await advance(entry, event.user);
      return;
    }
    if (question.url) return;
    if (event.actionId === `pipa_skip_${entry.token}_${entry.questionIndex}` && question.required === false) {
      entry.answers[entry.questionIndex] = null;
      if (entry.type === "form") delete entry.formAnswer[question.field.key];
      await advance(entry, event.user);
      return;
    }
    if (event.actionId?.startsWith("pipa_select_")) {
      const answers = selectedAnswers(event, entry);
      if (!answers.length) return;
      entry.answers[entry.questionIndex] = answers;
      return;
    }
    if (event.actionId?.startsWith("pipa_submit_")) {
      if (question.completed) { await entry.choose({ type: "answer", answer: question.answer }, event.user); return; }
      // Submit carries the current UI state even if earlier selection events arrive late.
      const values = event.raw?.state?.values;
      const blockId = `pipa_question_${entry.token}_${entry.questionIndex}`;
      if (values && !Object.hasOwn(values, blockId)) return;
      const selection = values?.[blockId]?.[`pipa_select_${entry.token}`];
      if (selection) entry.answers[entry.questionIndex] = selectedAnswers(event, entry, selection);
      if (!entry.answers[entry.questionIndex]?.length && !(selection && question.multiple && question.required === false)) return;
      if (entry.type === "form") {
        const answers = entry.answers[entry.questionIndex].map(option => typeof option === "string" ? option : option.value ?? option.label);
        entry.formAnswer[question.field.key] = question.multiple ? answers : answers[0];
      }
      await advance(entry, event.user);
      return;
    }
  }

  async function onCustomAnswer(event) {
    const entry = pending.get(String(event.privateMetadata ?? "").split(".")[0]);
    if (!entry) return;
    if (event.relatedThread?.id !== entry.threadId) return;
    if (entry.busy || entry.decision !== undefined || !["question", "form"].includes(entry.type)) return;
    if (!await canRespond(entry, event.user)) return;
    if (entry.busy || entry.decision !== undefined) return;
    if (event.privateMetadata !== `${entry.token}.${entry.questionIndex}`) return;
    const question = currentQuestion(entry);
    if (question.unsupported || question.completed || question.url || !(question.custom || question.numbered || !question.options?.length)) return;
    const answer = question.required === undefined ? event.values?.answer?.trim() : event.values?.answer ?? "";
    if (!answer && question.required !== false) return { action: "errors", errors: { answer: "Enter an answer." } };
    try {
      const value = textAnswer(question, answer);
      if (entry.type === "form") entry.formAnswer[question.field.key] = value;
      else {
        const values = question.multiple ? value : [value];
        entry.answers[entry.questionIndex] = question.numbered
          ? values.map(value => question.options.find(option => (typeof option === "string" ? option : option.value ?? option.label) === value) ?? value) : values;
      }
    } catch (error) { return { action: "errors", errors: { answer: error.message } }; }
    await advance(entry, event.user);
  }

  async function advance(entry, user) {
    if (entry.type === "form") {
      const fieldIndex = entry.questionIndex++;
      for (const field of entry.request.fields.slice(fieldIndex + 1)) if (field?.key) delete entry.formAnswer[field.key];
      entry.error = undefined;
      const question = currentQuestion(entry);
      if (question.completed) {
        const selectedBy = displayName(user?.fullName ?? user?.userName);
        if (await entry.choose({ type: "answer", answer: question.answer, ...(selectedBy ? { selectedBy } : {}) }, user) === false) {
          entry.questionIndex = fieldIndex;
          delete entry.formAnswer[entry.request.fields[fieldIndex]?.key];
          delete entry.answers[fieldIndex];
        }
      } else await entry.message?.edit();
      return;
    }
    if (++entry.questionIndex === (entry.request.questions?.length ?? 1)) {
      const selectedBy = displayName(user?.fullName ?? user?.userName);
      const answers = entry.answers.map(values => values?.map(answer => typeof answer === "string" ? answer : answer.value ?? answer.label) ?? null);
      await entry.choose({ type: "answer", answers, ...(selectedBy ? { selectedBy } : {}) }, user);
    }
    else entry.message?.edit();
  }

  async function canRespond(entry, user) {
    let currentAllowedUserIds = allowedUserIds;
    try {
      const current = await entry.authorize?.();
      if (entry.loadAllowedUserIds) currentAllowedUserIds = await entry.loadAllowedUserIds(current);
    } catch {
      return false;
    }
    if (!Array.isArray(currentAllowedUserIds)) return false;
    const userId = user?.userId ?? user?.id;
    return !currentAllowedUserIds.length || currentAllowedUserIds.includes(userId);
  }

  // This projection is for the already authenticated local profile owner only.
  // Slack callbacks retain their separate Slack user and thread checks.
  const isPending = entry => entry.native && entry.decision === undefined && entry.requestId && entry.sessionId;
  const attributedTask = (tasks, entry) => {
    const matches = tasks.filter(task => ["Running", "Review"].includes(task.status) && task.sessionId === entry.sessionId);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const taskReview = {
    async list() {
      const tasks = await listTasks();
      return [...pending.values()].filter(isPending).flatMap(entry => {
        const task = attributedTask(tasks, entry);
        return task ? [{ taskId: task.id, type: entry.type, sessionId: entry.sessionId, request: { ...entry.request, id: entry.requestId }, ...(entry.busy ? { busy: true } : {}) }] : [];
      });
    },
    async reply(taskId, { type, sessionId, requestId, decision }) {
      const stale = () => new Error("This task request is no longer pending or eligible. Refresh and try again.");
      const candidates = [...pending.values()].filter(entry => isPending(entry) && entry.type === type && entry.sessionId === sessionId && entry.requestId === requestId);
      if (candidates.length !== 1) throw stale();
      const entry = candidates[0];
      const eligible = async () => {
        try {
          await entry.authorizeOwner?.();
          return attributedTask(await listTasks(), entry)?.id === taskId && entry.decision === undefined;
        } catch { return false; }
      };
      if (entry.busy || !await eligible() || !isPending(entry) || entry.busy) throw stale();
      let value;
      if (decision?.type === "reject") value = { type: type === "permission" ? "reject" : "stop" };
      else if (type === "permission" && decision?.type === "reply" && ["once", "always"].includes(decision.reply)) value = { type: "reply", reply: decision.reply };
      else if (type === "form" && decision?.type === "answer" && decision.answer && typeof decision.answer === "object" && !Array.isArray(decision.answer)) value = { type: "answer", answer: decision.answer };
      else if (type === "question" && decision?.type === "answer" && Array.isArray(decision.answers) && decision.answers.every(answers => Array.isArray(answers) && answers.every(answer => typeof answer === "string"))) value = { type: "answer", answers: decision.answers };
      else throw new Error("Invalid OpenCode request decision.");
      if (await entry.choose(value, undefined, eligible) !== true) throw stale();
    },
  };
  return { onInteraction, onPermissionReplied, onPermissionsReconciled, onAction, onCustomAnswer, close, taskReview };
}

async function submit(entry, decision) {
  // A card already being posted still needs settlement after its receipt arrives.
  if (entry.submitted || !entry.message) return;
  entry.submitted = true;
  if (decision?.type === "cancelled" || decision?.type === "stopped") {
    await entry.message?.delete?.();
    return;
  }
  await entry.message?.edit(decision);
}

function renderSubmitted(entry, decision) {
  let content = "Answered.";
  let title = entry.type === "permission" ? "Permission requested" : entry.type === "form" ? entry.request.title || "OpenCode form" : (entry.request.questions?.[0]?.header || "Question");
  if (decision?.type === "stop") content = "Dismissed.";
  else if (entry.type === "permission") ({ title, content } = permissionOutcome(entry.request, decision));
  else if (entry.type === "form") content = "Form submitted.";
  else {
    const answers = entry.answers.flat().filter(answer => answer !== null && answer !== undefined && answer !== "");
    content = answers.length ? `${decision?.selectedBy ? `${decision.selectedBy} selected` : "Selected"}: ${answers.map((answer) => `“${typeof answer === "string" ? answer : answer.label}”`).join(", ")}.` : "Optional answers left blank.";
  }
  return { title, content };
}

async function postInteraction(thread, entry, resolveThread) {
  let destination = resolveThread ? null : thread;
  const attached = new Set();
  const attachDetails = async () => {
    const question = currentQuestion(entry);
    if (!question.details || attached.has(entry.questionIndex)) { entry.detailsError = undefined; return; }
    await entry.authorize?.();
    destination ??= resolveThread?.();
    if (destination?.then) destination = await destination;
    if (!destination || entry.decision !== undefined) return;
    try {
      await destination.post({ markdown: "Full form details. Use the controls in this thread to answer or dismiss.", files: [{ filename: "form-details.txt", data: Buffer.from(question.details) }] });
      attached.add(entry.questionIndex);
      entry.detailsError = undefined;
    } catch {
      entry.detailsError = "The full details could not be attached. Select Show full details to retry.";
    }
  };
  await attachDetails();
  await entry.authorize?.();
  if (resolveThread) {
    let target = resolveThread();
    if (target?.then) target = await target;
    if (!target || entry.decision !== undefined) return;
    if (destination && destination.id !== target.id) {
      destination = target;
      attached.clear();
      await attachDetails();
      await entry.authorize?.();
    } else destination = target;
  }
  if (!destination || entry.decision !== undefined) return;
  entry.threadId = destination.id;
  const [, channel, threadTs] = destination.id.split(":");
  const client = destination.adapter?.webClient;
  if (!client || !channel) throw new Error("Slack interaction context is unavailable.");
  const message = await client.chat.postMessage({
    channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text: interactionFallback(entry),
    blocks: renderSlackInteraction(entry),
  });
  return {
    id: message.ts,
    edit: async (decision) => {
      if (!decision) await attachDetails();
      await entry.authorize?.();
      return client.chat.update({
      channel,
      ts: message.ts,
      text: decision ? submittedText(entry, decision) : interactionFallback(entry),
      blocks: decision ? renderSlackSubmitted(entry, decision) : renderSlackInteraction(entry),
      });
    },
    delete: () => client.chat.delete({ channel, ts: message.ts }),
  };
}

function renderSlackInteraction(entry) {
  if (entry.type === "permission") {
    const resources = entry.request.patterns ?? entry.request.resources ?? [];
    return [
      slackHeader("Permission requested"),
      ...(entry.error ? [slackText(entry.error)] : []),
      slackText(permissionDetail(entry.request, resources)),
      slackActions([
        slackButton(`pipa_permission_once_${entry.token}`, "Allow once", `${entry.token}.once`, "primary"),
        slackButton(`pipa_permission_always_${entry.token}`, "Always allow", `${entry.token}.always`),
        slackButton(`pipa_permission_reject_${entry.token}`, "Reject", `${entry.token}.reject`, "danger"),
      ]),
    ];
  }
  const question = currentQuestion(entry);
  const dismiss = slackButton(`pipa_dismiss_${entry.token}`, "Dismiss", entry.token, "danger");
  const heading = [slackHeader((question.header || "Question").slice(0, 150)), ...(entry.error ? [slackText(entry.error)] : []),
    ...(entry.detailsError ? [slackText(entry.detailsError)] : []),
    slackText(question.details ? `${(question.question || question.header || "Form").slice(0, 2400)}\n\nFull details are attached as form-details.txt.` : question.question ?? question.header ?? "Choose an answer."),
    ...(question.details && entry.detailsError ? [slackActions([slackButton(`pipa_details_${entry.token}`, "Show full details", entry.token)])] : [])];
  if (question.unsupported) return [...heading, slackActions([dismiss])];
  if (question.completed) return [...heading, slackActions([slackButton(`pipa_submit_${entry.token}`, "Submit form", entry.token, "primary"), dismiss])];
  if (question.url) return [...heading, slackActions([
    ...(question.url.length <= 3000 ? [{ type: "button", action_id: `pipa_external_${entry.token}`, text: { type: "plain_text", text: "Open link" }, url: question.url }]
      : []),
    slackButton(`pipa_finished_${entry.token}_${entry.questionIndex}`, "I finished", entry.token, "primary"), dismiss,
  ])];
  const options = (question.numbered ? [] : question.options ?? []).map((option, index) => ({
    text: { type: "plain_text", text: option.label ?? option },
    value: `${entry.token}.${entry.questionIndex}.${index}`,
  }));
  const selector = options.length && (question.multiple
    ? { type: options.length > 10 ? "multi_static_select" : "checkboxes", action_id: `pipa_select_${entry.token}`, options }
    : { type: options.length > 10 ? "static_select" : "radio_buttons", action_id: `pipa_select_${entry.token}`, options });
  const actions = [
    ...(question.custom || !options.length ? [slackButton(`pipa_custom_${entry.token}`, question.numbered ? "Enter choice numbers" : "Custom answer", entry.token)] : []),
    ...(options.length ? [slackButton(`pipa_submit_${entry.token}`, "Submit", entry.token, "primary")] : []),
    ...(question.required === false ? [slackButton(`pipa_skip_${entry.token}_${entry.questionIndex}`, question.field && Object.hasOwn(question.field, "default") ? "Use default" : "Skip", entry.token)] : []),
    dismiss,
  ];
  const choices = question.numbered ? [slackText(`Enter choice numbers, separated by commas for multiple choices.${question.custom ? " For a custom answer, start with text:." : ""}`),
    ...(question.details ? [] : question.options.map((option, index) => `${index + 1}. ${option.label ?? option}`).join("\n").match(/[\s\S]{1,2900}/gu).map(slackText))] : [];
  return [...heading, ...choices, ...(selector ? [{ ...slackActions([selector]), block_id: `pipa_question_${entry.token}_${entry.questionIndex}` }] : []), slackActions(actions)];
}

function currentQuestion(entry) {
  const question = entry.type === "form" ? formQuestion(entry) : entry.request.questions?.[entry.questionIndex] ?? entry.request;
  const numbered = question.options?.length > 100 || question.options?.some(option => (option.label ?? option).length > 75);
  const details = [question.header, question.question, question.url,
    ...(numbered ? question.options.map((option, index) => `${index + 1}. ${option.label ?? option}`) : [])].filter(Boolean).join("\n\n");
  return { ...question, numbered, ...((question.header?.length > 150 || question.question?.length > 3000 || question.url?.length > 3000 || details.length > 12_000) ? { details } : {}) };
}

function renderSlackSubmitted(entry, decision) {
  const submitted = renderSubmitted(entry, decision);
  return [slackHeader(submitted.title), slackText(submitted.content)];
}

function submittedText(entry, decision) {
  return renderSubmitted(entry, decision).content;
}

function permissionDetail(request, resources) {
  const input = request.tool?.input;
  const tool = request.tool?.name ? [`Tool: ${request.tool.name}`] : [];
  if (request.tool?.name === "read" && input?.filePath) tool.push(`File: ${input.filePath}`);
  if (request.tool?.name === "glob" && input?.pattern) tool.push(`Pattern: ${input.pattern}`);
  return [`Action: ${request.permission ?? request.action ?? "Unknown"}`, ...tool, ...(resources.length ? ["Resources:", ...resources.map((resource) => `- ${resource}`)] : [])].join("\n");
}

function permissionOutcome(request, decision) {
  const action = permissionAction(request);
  const detail = permissionDetail(request, request.patterns ?? request.resources ?? []);
  const actor = decision?.selectedBy ? ` by ${decision.selectedBy}` : "";
  if (decision?.type === "reject") return {
    title: "Permission rejected",
    content: `Rejected${actor}. Blocked ${action}. OpenCode may cancel related requests from the same batch.\n\n${detail}`,
  };
  if (decision?.reply === "always") return {
    title: "Permission allowed",
    content: `Allowed${actor} in this workspace. Pipa will not ask again for matching access.\n\n${detail}`,
  };
  return {
    title: "Permission allowed once",
    content: `Allowed${actor} for this request. Pipa will ask again for later protected access.\n\n${detail}`,
  };
}

function permissionAction(request) {
  const input = request.tool?.input;
  if (request.tool?.name === "read" && input?.filePath) return `\`read ${input.filePath}\``;
  if (request.tool?.name === "glob" && input?.pattern) return `\`glob ${input.pattern}\``;
  return `the ${request.permission ?? request.action ?? "requested"} action`;
}

function interactionFallback(entry) {
  const question = currentQuestion(entry);
  return (question.question ?? question.header ?? "Action required").slice(0, 3000);
}

function slackHeader(text) {
  return { type: "header", text: { type: "plain_text", text: text.slice(0, 150) } };
}

function slackText(text) {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function slackActions(elements) {
  return { type: "actions", elements };
}

function slackButton(actionId, text, value, style) {
  return { type: "button", action_id: actionId, text: { type: "plain_text", text }, value, ...(style ? { style } : {}) };
}

function selectedAnswers(event, entry, action = event.raw?.actions?.find((item) => item.action_id === event.actionId)) {
  const values = action?.selected_options?.map((option) => option.value) ?? [action?.selected_option?.value ?? event.value];
  const question = currentQuestion(entry);
  const prefix = `${entry.token}.${entry.questionIndex}.`;
  return values.flatMap(value => {
    if (typeof value !== "string" || !value.startsWith(prefix)) return [];
    const index = value.slice(prefix.length);
    const option = question.options?.[Number(index)];
    return option !== undefined && String(Number(index)) === index ? [option] : [];
  });
}

function interactionToken(event) {
  const value = String(event.value ?? "").split(".")[0];
  return value || event.actionId?.split("_").at(-1) || "";
}

function displayName(value) {
  const name = String(value ?? "").trim();
  return name ? name[0].toUpperCase() + name.slice(1) : "";
}

export function createConversationRunner({ sessionStore, bindSession = (key, id) => sessionStore.set(key, id), runTurn, abortTurn = async () => undefined, interruptPrevious = () => true }) {
  const latest = new Map();
  const unsettled = new Set();
  let closed = false;
  let closeReason;
  let closing = Promise.resolve();

  function enqueue(conversationKey, input) {
    if (closed && input.deliverFailure) return Promise.resolve(input.deliverFailure(closeReason)).then(() => ({ error: closeReason }));
    if (closed) return Promise.reject(closeReason);
    const previous = latest.get(conversationKey);
    const reason = new Error("Pipa replaced this turn with a newer message.");
    if (interruptPrevious()) previous?.controller.abort(reason);
    const observedMapping = sessionStore.get(conversationKey);
    const turn = {
      controller: new AbortController(),
      generation: (previous?.generation ?? 0) + 1,
      sessionId: previous?.sessionId ?? observedMapping,
      observedMapping,
    };
    latest.set(conversationKey, turn);
    unsettled.add(turn);
    turn.done = execute(conversationKey, turn, previous, input, reason);
    const settled = () => { unsettled.delete(turn); if (latest.get(conversationKey) === turn) latest.delete(conversationKey); };
    void turn.done.then(settled, settled);
    return turn.done;
  }

  async function execute(conversationKey, current, previous, input, abortReason) {
    const { deliver, deliverFailure, startTyping, onSession, ...turn } = input;
    const isLatest = () => !interruptPrevious() || latest.get(conversationKey)?.generation === current.generation;
    const persistSession = async sessionId => {
      // A routine may have rebound the thread since this turn selected its session.
      const isCurrent = () => isLatest() && sessionStore.get(conversationKey) === current.observedMapping;
      if (!isCurrent()) return;
      await bindSession(conversationKey, sessionId, isCurrent);
      if (sessionStore.get(conversationKey) === sessionId) current.observedMapping = sessionId;
    };
    const stopped = async () => {
      const error = closeReason ?? current.controller.signal.reason;
      if (!deliverFailure) throw error;
      await deliverFailure(error, current.controller.signal);
      return { error };
    };
    let result;
    try {
      if (previous) {
        if (previous.sessionId && interruptPrevious()) await Promise.resolve(abortTurn(previous.sessionId, abortReason)).catch(() => undefined);
        await previous.done.catch(() => undefined);
        const mapped = sessionStore.get(conversationKey);
        current.sessionId = mapped === previous.observedMapping ? previous.sessionId ?? mapped : mapped;
        current.observedMapping = mapped;
      }
      if (!isLatest()) return { superseded: true };
      if (closed) throw closeReason;
      try {
        Promise.resolve(startTyping?.()).catch(() => undefined);
      } catch {}
      result = await runTurn({
        ...turn,
        signal: current.controller.signal,
        sessionId: current.sessionId,
        onSession: async (sessionId) => {
          current.sessionId = sessionId;
          await persistSession(sessionId);
          await onSession?.(sessionId, current.controller.signal);
        },
      });
    } catch (error) {
      if (!isLatest()) return { superseded: true };
      error = closed ? closeReason : error;
      if (!deliverFailure) throw error;
      await deliverFailure(error, current.controller.signal);
      return { error };
    }
    if (!isLatest()) return { superseded: true };
    if (current.controller.signal.aborted) return stopped();
    if (result.sessionId) {
      current.sessionId = result.sessionId;
      await persistSession(result.sessionId);
    }
    if (!isLatest()) return { superseded: true };
    if (current.controller.signal.aborted) return stopped();
    if (deliver && !result.pending) await deliver(result, current.controller.signal);
    if (!isLatest()) return { superseded: true };
    if (current.controller.signal.aborted) return stopped();
    return result;
  }

  return {
    enqueue,
    close(reason = new PipaStoppedError()) {
      closed = true;
      closeReason ??= reason;
      const aborts = [];
      for (const turn of unsettled) turn.controller.abort(closeReason);
      for (const turn of latest.values()) {
        if (turn.sessionId && interruptPrevious()) aborts.push(Promise.resolve(abortTurn(turn.sessionId, closeReason)).catch(() => undefined));
      }
      closing = Promise.allSettled(aborts);
    },
    async drain() {
      await closing;
      while (unsettled.size) await Promise.allSettled([...unsettled].map((turn) => turn.done));
    },
  };
}

export async function checkSlackToken(token, fetchImpl = fetch) {
  const botToken = requireToken(token, "Slack bot token", "xoxb-");
  const response = await fetchImpl("https://slack.com/api/auth.test", {
    method: "POST",
    headers: { authorization: `Bearer ${botToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Slack rejected the bot token.");
  const headerScopes = response.headers?.get?.("x-oauth-scopes");
  const grantedScopes = normalizeGrantedScopes(typeof headerScopes === "string" ? headerScopes.split(",") : undefined)
    ?? normalizeGrantedScopes(result.response_metadata?.scopes);
  return grantedScopes === undefined ? result : { ...result, grantedScopes };
}

export async function checkSlackAppToken(token, fetchImpl = fetch) {
  const appToken = requireToken(token, "Slack app token", "xapp-");
  const response = await fetchImpl("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: {
      authorization: `Bearer ${appToken}`,
      "content-type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    if (result.error === "missing_scope") throw new Error("Slack Socket Mode is unavailable. Grant connections:write to the app-level token.");
    throw new Error("Slack rejected the app token.");
  }
  return result;
}

function shouldIgnore(thread, message, config, hasVoiceNote) {
  const allowedSubtypes = config.allowedSlackBotIds?.length ? ["file_share", "bot_message"] : ["file_share"];
  return message.author?.isMe
    || (message.author?.isBot && !config.allowedSlackBotIds?.length)
    || Boolean(message.raw?.subtype && !allowedSubtypes.includes(message.raw.subtype))
    || thread.channel?.isDM
    || thread.channel?.channelVisibility === "external"
    || (!message.text?.trim() && !hasVoiceNote);
}

function isAuthorized(thread, message, config) {
  const channelId = thread.id.split(":")[1];
  const userId = message.author?.userId ?? message.author?.id;
  if (config.allowedSlackChannelIds?.length && !config.allowedSlackChannelIds.includes(channelId)) return false;
  if (message.author?.isBot) return config.allowedSlackBotIds?.includes(message.raw?.bot_id) ?? false;
  if (config.allowedSlackUserIds?.length && !config.allowedSlackUserIds.includes(userId)) return false;
  return true;
}

function normalizeIdList(value) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/u);
  return list.map((item) => String(item).trim()).filter(Boolean);
}

function stripMention(text = "") {
  return text.replace(/(?:<@|@)[UW][A-Z0-9]+>?/u, "").trim();
}

function requireToken(value, label, prefix) {
  const token = String(value ?? "").trim();
  if (!token.startsWith(prefix)) throw new Error(`${label} must start with ${prefix}`);
  return token;
}

function normalizeGrantedScopes(value) {
  if (Array.isArray(value) && value.every((scope) => typeof scope === "string" && scope.trim())) {
    return [...new Set(value.map((scope) => scope.trim()))];
  }
}

function slackContext(thread, message) {
  const [, channelId = "", threadTs = ""] = thread.id.split(":");
  return {
    PIPA_MESSAGE_CHANNEL: "slack",
    PIPA_CURRENT_SLACK_CHANNEL_ID: channelId,
    PIPA_CURRENT_SLACK_THREAD_TS: threadTs,
    PIPA_CURRENT_SLACK_MESSAGE_TS: /^\d+\.\d+$/u.test(message.id ?? "") ? message.id : "",
    PIPA_REQUESTER_SLACK_USER_ID: message.author?.userId ?? message.author?.id ?? "",
  };
}

export function slackDestinationId({ channelId, threadTs }) {
  if (!channelId) throw new Error("A Slack channel ID is required.");
  return `slack:${channelId}:${threadTs ?? ""}`;
}

export async function postResult(thread, { text, files = [], slackCard }, signal, onFirstMessage, canPost) {
  if (signal?.aborted) return;
  if (slackCard && !files.length) {
    if (canPost && !await canPost()) return;
    let message;
    let rejected = false;
    try {
      message = await thread.post(slackCard);
    } catch (error) {
      // Only retry explicit Slack block rejection, never uncertain delivery.
      if (!["invalid_blocks", "invalid_blocks_format"].includes(error?.data?.error ?? error?.cause?.data?.error)) throw error;
      rejected = true;
    }
    if (!rejected) {
      await onFirstMessage?.(message);
      return message;
    }
  }
  if (signal?.aborted) return;
  if (files.length) {
    if (canPost && !await canPost()) return;
    try {
      return await thread.post({ markdown: text, files });
    } catch {
      // A failed adapter call may still have uploaded files, so retry text only.
    }
  }
  if (!text || signal?.aborted) return;
  let firstMessage;
  let destination = thread;
  for (const markdown of splitSlackMarkdown(text)) {
    if (signal?.aborted || (canPost && !await canPost())) return;
    const message = await destination.post({ markdown });
    if (!firstMessage) {
      firstMessage = message;
      if (onFirstMessage) destination = await onFirstMessage(message);
    }
  }
  return firstMessage;
}

function splitSlackMarkdown(text, limit = 3500) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let chunk = "";
  let fence = "";
  const append = (line) => {
    const separator = chunk ? "\n" : "";
    const closing = fence ? `\n${fence}` : "";
    if (chunk && chunk.length + separator.length + line.length + closing.length > limit) {
      chunks.push(chunk + closing);
      chunk = fence ? `${fence}\n${line}` : line;
    } else {
      chunk += separator + line;
    }
    const marker = line.match(/^ {0,3}(```+|~~~+)/u)?.[0];
    if (marker) fence = fence ? "" : marker;
  };
  for (const inputLine of text.split("\n")) {
    let line = inputLine;
    const emptyChunkLimit = limit - (fence ? (2 * fence.length) + 2 : 0);
    if (line.length <= emptyChunkLimit) {
      append(line);
      continue;
    }
    if (chunk) {
      chunks.push(chunk + (fence ? `\n${fence}` : ""));
      chunk = fence ? `${fence}\n` : "";
    }
    const room = Math.max(1, limit - chunk.length - (fence ? fence.length + 1 : 0));
    while (line.length > room) {
      const boundary = line.slice(0, room + 1).search(/\s+\S*$/u);
      const splitAt = boundary > 0 ? boundary : room;
      chunks.push(chunk + line.slice(0, splitAt) + (fence ? `\n${fence}` : ""));
      line = line.slice(splitAt).replace(/^\s+/u, "");
      chunk = fence ? `${fence}\n` : "";
    }
    chunk += line;
  }
  if (chunk) chunks.push(chunk + (fence ? `\n${fence}` : ""));
  return chunks;
}

async function react(thread, message, emoji) {
  if (!message.id) return;
  await thread.adapter.addReaction(thread.id, message.id, emoji).catch(() => undefined);
}

async function finishReaction(thread, message, emoji) {
  if (!message.id) return;
  await thread.adapter.removeReaction(thread.id, message.id, "eyes").catch(() => undefined);
  if (emoji) await react(thread, message, emoji);
}

async function withTimeout(promise, timeoutMs, message, signal) {
  if (!promise) return;
  if (timeoutMs === undefined && !signal) return promise;
  let timer;
  let abort;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        if (timeoutMs !== undefined) timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        if (signal) {
          abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}
