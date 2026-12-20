const checks: Record<string, string[]> = {
  buttons: [
    "Save and check for the confirmation.",
    "Open More actions and choose Reset. The confirmation clears.",
    "Tab past Unavailable. It should never take focus.",
  ],
  "segmented-control": [
    "Set the width to 160 px and the interface to 18 px.",
    "Select All files. README.md appears beside notes.md.",
    "Press Tab. All files stays selected as focus moves to the layout group.",
  ],
  choices: [
    "Open the model menu and choose the longest name.",
    "Switch to Narrow. The effort control should remain reachable.",
    "Open effort and press Escape. Its previous choice stays visible.",
  ],
  select: [
    "Choose the longest option.",
    "Try Narrow and larger text. Open the list to read the full option.",
    "Tab leaves the group without stopping on the disabled select.",
  ],
  switch: [
    "Click the label for Wrap long lines.",
    "A reset arrow appears. Activate it.",
    "Press Space. Focus should still be on the switch.",
  ],
  dialog: [
    "Open Preferences and change a setting.",
    "Press Escape and then Enter.",
    "The same dialog should reopen with its sample defaults.",
  ],
  fields: [
    "Delete the file name. Keep the description.",
    "Press Enter and check that focus stays with the invalid field.",
    "Enter a name and submit again. The description survives.",
  ],
  stepper: [
    "Enter 12. Decrease becomes unavailable.",
    "Increase once. The sample grows by one pixel.",
    "Enter 22. Increase becomes unavailable.",
  ],
  picker: [
    "Type retry and press ↓. The test file becomes active.",
    "Press Enter. The opened name should match the highlight.",
    "Type zzz. No stale result should open when you press Enter.",
  ],
  menus: [
    "Open More actions.",
    "Dismiss it with Escape and check that the trigger regains focus.",
    "Open it again and select Copy path. Check the sample result.",
  ],
  tools: [
    "Choose Next file twice.",
    "Check that the arrows stay in place as names change.",
    "Advance once more to return to the first file.",
  ],
  tree: [
    "Select the long test file.",
    "Focus the vertical separator and press Home. The width stops at 160 px.",
    "Press End. The selection and indentation should survive resizing.",
  ],
  tabs: [
    "Select Tests.",
    "Tab to a neighboring title. The content should stay put.",
    "Press Enter. The panel should show the selected tab.",
  ],
  editor: [
    "Select across two lines of code.",
    "Copy and paste into the editor. Line numbers should stay outside the pasted text.",
    "Undo the paste and check the highlighted text.",
  ],
  focus: [
    "Select one word in the draft.",
    "Open Discard and press Escape.",
    "Type one character. Only the selected word should change.",
  ],
  pending: [
    "Click Connect twice quickly. Only one attempt starts.",
    "Wait for the simulated error.",
    "Retry once. The error should clear and Connected should appear.",
  ],
  "warnings-and-errors": [
    "Edit the review comment and open the working file. The comment survives.",
    "Edit the draft and retry. Type again without clicking.",
    "Reconnect. The search field should still contain the original query.",
  ],
  review: [
    "Change the comment.",
    "Change the working file. Check that the warning appears and the comment survives.",
    "Approve. The result should refer to the displayed revision.",
  ],
};

export default checks;
