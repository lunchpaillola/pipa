import { cardToBlockKit } from "@chat-adapter/slack";
import { toCard } from "@json-render/chat";
import { parseMarkdown, toPlainText } from "chat";

export const slackChartInstructions = "Use ordinary Markdown for replies and tables. When a bar chart makes a small comparison clearer, introduce one two-column Markdown table with a `### Chart: Your chart title` heading directly above it. Use short, unique labels in the first column and plain whole numbers in the second. Keep the table and the rest of the answer useful on their own. Do not include JSON instructions or use a separate posting tool.";

export function slackChartMessage(markdown) {
  if (!markdown.includes("### Chart: ") || markdown.length > 3500) return;
  try {
    const ast = parseMarkdown(markdown);
    const sections = ast.children.filter(node => node.type === "heading" && node.depth === 3
      && node.children.length === 1 && node.children[0].type === "text" && node.children[0].value.startsWith("Chart: "));
    if (sections.length !== 1) return;
    const title = sections[0].children[0].value.slice("Chart: ".length).trim();
    const table = ast.children[ast.children.indexOf(sections[0]) + 1];
    if (!title || title.length > 50 || table?.type !== "table" || table.children.length < 3 || table.children.length > 21) return;
    const rows = table.children.map(row => row.children.map(cell => cell.children.length === 1 && cell.children[0].type === "text" ? cell.children[0].value.trim() : ""));
    if (rows.some(row => row.length !== 2 || row.some(value => !value || /[<>&\u0000-\u001f]/u.test(value)))) return;
    const name = rows[0][1];
    const data = rows.slice(1);
    const categories = data.map(row => row[0]);
    if (name.length > 20 || categories.some(label => label.length > 20) || new Set(categories).size !== categories.length) return;
    if (data.some(row => !/^(?:0|-?[1-9]\d*)$/u.test(row[1]) || !Number.isSafeInteger(Number(row[1])))) return;
    const card = toCard({ root: "card", elements: {
      card: { type: "Card", props: { title }, children: ["chart"] },
      chart: { type: "Chart", props: { title, chart: { type: "bar", categories, series: [{ name, values: data.map(row => Number(row[1])) }] } }, children: [] },
    } });
    const chart = cardToBlockKit(card).find(block => block.type === "data_visualization");
    if (!chart) return;
    const text = toPlainText(ast).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    if (!text || text.length > 4000) return;
    return { text, blocks: [{ type: "markdown", text: markdown }, chart] };
  } catch {
    // Chart enrichment is optional; the original Markdown is still the answer.
  }
}
