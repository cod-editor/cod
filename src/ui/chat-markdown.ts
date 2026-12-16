import { Marked, Renderer, marked } from "marked";

export const visualizationStart = "\ue200visualize\ue202";

// Markdown only lets a list starting at 1 interrupt a paragraph. Require
// two item markers so an isolated number in wrapped prose stays ordinary text.
const continuedList = /\n {0,3}\d{1,9}([.)])[ \t][^\n]*\n {0,3}\d{1,9}\1[ \t]/;

export function chatMarkdown(
  source: string,
  assistant: boolean,
  image?: Renderer["image"],
) {
  const visualizations: Array<{ path: string; title?: string; raw: string }> =
    [];
  const renderer = new Renderer();
  if (image) renderer.image = image;
  if (assistant && source.includes("•")) {
    // Marked treats Unicode bullet lines as a single paragraph with soft breaks.
    const text = renderer.text.bind(renderer);
    renderer.text = (token) =>
      text(token).replace(/\n(?=[ \t]*•[ \t])/g, "<br>");
  }
  if (assistant && continuedList.test(source)) {
    // Separate only plain paragraphs so code examples and existing lists stay intact.
    source = marked
      .lexer(source)
      .map((token) =>
        token.type === "paragraph" &&
        !token.tokens?.some(
          (part) => part.type !== "text" && part.raw.includes("\n"),
        )
          ? token.raw.replace(continuedList, "\n$&")
          : token.raw,
      )
      .join("");
  }
  if (!assistant || !source.includes(visualizationStart))
    return {
      html: marked.parse(source, { async: false, renderer }),
      visualizations,
    };

  const parser = new Marked({
    extensions: [
      {
        name: "visualization",
        level: "block",
        start(source) {
          const start = source.indexOf("\n" + visualizationStart);
          return start >= 0 ? start + 1 : undefined;
        },
        tokenizer(source) {
          const match =
            /^\ue200visualize\ue202([^\n]{1,8192})\ue201[ \t]*(?:\n+|$)/.exec(
              source,
            );
          if (!match) return;
          try {
            const reference = JSON.parse(match[1]);
            const path = reference?.path;
            if (
              typeof path !== "string" ||
              !/^\/[^\r\n\0]+\.html?$/i.test(path)
            )
              return;
            const title =
              typeof reference.title === "string"
                ? reference.title.trim().replace(/\s+/g, " ").slice(0, 120)
                : undefined;
            return { type: "visualization", raw: match[0], path, title };
          } catch {
            // An incomplete response or a literal example stays text.
          }
        },
        renderer(token) {
          const index =
            visualizations.push({
              path: token.path,
              title: token.title,
              raw: token.raw.trimEnd(),
            }) - 1;
          return `<p data-cod-visualization="${index}"></p>\n`;
        },
      },
    ],
  });
  return {
    html: parser.parse(source, { async: false, renderer }),
    visualizations,
  };
}
