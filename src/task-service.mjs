import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writePrivateJson } from "./state.mjs";

export async function taskSigningKey(file) {
  try {
    const key = JSON.parse(await readFile(file, "utf8"));
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid private task key.");
    return key;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const key = randomBytes(32).toString("hex");
    await writePrivateJson(file, key);
    return key;
  }
}

// Run references attribute owner-authorized CLI calls; they grant no access.
export function createTaskService(store, key = randomBytes(32)) {
  let closing = false;
  const active = new Set();
  const sign = (id) => createHmac("sha256", key).update(id).digest("base64url");
  function reference(id) { return `${id}.${sign(id)}`; }
  async function task({ action, id, input }, { actor, runRef }) {
    if (actor !== "owner") throw new Error("A local owner request is required.");
    let session;
    if (runRef !== undefined) {
      session = runRef.slice(0, runRef.lastIndexOf("."));
      if (!session || reference(session) !== runRef) throw new Error("Unknown or stale task run reference.");
    }
    switch (action) {
      case "list": return store.list();
      case "listDone": return store.listDone(input);
      case "show": return store.show(id);
      case "add": return store.add(input);
      case "edit": return store.edit(id, input);
      case "comment": return store.comment(id, { ...input, author: session ?? "profile owner" });
      case "claim": return store.claim(id, session ?? { owner: "profile owner" });
      default: throw new Error("Unknown task action.");
    }
  }
  return {
    reference,
    async task(...args) {
      if (closing) throw new Error("Task service is stopping.");
      const operation = task(...args);
      active.add(operation);
      try { return await operation; } finally { active.delete(operation); }
    },
    close() {
      closing = true;
      return Promise.allSettled(active);
    },
  };
}
