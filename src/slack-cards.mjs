import { cardToBlockKit, cardToFallbackText } from "@chat-adapter/slack";
import { standardComponentDefinitions, toCard } from "@json-render/chat";
import { z } from "zod";

const marker = "PIPA_SLACK_CARD:";
const components = {
  Card: { ...standardComponentDefinitions.Card, props: z.strictObject({ title: z.string().min(1).max(150) }) },
  Table: standardComponentDefinitions.Table,
  Chart: standardComponentDefinitions.Chart,
};
const limits = { tables: 1, charts: 2, tableRows: 21, tableColumns: 8, chartTitle: 50, chartLabel: 20, chartSeries: 12, chartPoints: 20 };
const element = z.strictObject({ type: z.enum(["Card", "Table", "Chart"]), props: z.unknown(), children: z.array(z.string()).max(3) });
const specSchema = z.strictObject({ root: z.string(), elements: z.record(z.string().regex(/^[A-Za-z][\w-]*$/u), element) });

export const slackCardInstructions = `Reply in text by default. When a compact native table or chart makes comparisons or trends easier to understand, write a short answer that stands on its own in text, then append ${marker} and a complete JSON card spec on the final line (no code fence). Pipa renders the card in the current Slack reply; do not call a Slack posting tool for it. Use data from any relevant tools already available to you. If a card is not a good fit, omit the marker. Ordinary JSON examples stay in code fences. Use a normal text reply when attaching files.
Example:
${marker} {"root":"data","elements":{"data":{"type":"Card","props":{"title":"Build totals"},"children":["table","chart"]},"table":{"type":"Table","props":{"headers":["Day","Builds"],"rows":[["Mon",42]]},"children":[]},"chart":{"type":"Chart","props":{"title":"Builds by day","chart":{"type":"bar","categories":["Mon"],"series":[{"name":"Builds","values":[42]}]}},"children":[]}}}
Use actual data and literal values only. No links, mentions, state, or controls. At most one table (20 data rows, 8 columns) and two charts (bar, line, area or pie; 20 points, 12 series or segments, titles up to 50 characters, labels up to 20). Pie charts use segments with label and positive value. Each table row must match the headers; each series must match the distinct categories.`;

export function readSlackCard(text) {
  const start = text.search(/^PIPA_SLACK_CARD:/mu);
  if (start < 0) return;
  const prose = text.slice(0, start).trimEnd();
  // Do not treat a literal example inside an open code fence as card output.
  if (prose.match(/^ {0,3}(?:```|~~~)/gmu)?.length % 2) return;
  const fallback = { text: prose };
  const json = text.slice(start + marker.length);
  if (Buffer.byteLength(json) > 16_384) return fallback;
  try {
    const spec = specSchema.parse(JSON.parse(json));
    const root = Object.hasOwn(spec.elements, spec.root) && spec.elements[spec.root];
    if (root?.type !== "Card" || !root.children.length || new Set(root.children).size !== root.children.length
        || Object.keys(spec.elements).length !== root.children.length + 1) return fallback;
    for (const key of [spec.root, ...root.children]) {
      if (!Object.hasOwn(spec.elements, key)) return fallback;
      const node = spec.elements[key];
      if (key !== spec.root && (node.children.length || node.type === "Card")) return fallback;
      node.props = components[node.type].props.strict().parse(node.props);
      // Slack interprets angle-bracket markup in message fallback text.
      if (/[<>]|https?:\/\//iu.test(JSON.stringify(node.props))) return fallback;
      if (node.type === "Table" && (!node.props.rows.length || node.props.rows.some(row => row.length !== node.props.headers.length))) return fallback;
    }
    const card = toCard(spec, { components, limits, maxElements: 30 });
    // The adapter can silently degrade a chart or table that is not native-compatible.
    const accessible = cardToFallbackText(card);
    const readable = { text: [prose, accessible].filter(Boolean).join("\n\n") };
    const blocks = cardToBlockKit(card);
    if (blocks.length !== root.children.length + 1 || blocks.slice(1).some(block => !["data_table", "data_visualization"].includes(block.type))) return readable;
    const summary = prose.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    if (summary.length > 1000 || accessible.length + summary.length > 3800) return readable;
    if (summary) card.children.unshift({ type: "text", content: summary });
    return { ...readable, card };
  } catch {
    return fallback;
  }
}
