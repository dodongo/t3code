import * as Predicate from "effect/Predicate";

const RETIRED_FORK_KEYBINDING_COMMANDS: ReadonlySet<unknown> = new Set([
  "voice.cycle",
  "voice.off",
]);

/** Drops saved entries for commands the fork removed, which the startup default sync wrote for every user. */
export function withoutRetiredForkKeybindings(
  entries: ReadonlyArray<unknown>,
): ReadonlyArray<unknown> {
  return entries.filter(
    (entry) => !(Predicate.isObject(entry) && RETIRED_FORK_KEYBINDING_COMMANDS.has(entry.command)),
  );
}
