import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

it.each([false, true])(
  "previews dictation without editing the draft (rich text: %s)",
  async (richTextEnabled) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const onChange = vi.fn();
    const ui = (value: string, dictationPreview: string) => (
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={value}
        cursor={value.length}
        richTextEnabled={richTextEnabled}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Type a message"
        dictationPreview={dictationPreview}
        onChange={onChange}
        onPaste={() => {}}
      />
    );
    await using screen = await render(ui("", ""));
    const editor = screen.getByRole("textbox");
    await screen.rerender(ui("", "check the bill"));
    expect(editor.element().textContent).toBe("check the bill");
    expect(screen.container.textContent).not.toContain("Type a message");
    await screen.rerender(ui("", "check the build"));
    expect(editor.element().textContent).toBe("check the build");
    expect(editorRef.current?.readSnapshot().value).toBe("");
    expect(onChange).not.toHaveBeenCalled();
    await screen.rerender(ui("", ""));
    expect(screen.container.textContent).toContain("Type a message");
    await screen.rerender(ui("Please ", "check the build"));
    expect(editor.element().textContent).toBe("Please check the build");
    await editor.click();
    await userEvent.keyboard("{End}X");
    expect(editorRef.current?.readSnapshot().value).toBe("Please X");
    await screen.rerender(ui("Please X", ""));
    expect(editor.element().textContent).toBe("Please X");
  },
);
