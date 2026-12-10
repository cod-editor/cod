import type {
  MessengerGroupAnswer,
  MessengerQuestionItem,
} from "../../../../src/messenger";

export const messengerQuestionGroup: Array<
  MessengerQuestionItem & { allowOther?: boolean }
> = [
  {
    id: "platform",
    label: "Platform",
    kind: "single",
    prompt: "Which invented platform?",
    options: [
      { id: "linux", label: "Linux" },
      { id: "mac", label: "macOS" },
    ],
    allowOther: true,
  },
  {
    id: "coverage",
    label: "Coverage",
    kind: "multiple",
    prompt: "Which invented checks?",
    options: [
      { id: "unit", label: "Unit tests" },
      { id: "browser", label: "Browser tests" },
    ],
    allowOther: false,
  },
  {
    id: "note",
    label: "Note",
    kind: "text",
    prompt: "Add an invented note.",
  },
];

export const storedMessengerQuestionGroup = messengerQuestionGroup.map(
  ({ allowOther: _allowOther, ...question }) => question,
);

export const messengerGroupAnswer: MessengerGroupAnswer = {
  kind: "group",
  answers: [
    { id: "platform", answer: { kind: "single", selected: ["linux"] } },
    {
      id: "coverage",
      answer: { kind: "multiple", selected: ["unit", "browser"] },
    },
    { id: "note", answer: { kind: "text", text: "An invented grouped reply" } },
  ],
};
