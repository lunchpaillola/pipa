import { standardComponentDefinitions, toCard } from "@json-render/chat";

const components = Object.fromEntries(["Card", "Section", "Text", "Fields", "Field", "Divider", "Table", "Chart"].map(type => [type, standardComponentDefinitions[type]]));
const limits = { tables: 1, charts: 2, fields: 10, tableRows: 21, tableColumns: 8, chartTitle: 50, chartLabel: 20, chartSeries: 12, chartPoints: 20 };

export const richSlackReply = /^rich reply:\s*\S/iu;
export const slackCardInstructions = `For this Slack request beginning with Rich reply:, return one complete JSON object, with no code fence or prose outside it: {"pipaSlackReply":1,"markdown":"A standalone Markdown answer","card":null}. Replace null with a Vercel json-render spec only when visual structure helps. For other requests or when delivering files, return normal Markdown and follow the file instructions instead.
The spec is {"root":"card","elements":{"card":{"type":"Card","props":{"title":"Project pulse"},"children":["summary"]},"summary":{"type":"Text","props":{"content":"On track."},"children":[]}}}. Give each element a unique key and a children array. Select and combine components based on the data:
- Card: root only; optional title and subtitle. Section and Divider: empty props; Section groups children. Text: {content}.
- Fields: empty props and Field children, each with {label,value}.
- Table: {headers,rows}, with one cell per header and at most 20 data rows and eight columns.
- Chart: {title,chart}. The chart is {type:"line",categories:["Mon","Tue"],series:[{name:"Backlog",values:[28,23]}]}, or the same shape with bar or area; pie uses {type:"pie",segments:[{label:"Client work",value:22}]}. Use at most 20 points.
Use at most one table and two charts. Give the card enough context to stand on its own. Write both versions for the reader; do not mention JSON, rendering, or fallback. Use actual data and literal values only. Do not use state, expressions, images, links, mentions, buttons or actions in the card. If the answer includes source links, put them in Markdown and leave card null. Do not call a Slack posting tool for this reply.`;

export function readSlackCard(text, richReply) {
  if (!richReply && !text.includes('"pipaSlackReply"')) return { text };
  const json = text.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/iu)?.[1] ?? text;
  let reply;
  try { reply = JSON.parse(json); }
  catch {
    const marked = /^\s*\{/u.test(json) && /[{,]\s*"pipaSlackReply"\s*:\s*1\b/u.test(json);
    return { text: marked ? "I couldn’t put an answer together. Please try again." : text };
  }
  if (reply?.pipaSlackReply !== 1) return { text };
  if (typeof reply?.markdown !== "string" || !reply.markdown.trim()) return { text: "I couldn’t put an answer together. Please try again." };
  const fallback = { text: reply.markdown };
  // A queued V2 reply may arrive under a newer callback, and cards cannot carry source links.
  if (!richReply || /\bhttps?:\/\//iu.test(fallback.text)) return fallback;
  const spec = reply.card;
  if (typeof spec?.root !== "string" || !spec.elements || typeof spec.elements !== "object" || Array.isArray(spec.elements)
      || !Object.hasOwn(spec.elements, spec.root) || Buffer.byteLength(text) > 24_000) return fallback;

  try {
    const elements = Object.entries(spec.elements);
    if (elements.length > 40 || Object.keys(spec).some(key => key !== "root" && key !== "elements")) return fallback;
    for (const [key, element] of elements) {
      if (typeof element?.type !== "string" || !Object.hasOwn(components, element.type) || key in Object.prototype) return fallback;
      if (Object.keys(element).some(prop => !["type", "props", "children"].includes(prop)) || !Array.isArray(element.children)) return fallback;
      if (element.children.some(child => typeof child !== "string" || !Object.hasOwn(spec.elements, child))) return fallback;
      if (element.props?.imageUrl || /[<>]|https?:|"\$/iu.test(JSON.stringify(element.props ?? {}))) return fallback;
    }
    return { ...fallback, slackCard: toCard(spec, { components, limits, maxElements: 64 }) };
  } catch {
    return fallback;
  }
}
