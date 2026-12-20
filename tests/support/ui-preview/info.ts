const info: Record<string, string[]> = {
  "segmented-control": [
    "Choose one of a few visible options. The view changes immediately.",
    "Keep the segments equally wide inside one outline. Let the parent choose the group width. For an independent on/off setting, use a switch.",
    "Tab enters at the selected option. Use ← and → to change it. Tab again leaves the group. The selected fill stays visible.",
    'segmentedControl("Review files", [\n  ["changed", "Changed"],\n  ["all", "All files"]\n], "changed")',
  ],
  buttons: [
    "Run an action, such as saving a draft.",
    "Use a short verb. Give the main decision primary emphasis. Keep related actions together.",
    "Tab skips disabled buttons. Enter or Space runs the focused action. Escape closes an open menu.",
    'uiButton("Save", "primary", icon("check"))',
  ],
  choices: [
    "Keep a frequently used choice close to its task.",
    "Use a compact trigger when a toolbar has limited room. Choose a long model name and check that the neighboring control stays reachable.",
    "Enter opens the menu. Use ↑ and ↓ to move, Enter to choose and Escape to return.",
    'choiceTrigger("Medium")',
  ],
  select: [
    "Pick one value from a longer list.",
    "Use a labeled native select. Try a long option at narrow width and check that its full text remains accessible.",
    "Tab focuses the active field. Use the arrow keys to change the value. Disabled fields are skipped.",
    "selectField(input)",
  ],
  switch: [
    "Turn an independent setting on or off.",
    "Keep the same label in both states. Offer Reset when a preference differs from its default.",
    "Space toggles the setting. Reset restores the default and returns focus to the switch.",
    'const input = uiSwitch()\nsettingEntry("Wrap long lines", input)',
  ],
  dialog: [
    "Ask for a decision that needs its own focus.",
    "Give the dialog a clear title and a safe initial focus. Keep routine feedback next to the affected work.",
    "Tab stays inside. Escape cancels and returns focus to the opener. Verify that the next key reaches it.",
    'const dialog = dialogSurface("Example dialog")\ndialogRegions(dialog, "Example dialog")',
  ],
  "warnings-and-errors": [
    "Show what happened, what’s safe and what the user can do next.",
    "Keep the message close to the affected work. A warning can leave the action available. A failed save must preserve the draft. These examples use temporary data.",
    "Activate Retry save or Reconnect with Enter. Type again to check that focus returned to the draft or search field.",
    'notice("Couldn’t save draft.", "error", uiButton("Retry save"))',
  ],
};
export default info;
