import { createHmac, randomBytes } from "node:crypto";

// Run references attribute owner-authorized CLI calls; they grant no access.
export function createTaskService(store) {
  const key = randomBytes(32);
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
      case "show": return store.show(id);
      case "add": return store.add(input);
      case "edit": return store.edit(id, input);
      case "comment": return store.comment(id, { ...input, author: session ?? "profile owner" });
      case "claim": return store.claim(id, session ?? { owner: "profile owner" });
      default: throw new Error("Unknown task action.");
    }
  }
  return { task, reference };
}
