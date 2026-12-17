import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

it.each([false, true])(
  "previews dictation without editing the draft (rich text: %s)",
  async (richTextEnabled) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const onChange = vi.fn();
    const listeners = new Set<() => void>();
    let preview = { committed: "", tentative: "" };
    const session = {
      subscribeActivity(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getActivity: () => ({ preview }),
    };
    const speak = async (tentative: string, committed = "") => {
      await act(() => {
        preview = { committed, tentative };
        for (const listener of listeners) listener();
      });
    };
    const ui = (value: string, recording = true) => (
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={value}
        cursor={value.length}
        richTextEnabled={richTextEnabled}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Type a message"
        dictationSession={recording ? session : undefined}
        onChange={onChange}
        onPaste={() => {}}
      />
    );
    await using screen = await render(ui(""));
    const editor = screen.getByRole("textbox");
    await speak("check the bill");
    expect(editor.element().textContent).toBe("check the bill");
    expect(screen.container.textContent).not.toContain("Type a message");
    const widget = editor.element().querySelector(".ProseMirror-widget");
    await speak("the build", "check ");
    expect(editor.element().querySelector(".ProseMirror-widget")).toBe(widget);
    expect(editor.element().textContent).toBe("check the build");
    expect(editorRef.current?.readSnapshot().value).toBe("");
    expect(onChange).not.toHaveBeenCalled();
    await speak("");
    expect(screen.container.textContent).toContain("Type a message");
    const long = "speech ".repeat(500);
    await speak(long);
    const box = editor.element();
    expect(box.scrollTop).toBeGreaterThan(0);
    box.scrollTo({ top: 0 });
    await speak(long + "end");
    expect(box.scrollTop).toBe(0);
    await screen.rerender(ui("Please "));
    await speak("check the build");
    expect(editor.element().textContent).toBe("Please check the build");
    await editor.click();
    await userEvent.keyboard("{End}X");
    expect(editorRef.current?.readSnapshot().value).toBe("Please X");
    expect(editor.element().textContent).toBe("Please X check the build");
    await screen.rerender(ui("Please X", false));
    expect(listeners.size).toBe(0);
    expect(editor.element().textContent).toBe("Please X");
  },
);
