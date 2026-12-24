import { PreviewTabId } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";

export const BrowserAction = Schema.Struct({
  action: Schema.Literals(["snapshot", "click", "type"]),
  snapshotId: Schema.optional(Schema.NonEmptyString),
  ref: Schema.optional(Schema.NonEmptyString),
  text: Schema.optional(Schema.String),
});

export const previewBrowser = {
  parameters: Schema.Struct({ ...BrowserAction.fields, tabId: Schema.optional(PreviewTabId) }),
  description:
    "Use the replaceable semantic browser provider on a local macOS desktop tab. Start with action snapshot. To click or type, pass the returned snapshotId and ref, plus text for type. Omit trailing newlines. Take a new snapshot after each action or after two minutes. Snapshots pick up provider configuration changes without reloading the tab. For other hosts use preview_snapshot and preview_act. Write only on user request.",
};
