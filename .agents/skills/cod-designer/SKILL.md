---
name: cod-designer
description: Design and iterate on Cod desktop interactions with the user, from a discovery interview to a recommended interaction and a working preview. Use when the interaction itself is an open design question.
---

# Design an interaction for Cod

Use the [design guide](../../../docs/design/README.md) to find the closest task, run the gallery and trace its controls to their source. Reuse the pattern in Cod. Verify the next action and recovery in the running app with the linked tests. Update the shared example and guide when behavior changes.

## Interview the user

Start by reading the request, relevant issue, supplied reference and earlier answers. Conduct a conversation that uncovers what matters to this user. Choose the next question according to what its answer could change. A recent episode and the boundaries of the change are two possible lines of inquiry. Motivation, frequency, competing goals, familiar tools, accessibility, consequences of mistakes or how the user judges success may matter more. Follow a surprising answer. Let the user show you how they work.

Carry answers forward across iterations. Inspect facts available in Cod yourself. When the evidence is sufficient to choose a direction, summarize the intended outcome and the assumptions that matter, then proceed. Leave routine layout decisions with the designer.

## Develop a recommendation

Reuse shared UI-kit components and styles whenever available in mocks and product UI. Use the existing button variant when it fits the action.

Prefer one-word button labels when context makes the action clear. Use more words only to distinguish actions.

Inspect the exact starting surface in Cod, its transitions and the components that render it. Identify what already serves the user. Build on those controls, icons, language and spacing tokens. If an existing component appears to cause friction, reproduce it on the real surface before proposing a shared change.

Compare plausible approaches privately against what you learned. Select references for the user action they demonstrate. For example, interrupting an agent while typing has a different starting focus from stopping a run launched from a toolbar. Check the actual reference and distinguish its behavior from your inference for Cod. Choose one direction and identify the tradeoff most likely to matter.

## Exercise and present the interaction

For decisions involving changing state, build a full-window interactive mock with representative content. Start from the user's normal focus and perform the action through its outcome. Choose cases that could overturn the recommendation. In an asynchronous chat these might include a long command, an open disclosure, or background work continuing after a response ends. Try a second click without moving the pointer if the same control should close what it opened. Follow keyboard focus through the equivalent path.

Open the rendered candidate at readable size. Inspect the relevant row or column in context, including its expanded state. Fix avoidable regressions before presenting it. Show the recommendation in the user's existing Cod preview tab, refreshing the same target across iterations. Explain where to look, the reason for the choice and its material cost. Follow the user's presentation preference.

Attach each mockup to its GitHub issue or add a link the issue's readers can open. Use invented content for public issues. At handoff, link the approved revision from the issue and exercise its acceptance example with representative values through Save and reopen where applicable. On the issue, name equivalent entry points and modes and explain intended differences. Compare the same target and resulting states against the mock during acceptance.

Treat repeated feedback as evidence about the interaction model. If several spacing corrections affect one row, compare its actual component and layout with Cod before adjusting another pixel. If two disclosures feel different, compare the open panels, anchoring and dismissal as well as their triggers. Use feedback to revise the candidate and verify the affected transition. Bring back a product choice when the user's priorities genuinely determine the answer.
