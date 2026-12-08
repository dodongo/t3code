import { Editor, getSchemaByResolvedExtensions, Node, resolveExtensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-task-list";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
<<<<<<< HEAD
import { collapseExpandedComposerCursor, pastedPathQueryLength } from "./composer-logic";
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

import {
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  pastedPathQueryLength,
} from "./composer-logic";
=======

import { collapseExpandedComposerCursor, pastedPathQueryLength } from "./composer-logic";
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)

import {
  buildDocJson,
  buildTiptapContent,
  caretTakesMarksBefore,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerBoldExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
  stepCaretAcrossStyledEdge,
  surroundSelectionWithMark,
} from "./composer-rich-text-doc";

function stubAtom(name: string, attrs: Record<string, { default: unknown }>) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => attrs,
  });
}

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
    }),
    ComposerCodeExtension,
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
    ComposerCodeBlockExtension,
    ...ComposerListExtensions,
    ...ComposerBlockExtensions,
  ]),
);

function roundTrip(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }));
  const doc = ProseMirrorNode.fromJSON(schema, json);
  // `insertContent` validates every node against the schema; `fromJSON` does not.
  doc.check();
  return serializeEditorDoc(doc);
}

describe("editable math source", () => {
<<<<<<< HEAD
  it.each(["Area $x_i^2$ after"])("keeps TeX editable and round trips its source: %s", (source) => {
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each(["app/routes/posts.$postId.tsx", "pages/posts/[id].tsx"])(
    "keeps a mentioned file whose name looks like TeX as a chip: %s",
    (path) => {
      const source = `fix ${serializeComposerFileLink(path)} please`;
      const map = roundTrip(source);
      expect(map.value).toBe(source);
      expect(
        map.runs.filter((run) => run.kind === "token" && run.nodeName === "composer-mention"),
      ).toHaveLength(1);
    },
  );

  it.each([
    "before $x + @README.md$ after",
    "before \\(x + @README.md\\) after",
    "\\[x + @README.md\\] after",
  ])("keeps a mention that ends a formula inside the formula: %s", (source) => {
    const map = roundTrip(source);
    expect(map.value).toBe(source);
    expect(map.runs.some((run) => run.kind === "token")).toBe(false);
  });

  it.each([
    "Area $x_i^2$ after",
    "before \\(\\frac{1}{2}\\) after",
    "before $$x^2$$ after",
    "\\[\nx = 1\ny = 2\n\\]",
    "\\[\\text{use $browser then @README.md and **literal**}\\]",
    "```math\nx_i + y_i\n```",
    "- **use** $x_i$ then @README.md",
    "**$x_i$** and **A $x_i$ B**",
    "| Name | Formula |\n| --- | --- |\n| Norm | $|x|$ |",
    "| Name | Formula |\n| --- | --- |\n| Norm | \\(\\|x\\|\\) |",
  ])("keeps TeX editable and round trips its source: %s", (source) => {
=======
  it.each([
    "Area $x_i^2$ after",
    "before \\(\\frac{1}{2}\\) after",
    "before $$x^2$$ after",
    "\\[\nx = 1\ny = 2\n\\]",
    "\\[\\text{use $browser then @README.md and **literal**}\\]",
    "```math\nx_i + y_i\n```",
    "- **use** $x_i$ then @README.md",
    "**$x_i$** and **A $x_i$ B**",
    "| Name | Formula |\n| --- | --- |\n| Norm | $|x|$ |",
    "| Name | Formula |\n| --- | --- |\n| Norm | \\(\\|x\\|\\) |",
  ])("keeps TeX editable and round trips its source: %s", (source) => {
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
    const map = roundTrip(source);
    expect(map.value).toBe(source);
    expect(map.runs.some((run) => run.nodeName === "composer-math")).toBe(false);
    const doc = schema.nodeFromJSON(
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(source);
  });
});

// Plain mode: the same engine with the mark extensions off. Markers stay
// literal characters and task lines stay paragraphs.
const plainSchema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      bold: false,
      italic: false,
      strike: false,
      code: false,
    }),
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
  ]),
);

function roundTripPlain(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }), {
    styling: false,
  });
  const doc = ProseMirrorNode.fromJSON(plainSchema, json);
  return serializeEditorDoc(doc);
}

describe("literal editor answers", () => {
  const makeDoc = (value: string) =>
    ProseMirrorNode.fromJSON(
      plainSchema,
      buildDocJson(value, (name) => ({ label: name, description: null }), {
        literalText: true,
      }),
    );

<<<<<<< HEAD
  it.each(["  - [X] done\n\n**keep** €my-skill @README.md  \n"])(
    "preserves the complete answer through selection and serialization",
    (value) => {
      const doc = makeDoc(value);
      doc.check();
      const serialized = serializeEditorDoc(doc);
      expect(serialized.value).toBe(value);
      expect(serialized.contextIds).toEqual([]);
      expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
      for (let offset = 0; offset <= value.length; offset += 1) {
        expect(
          collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true),
        ).toBe(offset);
      }
    },
  );
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    "",
    "\n\n",
    "  - [X] done\n\n**keep** €my-skill @README.md  \n",
    "line one\r\nline two\r\n",
    `- [X] done\n${"  detail €my-skill @README.md\n".repeat(100)}`,
  ])("preserves the complete answer through selection and serialization", (value) => {
    const doc = makeDoc(value);
    doc.check();
    const serialized = serializeEditorDoc(doc);
    expect(serialized.value).toBe(value);
    expect(serialized.contextIds).toEqual([]);
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
    for (let offset = 0; offset <= value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true)).toBe(
        offset,
      );
    }
  });

  it("edits literal Markdown, inserts a newline, and preserves an explicitly cleared answer", () => {
    const value = "  - [X] done €my-skill @README.md  ";
    const doc = makeDoc(value);
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, doc.content.size - 1),
    });
    state = state.apply(state.tr.insertText(" edited"));
    expect(
      splitBlockKeepMarks(state, (transaction) => {
        state = state.apply(transaction);
      }),
    ).toBe(true);
    state = state.apply(state.tr.insertText("second line  "));
    expect(serializeEditorDoc(state.doc).value).toBe(`${value} edited\nsecond line  `);
    state = state.apply(state.tr.delete(1, state.doc.content.size - 1));
    expect(serializeEditorDoc(state.doc).value).toBe("");
  });
=======
  it.each([
    "",
    "\n\n",
    "  - [X] done\n\n**keep** €my-skill @README.md  \n",
    "line one\r\nline two\r\n",
    `- [X] done\n${"  detail €my-skill @README.md\n".repeat(100)}`,
  ])("preserves the complete answer through selection and serialization", (value) => {
    const doc = makeDoc(value);
    doc.check();
    const serialized = serializeEditorDoc(doc);
    expect(serialized.value).toBe(value);
    expect(serialized.contextIds).toEqual([]);
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
    for (let offset = 0; offset <= value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true)).toBe(
        offset,
      );
    }
  });
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});

describe("composer rich text document model", () => {
  it.each(["€"])("canonicalizes %s skill aliases while preserving amounts", (prefix) => {
    const value = `Use ${prefix}my-skill for ${prefix}20 please`;
    const expected = `Use $my-skill for ${prefix}20 please`;
    expect(roundTrip(value).value).toBe(expected);
    expect(roundTripPlain(value).value).toBe(expected);
  });

  it.each([
    "plain text",
    "hello **bold** world",
    "a *italic* word and `code` here",
    "struck ~~out~~ now",
    "**a `code` c**",
    "line one\nline two",
    "trailing newline\n",
    "1. foo\n2. asdf\n",
    "- [x] done\n- [ ] next",
    "- [ ] parent\n  - [ ] child\n  - [ ] sibling\n- [ ] uncle",
    "para\n- [ ] task\n\npara",
    '@"docs/My File.md" and $my-skill please',
    "snake_case stays literal",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

<<<<<<< HEAD
  it.each(["text\n\n", "para\n- [ ] task\npara", "**before @README.md after**"])(
    "maps editable positions in %s",
    (value) => {
      const doc = ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
      const map = serializeEditorDoc(doc);
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        const position = flatToPm(map, flat);
        expect(doc.resolve(position).parent.isTextblock).toBe(true);
        expect(pmToFlat(map, position)).toBe(flat);
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
    },
  );

||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    "",
    "\n",
    "text\n\n",
    "- [ ]\n- [ ] next\n",
    "- [ ] parent\n  - [ ] child\n- [ ]",
    "para\n- [ ] task\npara",
    "**before @README.md after**",
  ])("maps editable positions in %s", (value) => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    const map = serializeEditorDoc(doc);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      const position = flatToPm(map, flat);
      expect(doc.resolve(position).parent.isTextblock).toBe(true);
      expect(pmToFlat(map, position)).toBe(flat);
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
  });

  it("keeps the caret after a trailing hard break inside the same paragraph", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("a"), schema.node("hardBreak")]),
    ]);
    const map = serializeEditorDoc(doc);
    expect(flatToPm(map, map.docLength)).toBe(3);
    expect(doc.resolve(flatToPm(map, map.docLength)).parent.isTextblock).toBe(true);
  });

  it("renders a leading task dedent as siblings and nests under the new indent", () => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson("  - [ ] first\n - [ ] second\n  - [ ] child", (name) => ({
        label: name,
        description: null,
      })),
    );
    const list = doc.firstChild!;
    expect(list.childCount).toBe(2);
    expect(list.child(0).childCount).toBe(1);
    expect(list.child(1).child(1).firstChild!.textContent).toBe("child");
  });

  it("applies a shared mark to text on both sides of a chip", () => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson("**before @README.md after**", (name) => ({ label: name, description: null })),
    );
    expect(doc.firstChild!.childCount).toBe(3);
    doc.firstChild!.forEach((child) =>
      expect(child.marks.map((mark) => mark.type.name)).toContain("bold"),
    );
    expect(serializeEditorDoc(doc).value).toBe("**before @README.md after**");
  });

  it.each([
    [["bold"], ["bold", "italic"], ["italic"]],
    [["italic"], ["bold", "italic"], ["bold"]],
    [["bold"], ["bold", "strike"], ["strike"]],
    [["strike"], ["bold", "strike"], ["bold"]],
  ])("preserves crossing mark ranges %j through controlled rebuilds", (...marks) => {
    const doc = schema.node("doc", null, [
      schema.node(
        "paragraph",
        null,
        marks.map((names, index) =>
          schema.text(
            String.fromCharCode(97 + index),
            names.map((name) => schema.mark(name)),
          ),
        ),
      ),
    ]);
    const serialized = serializeEditorDoc(doc).value;
    const rebuilt = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(serialized, (name) => ({ label: name, description: null })),
    );
    expect(rebuilt.eq(doc)).toBe(true);
    expect(serializeEditorDoc(rebuilt).value).toBe(serialized);
  });

=======
  it.each([
    "",
    "\n",
    "text\n\n",
    "- [ ]\n- [ ] next\n",
    "- [ ] parent\n  - [ ] child\n- [ ]",
    "para\n- [ ] task\npara",
    "**before @README.md after**",
  ])("maps editable positions in %s", (value) => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    const map = serializeEditorDoc(doc);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      const position = flatToPm(map, flat);
      expect(doc.resolve(position).parent.isTextblock).toBe(true);
      expect(pmToFlat(map, position)).toBe(flat);
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
  });

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    { parts: [{ text: "hello ", marks: ["bold"] }], expected: "**hello** " },
    { parts: [{ text: " hello ", marks: ["code"] }], expected: "` hello `" },
  ])("keeps boundary whitespace outside emphasis in $expected", ({ parts, expected }) => {
    const doc = schema.node("doc", null, [
      schema.node(
        "paragraph",
        null,
        parts.map(({ text, marks }) =>
          schema.text(
            text,
            marks.map((name) => schema.mark(name)),
          ),
        ),
      ),
    ]);
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(expected);
    const rebuilt = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(map.value, (name) => ({ label: name, description: null })),
    );
    expect(rebuilt.textContent).toBe(doc.textContent);
    expect(serializeEditorDoc(rebuilt).value).toBe(map.value);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(pmToFlat(map, flatToPm(map, flat))).toBe(flat);
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      if (flat < map.docLength && !/\s/.test(doc.textContent[flat]!)) {
        expect(rebuilt.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name)).toEqual(
          doc.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name),
        );
      }
    }
  });

  it.each([
    "hello **bold** stays literal",
    "- [ ] stays a paragraph",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s byte-identically in plain mode", (value) => {
    expect(roundTripPlain(value).value).toBe(value);
  });

  it.each([
    "- one\n- two",
    "* star\n* star two",
    "1. first\n2. second",
    "3. starts at three\n4. four",
    "- parent\n  - child\n  - sibling\n- uncle",
    "1. ordered\n   - bullet child\n2. next",
    "- [ ] task\n- bullet after",
    "para\n- item\n\npara",
    "- item\n\n- after a blank",
    "- item one\n```ts\ncode\n```\n- item two",
  ])("round-trips the list %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
    "> line one\n> line two",
    "> **bold** and @README.md inside",
    "before\n> quoted",
    "> quoted\n\ncomment",
  ])("round-trips the quote %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  describe("a paragraph after a quote", () => {
    const paragraph = (text?: string) => ({
      type: "paragraph",
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const quote = (...lines: string[]) => ({
      type: "blockquote",
      attrs: { prefix: "> " },
      content: lines.map((line) => paragraph(line)),
    });
    const serialize = (...content: object[]) => {
      const doc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
      doc.check();
      return { doc, map: serializeEditorDoc(doc) };
    };

    it("is written after a blank line, or Markdown folds it into the quote", () => {
      expect(serialize(quote("quoted"), paragraph("Comment to it")).map.value).toBe(
        "> quoted\n\nComment to it",
      );
      expect(serialize(quote("a", "b"), paragraph("comment")).map.value).toBe(
        "> a\n> b\n\ncomment",
      );
    });

    it("keeps every offset mapped through the blank line", () => {
      const { doc, map } = serialize(quote("quoted"), paragraph("Comment"));
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
      // The caret on the end of the quote stays on it, and the blank line is
      // not a place to type: it clamps to the start of the comment.
      expect(flatToMarkdown(map, "quoted".length)).toBe("> quoted".length);
      expect(markdownToFlat(map, "> quoted\n".length)).toBe("quoted".length + 1);
      expect(flatToMarkdown(map, "quoted".length + 1)).toBe("> quoted\n\n".length);
      expect(flatToPm(map, "quoted".length + 1)).toBe(doc.child(0).nodeSize + 1);
    });
  });

  describe("a paragraph after a list", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });
    it.each([
      ["a numbered list", "1. a\n2. b\n3. c", 0],
      ["a task list", "- [ ] a", 0],
    ])(
      "is written after a blank line after %s, or Markdown folds it into the last item",
      (_kind, list, emptyLines) => {
        const listJson = buildDocJson(list, skillLabelFor);
        const doc = ProseMirrorNode.fromJSON(schema, {
          type: "doc",
          content: [
            ...listJson.content,
            ...Array.from({ length: emptyLines }, () => ({ type: "paragraph" })),
            { type: "paragraph", content: [{ type: "text", text: "d" }] },
          ],
        });
        doc.check();
        expect(doc.childCount).toBe(2 + emptyLines);
        const { value } = serializeEditorDoc(doc);
        expect(value).toBe(`${list}\n\n${"\n".repeat(emptyLines)}d`);
        const reopened = ProseMirrorNode.fromJSON(schema, buildDocJson(value, skillLabelFor));
        expect(reopened.toJSON()).toEqual(doc.toJSON());
      },
    );
  });

<<<<<<< HEAD
  it.each(["---", "text\n***\nmore"])(
    "round-trips the rule %s through a real ProseMirror document",
    (value) => {
      expect(roundTrip(value).value).toBe(value);
    },
  );

||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  describe("a dash rule after a paragraph", () => {
    const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const rule = (source: string) => ({ type: "horizontalRule", attrs: { source } });
    const serialize = (...content: object[]) => {
      const doc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
      doc.check();
      return { doc, map: serializeEditorDoc(doc) };
    };

    it("is written after a blank line, or Markdown reads the paragraph as a heading", () => {
      const settled = "text\n\n---\nmore";
      expect(roundTrip("text\n---\nmore").value).toBe(settled);
      expect(roundTrip(settled).value).toBe(settled);
    });

    it("keeps every offset mapped through the blank line", () => {
      const { doc, map } = serialize(paragraph("text"), rule("---"), paragraph("more"));
      expect(map.value).toBe("text\n\n---\nmore");
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
      // The blank line is not a place to type: it clamps to the rule.
      expect(flatToMarkdown(map, "text".length)).toBe("text".length);
      expect(markdownToFlat(map, "text\n".length)).toBe("text".length + 1);
      expect(flatToMarkdown(map, "text".length + 1)).toBe("text\n\n---".length);
      expect(flatToPm(map, "text".length + 1)).toBe(doc.child(0).nodeSize + doc.child(1).nodeSize);
    });
  });

  it.each([
    ["text\n---\nmore", "text\n---\nm".length, "text\n\n---\nm".length],
    ["before\n> quoted\nafter", "before\n> quoted\na".length, "before\n> quoted\n\na".length],
    ["__x__\n---\nmore", "__x__\n---\nm".length, "**x**\n\n---\nm".length],
    [
      "*a*_b_\n> q\nx\n> q\nabcde",
      "*a*_b_\n> q\nx\n> q\na".length,
      "*a*_b_\n> q\nx\n> q\na".length,
    ],
    ["a\n---\n", "a".length, "a".length],
  ])("restores a caret in the glued draft %j on the same character", (value, caret, settled) => {
    const map = roundTrip(value);
    const restore = (offset: number) =>
      markdownToFlat(map, serializedMarkdownOffset(value, map.value, offset));
    expect(restore(value.length)).toBe(map.docLength);
    expect(restore(caret)).toBe(markdownToFlat(map, settled));
  });

  it.each([
    "---",
    "***",
    "___",
    "- - -",
    "* * *",
    "-----",
    "---   ",
    "text\n***\nmore",
    "text\n- - -\nmore",
    "- item\n---\n- item two",
    "```\n---\n```",
    "--",
    "-- -",
    "---text",
  ])("round-trips the rule %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("parses rules ahead of lists and emphasis", () => {
    const json = buildDocJson("- - -\n***\n___\ntext\n---\n- item", (n) => ({
      label: n,
      description: null,
    }));
    expect(json.content.map((block) => block.type)).toEqual([
      "horizontalRule",
      "horizontalRule",
      "horizontalRule",
      "paragraph",
      "horizontalRule",
      "bulletList",
    ]);
  });

=======
  it.each([
    ["text\n---\nmore", "text\n---\nm".length, "text\n\n---\nm".length],
    ["before\n> quoted\nafter", "before\n> quoted\na".length, "before\n> quoted\n\na".length],
    ["__x__\n---\nmore", "__x__\n---\nm".length, "**x**\n\n---\nm".length],
    [
      "*a*_b_\n> q\nx\n> q\nabcde",
      "*a*_b_\n> q\nx\n> q\na".length,
      "*a*_b_\n> q\nx\n> q\na".length,
    ],
    ["a\n---\n", "a".length, "a".length],
  ])("restores a caret in the glued draft %j on the same character", (value, caret, settled) => {
    const map = roundTrip(value);
    const restore = (offset: number) =>
      markdownToFlat(map, serializedMarkdownOffset(value, map.value, offset));
    expect(restore(value.length)).toBe(map.docLength);
    expect(restore(caret)).toBe(markdownToFlat(map, settled));
  });

  it.each([
    "---",
    "***",
    "___",
    "- - -",
    "* * *",
    "-----",
    "---   ",
    "text\n***\nmore",
    "text\n- - -\nmore",
    "- item\n---\n- item two",
    "```\n---\n```",
    "--",
    "-- -",
    "---text",
  ])("round-trips the rule %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    "# Heading",
    "#1234 is a pull request, not a heading",
    "text\n# Heading\ntext",
    "# Heading\n- item\n> quote\n---",
  ])("round-trips the heading %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
    ["---", "---"],
    ["a\n---", "a\n\n---"],
    ["---\n", "---"],
  ])("gives the caret a line after the final rule of %j, written %j", (value, expected) => {
    const map = roundTrip(value);
    expect(map.value).toBe(expected);
    const json = buildDocJson(value, () => ({ label: "", description: null }));
    const doc = ProseMirrorNode.fromJSON(schema, json);
    expect(doc.resolve(flatToPm(map, map.docLength)).parent.isTextblock).toBe(true);
  });

  it.each([
    "```\ncode\n```",
=======
    "```\ncode\n```",
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
    "```ts\nconst a = 1;\n```",
    "before\n```ts\nconst a = 1;\n```\nafter",
    "```ts\n  indented\n    deeper\n```",
    "~~~py\ncode\n~~~",
    "````\n```\n````",
    "```ts\ncode without a closing fence",
    "```ts\n**not bold** and @README.md stay literal\n```",
  ])("round-trips the fenced block %s", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("writes code holding a closing fence inside a longer fence", () => {
    const doc = ProseMirrorNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { fence: "```", close: "\n```" },
          content: [{ type: "text", text: "initial\n```\nsecret" }],
        },
      ],
    });
    const stored = serializeEditorDoc(doc).value;
    expect(stored).toBe("````\ninitial\n```\nsecret\n````");
    expect(buildDocJson(stored, () => ({ label: "", description: null })).content).toHaveLength(1);
    expect(roundTrip(stored).value).toBe(stored);
  });

  it("keeps a chip's source in a fence as literal text", () => {
    const value = "```\nsee @b.md and $babysit now model:codex/gpt-6.1 ok\n```\nafter";
    const known = () => ({ label: "Babysit", description: null });
    const anyModel = () => true;
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, known, { isKnownModel: anyModel }),
    );
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(value);
    expect(map.runs.filter((run) => run.kind === "token")).toEqual([]);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
    // Reconciling against the provider's skills and models leaves the code alone too.
    expect(skillChipReplacements(doc, known, anyModel)).toEqual([]);
  });
});

describe("serializeSelection", () => {
  function copy(value: string, first: string, last: string) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    let from = -1;
    let to = -1;
    doc.descendants((node, pos) => {
      if (!node.isText) return true;
      const text = node.text ?? "";
      if (from < 0 && text.includes(first)) from = pos + text.indexOf(first);
      if (text.includes(last)) to = pos + text.lastIndexOf(last) + last.length;
      return false;
    });
    return serializeSelection(doc, from, to);
  }

  it("keeps the markers of the list items it spans", () => {
    expect(copy("- one\n- two\n- three", "one", "two")).toBe("- one\n- two");
    expect(copy("3) one\n4) two", "one", "two")).toBe("3) one\n4) two");
    expect(copy("- [ ] one\n- [x] two", "one", "two")).toBe("- [ ] one\n- [x] two");
  });
});

describe("model mention chips", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });
  const isCodexModel = (instanceId: string, model: string) =>
    instanceId === "codex" && model === "gpt-6.1";
  const modelAttrs = (doc: ProseMirrorNode) => {
    const attrs: unknown[] = [];
    doc.descendants((node) => {
      if (node.type.name === "composer-model") attrs.push(node.attrs);
    });
    return attrs;
  };
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  const replace = (doc: ProseMirrorNode, isKnownModel?: typeof isCodexModel) => {
    const transaction = EditorState.create({ doc }).tr;
    for (const { from, to, node } of skillChipReplacements(doc, skillLabelFor, isKnownModel)) {
      transaction.replaceWith(from, to, node);
    }
    return transaction.doc;
  };
=======

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  const chip = { instanceId: "codex", model: "gpt-6.1", source: "model:codex/gpt-6.1" };

  it.each([
    ["Ask model:codex/gpt-6.1 now", [chip]],
    // Still being typed: `gpt-6` must not chip on the way to `gpt-6.1`.
    ["Ask model:codex/gpt-6.1", []],
  ])("chips only a known reference followed by whitespace: %s", (value, expected) => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, skillLabelFor, { isKnownModel: isCodexModel }),
    );
    doc.check();
    expect(modelAttrs(doc)).toEqual(expected);
    expect(serializeEditorDoc(doc).value).toBe(value);
  });
});

describe("pasting into a path query", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });

  function paste(prompt: string | ProseMirrorNode, pasted: string, pathQueryActive = true) {
    const promptDoc =
      typeof prompt === "string"
        ? ProseMirrorNode.fromJSON(schema, buildDocJson(prompt, skillLabelFor))
        : prompt;
    const line = promptDoc.lastChild!;
    const lineBefore = line.textBetween(0, line.content.size, undefined, "\uFFFC");
    const literalLength = pastedPathQueryLength(lineBefore, pasted, pathQueryActive);
    const blocks = buildTiptapContent(pasted, skillLabelFor, { literalLength });
    const [first, ...rest] = blocks.map((block) => ProseMirrorNode.fromJSON(schema, block));
    const head = promptDoc.lastChild!.content.append(first!.content);
    const doc = schema.node("doc", null, [first!.copy(head), ...rest]);
    doc.check();
    return doc;
  }

  function boldText(doc: ProseMirrorNode) {
    const bold: string[] = [];
    doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === "bold")) {
        bold.push(node.text!);
      }
    });
    return bold;
  }

  it.each(["src/__tests__/a.ts"])(
    "keeps %s literal after @ so file search can match it",
    (path) => {
      const doc = paste("Open @", path);
      expect(boldText(doc)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(`Open @${path}`);
    },
  );
});

describe("caret stops at styled edges", () => {
  function stateAt(value: string, pmPos: number) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    return EditorState.create({ doc, selection: TextSelection.create(doc, pmPos) });
  }

  function typed(state: EditorState, text: string) {
    return serializeEditorDoc(state.apply(state.tr.insertText(text)).doc).value;
  }

  it("lets the caret step out in front of bold that starts the line", () => {
    const inside = stateAt("**bold** tail", 1);
    expect(caretTakesMarksBefore(inside)).toBe(false);
    expect(typed(inside, "x")).toBe("**xbold** tail");

    const step = stepCaretAcrossStyledEdge(inside, -1);
    expect(step).not.toBeNull();
    const outside = inside.apply(step!);
    expect(caretTakesMarksBefore(outside)).toBe(true);
    expect(typed(outside, "x")).toBe("x**bold** tail");
    expect(stepCaretAcrossStyledEdge(outside, -1)).toBeNull();

    const back = outside.apply(stepCaretAcrossStyledEdge(outside, 1)!);
    expect(typed(back, "x")).toBe("**xbold** tail");
  });

  it("lets the caret step out after bold that ends the line", () => {
    const inside = stateAt("head **bold**", 10);
    expect(caretTakesMarksBefore(inside)).toBe(true);
    expect(typed(inside, "x")).toBe("head **boldx**");
    expect(stepCaretAcrossStyledEdge(inside, -1)).toBeNull();

    const outside = inside.apply(stepCaretAcrossStyledEdge(inside, 1)!);
    expect(caretTakesMarksBefore(outside)).toBe(false);
    expect(typed(outside, "x")).toBe("head **bold**x");
  });
});

describe("inline code entry", () => {
  function editorFor(block = "paragraph", mark?: string) {
    const editor = new Editor({
      element: null,
      extensions: [
        StarterKit.configure({
          bold: false,
          code: false,
          codeBlock: false,
          italic: false,
          strike: false,
          trailingNode: false,
        }),
        ComposerBoldExtension,
        ComposerItalicExtension,
        ComposerStrikeExtension,
        ComposerCodeExtension,
        ComposerCodeBlockExtension,
        stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
      ],
      content: { type: "doc", content: [{ type: block }] },
    });
    // Unmounted editors need the same plugins that Tiptap installs on mount.
    editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
    if (mark) editor.commands.setMark(mark);
    onTestFinished(() => editor.destroy());
    return editor;
  }

  function type(editor: Editor, text: string) {
    for (const ch of text) {
      const { from, to } = editor.state.selection;
      const insert = () => editor.state.tr.insertText(ch, from, to);
      const handled = editor.state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, editor.view, from, to, ch, insert),
      );
      if (!handled) editor.view.dispatch(insert());
    }
  }

<<<<<<< HEAD
  it.each(["prefix "])(
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each(["", "this is a "])(
    "formats code after %j when the opening backtick is typed last",
    (prefix) => {
      const editor = editorFor();
      type(editor, `${prefix}test\` after`);
      editor.commands.setTextSelection(prefix.length + 1);
      type(editor, "`");

      expect(editor.state.doc.textContent).toBe(`${prefix}test after`);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`test\` after`);
      expect(editor.state.selection.from).toBe(prefix.length + 1);
      type(editor, "new ");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`new test\` after`);
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      type(editor, " plain");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`new test\` after plain`);
      const formatted = editor.state.doc.toJSON();
      let undos = 0;
      while (editor.commands.undo()) undos += 1;
      expect(undos).toBeGreaterThan(0);
      expect(editor.state.doc.textContent).toBe("");
      for (let i = 0; i < undos; i += 1) expect(editor.commands.redo()).toBe(true);
      expect(editor.state.doc.toJSON()).toEqual(formatted);
    },
  );

  it.each([
    { name: "doubled closing ticks", text: "test``" },
    { name: "a code block", text: "test`", block: "codeBlock" },
    { name: "bold text", text: "test`", mark: "bold" },
    { name: "existing inline code", text: "test`", mark: "code" },
  ])("keeps an opening tick literal before $name", ({ text, block, mark }) => {
    const editor = editorFor(block, mark);
    type(editor, text);
    editor.commands.setTextSelection(1);
    type(editor, "`");
    expect(editor.state.doc.textContent).toBe(`\`${text}`);
  });

  it.each(["hardBreak", "composer-mention"])("does not pair ticks across a %s", (nodeType) => {
    const editor = editorFor();
    type(editor, "before");
    editor.commands.insertContent({ type: nodeType });
    type(editor, "after`");
    editor.commands.setTextSelection(1);
    type(editor, "`");
    expect(editor.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    expect(editor.state.doc.textContent).toBe("`beforeafter`");

    const local = editorFor();
    type(local, "a ` ");
    local.commands.insertContent({ type: nodeType });
    type(local, "`local`");
    expect(local.state.doc.firstChild?.lastChild?.toJSON()).toEqual({
      type: "text",
      marks: [{ type: "code" }],
      text: "local",
    });
  });

  it.each(["", "prefix ", "@README.md", "a ``` "])(
=======
  it.each(["", "prefix ", "@README.md", "a ``` "])(
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
    "formats a filled pair after %j, leaves following text plain, and keeps the normal input rule",
    (prefix) => {
      const editor = editorFor();
      if (prefix === "@README.md") {
        editor.commands.insertContent({
          type: "composer-mention",
          attrs: { path: "README.md", source: prefix },
        });
      } else {
        type(editor, prefix);
      }
      const offset = editor.state.selection.from - 1;
      type(editor, "``");
      editor.commands.setTextSelection(offset + 2);
      type(editor, "hello world");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      expect(editor.state.doc.firstChild?.lastChild?.marks).toEqual([]);

      editor.commands.setTextSelection(offset + 14);
      expect(editor.state.doc.textContent).toBe(
        `${prefix === "@README.md" ? "" : prefix}hello world`,
      );
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      type(editor, " next `typed`");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${prefix}\`hello world\` next \`typed\``,
      );
      const formatted = editor.state.doc.toJSON();
      let undos = 0;
      while (editor.commands.undo()) undos += 1;
      expect(undos).toBeGreaterThan(0);
      expect(serializeEditorDoc(editor.state.doc).value).toBe("");
      for (let i = 0; i < undos; i += 1) expect(editor.commands.redo()).toBe(true);
      expect(editor.state.doc.toJSON()).toEqual(formatted);
    },
  );

  it.each([
    [
      "formats a pair",
      "do ",
      [
        { type: "text", text: "do " },
        { type: "text", marks: [{ type: "code" }], text: "xyz" },
      ],
    ],
  ])("%s whose backticks came from a dead key", (_name, prefix, content) => {
    const editor = editorFor();
    type(editor, prefix);
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 1));
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 2));
    editor.commands.setTextSelection(prefix.length + 2);
    type(editor, "xyz");
    expect(editor.state.doc.textContent).toBe(`${prefix}\`xyz\``);

    editor.commands.setTextSelection(prefix.length + 6);
    expect(editor.state.doc.firstChild?.toJSON().content).toEqual(content);
  });

  function marked(editor: Editor, name: string) {
    const text: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
        text.push(node.text ?? "");
      }
    });
    return text;
  }

  /** Types `text` into a backtick pair and steps the caret out so it formats. */
  function typeCode(editor: Editor, text: string) {
    const offset = editor.state.selection.from;
    type(editor, "``");
    editor.commands.setTextSelection(offset + 1);
    type(editor, text);
    editor.commands.setTextSelection(offset + text.length + 2);
    expect(marked(editor, "code")).toContain(text);
  }

<<<<<<< HEAD
  it.each([{ mark: "bold", open: "**" }])(
    "keeps a $mark delimiter inside an earlier code span literal",
    ({ mark, open }) => {
      const editor = editorFor();
      typeCode(editor, `${open}foo`);
      type(editor, ` bar \`${open}`);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`${open}foo\` bar \`${open}`);
      expect(marked(editor, mark)).toEqual([]);
      expect(marked(editor, "code")).toEqual([`${open}foo`]);
    },
  );

  it.each(["use __dirname and __filename", "open __init__.py now"])(
    "keeps typed double underscores literal in %j",
    (input) => {
      const editor = editorFor();
      type(editor, input);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(input);
      expect(marked(editor, "bold")).toEqual([]);
    },
  );
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each([
    { mark: "italic", open: "*" },
    { mark: "bold", open: "**" },
    { mark: "strike", open: "~~" },
  ])("keeps a $mark delimiter inside an earlier code span literal", ({ mark, open }) => {
    const editor = editorFor();
    typeCode(editor, `${open}foo`);
    type(editor, ` bar \`${open}`);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`${open}foo\` bar \`${open}`);
    expect(marked(editor, mark)).toEqual([]);
    expect(marked(editor, "code")).toEqual([`${open}foo`]);
  });

  it.each([
    { mark: "italic", open: "*" },
    { mark: "bold", open: "**" },
    { mark: "strike", open: "~~" },
  ])("still wraps a code span in $mark when both delimiters are outside it", ({ mark, open }) => {
    const editor = editorFor();
    type(editor, open);
    typeCode(editor, "foo");
    type(editor, ` bar${open}`);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${open}\`foo\` bar${open}`);
    expect(marked(editor, mark)).toEqual(["foo", " bar"]);

    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: `${open}foo tail ` },
            { type: "text", text: "x", marks: [{ type: "code" }] },
          ],
        },
      ],
    });
    editor.commands.setTextSelection({
      from: open.length + 4,
      to: editor.state.doc.content.size - 1,
    });
    type(editor, open);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${open}foo${open}`);
    expect(marked(editor, mark)).toEqual(["foo"]);
  });
=======
  it.each([
    { mark: "italic", open: "*" },
    { mark: "bold", open: "**" },
    { mark: "strike", open: "~~" },
  ])("keeps a $mark delimiter inside an earlier code span literal", ({ mark, open }) => {
    const editor = editorFor();
    typeCode(editor, `${open}foo`);
    type(editor, ` bar \`${open}`);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`${open}foo\` bar \`${open}`);
    expect(marked(editor, mark)).toEqual([]);
    expect(marked(editor, "code")).toEqual([`${open}foo`]);
  });
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});

describe("surroundSelectionWithMark", () => {
  it.each([
    ["`", "hello", "say `hello` now"],
    ["*", "hello", "say *hello* now"],
  ])("formats a selection with %s like typed markers (%j)", (marker, selected, expected) => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text(`say ${selected} now`)),
    ]);
    const to = 5 + selected.length;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, 5, to) });
    const tr = surroundSelectionWithMark(state, 5, to, marker);
    expect(tr).not.toBeNull();
    const formatted = state.apply(tr!);
    const typed = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(expected, (name) => ({
        label: name,
        description: null,
      })),
    );
    expect(formatted.doc.eq(typed)).toBe(true);
    expect(serializeEditorDoc(formatted.doc).value).toBe(expected);
    expect(formatted.doc.textBetween(formatted.selection.from, formatted.selection.to)).toBe(
      selected,
    );
  });
});
