// A small Markdown renderer for the coordinator's chat
// (docs/SDD-coordinator-session.md §4.5): paragraphs, headings, lists,
// fenced code, block quotes, and inline code, bold, italic and links.
//
// It builds React elements, never HTML strings, so every piece of text is
// escaped by React: a `<script>` in the model's reply shows as text. A
// link keeps only an http(s) or mailto href; anything else (javascript:,
// data:) shows as its text with no link.
import type { ReactNode } from "react";

const SAFE_HREF = /^(https?:\/\/|mailto:)/i;

/** Inline Markdown: `code`, **bold**, *italic* or _italic_, [text](url). */
export function inline(text: string, key = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|\*([^*\s][^*]*)\*|(?<![\w])_([^_\s][^_]*)_(?![\w])/g;
  let at = 0;
  let n = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const k = `${key}-${n++}`;
    if (m[1] !== undefined) out.push(<code key={k}>{m[1]}</code>);
    else if (m[2] !== undefined) out.push(<strong key={k}>{inline(m[2], k)}</strong>);
    else if (m[3] !== undefined) {
      const href = m[4]!;
      out.push(
        SAFE_HREF.test(href) ? (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {inline(m[3], k)}
          </a>
        ) : (
          <span key={k}>{inline(m[3], k)}</span>
        ),
      );
    } else out.push(<em key={k}>{inline(m[5] ?? m[6] ?? "", k)}</em>);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

type Block = { kind: "p" | "quote"; lines: string[] } | { kind: "h"; level: number; text: string } | { kind: "ul" | "ol"; items: string[] } | { kind: "code"; text: string };

function blocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push({ kind: "h", level: h[1]!.length, text: h[2]! });
      i++;
      continue;
    }
    const list = (re: RegExp, kind: "ul" | "ol") => {
      const items: string[] = [];
      while (i < lines.length && re.test(lines[i]!)) items.push(lines[i++]!.replace(re, ""));
      out.push({ kind, items });
    };
    if (/^\s*[-*+]\s+/.test(line)) {
      list(/^\s*[-*+]\s+/, "ul");
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      list(/^\s*\d+[.)]\s+/, "ol");
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push({ kind: "quote", lines: q });
      continue;
    }
    const p: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(lines[i]!)) p.push(lines[i++]!);
    if (p.length === 0) p.push(lines[i++]!);
    out.push({ kind: "p", lines: p });
  }
  return out;
}

/** Markdown as React elements, escaped. */
export function Markdown({ text }: { text: string }) {
  return (
    <>
      {blocks(text).map((b, i) => {
        const k = `b${i}`;
        switch (b.kind) {
          case "code":
            return (
              <pre key={k}>
                <code>{b.text}</code>
              </pre>
            );
          case "h": {
            // Headings inside a chat line stay small: h3 to h6.
            const Tag = `h${Math.min(6, b.level + 2)}` as "h3";
            return <Tag key={k}>{inline(b.text, k)}</Tag>;
          }
          case "ul":
          case "ol": {
            const Tag = b.kind;
            return (
              <Tag key={k}>
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it, `${k}-${j}`)}</li>
                ))}
              </Tag>
            );
          }
          case "quote":
            return <blockquote key={k}>{inline(b.lines.join("\n"), k)}</blockquote>;
          case "p":
            return <p key={k}>{inline(b.lines.join("\n"), k)}</p>;
        }
      })}
    </>
  );
}
