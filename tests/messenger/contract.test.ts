import assert from "node:assert/strict";
import test from "node:test";
import {
  readMessengerAnswer,
  readMessengerInput,
} from "../../src/messenger.ts";

const options = [
  { id: "mac", label: "macOS" },
  { id: "linux", label: "Linux" },
];

test("messenger validates explicit text, optional questions and a distinct final", () => {
  assert.deepEqual(readMessengerInput({ text: "Progress" }), {
    final: false,
    text: "Progress",
  });
  assert.deepEqual(readMessengerInput({ text: "Done", final: true }), {
    final: true,
    text: "Done",
  });
  assert.deepEqual(
    readMessengerInput({ question: { kind: "text", prompt: "What changed?" } }),
    {
      text: "",
      final: false,
      question: { kind: "text", prompt: "What changed?" },
    },
  );
  assert.throws(() =>
    readMessengerInput({
      text: "Done",
      final: true,
      question: { kind: "text", prompt: "What changed?" },
    }),
  );
  assert.throws(() => readMessengerInput({ text: "" }));
  assert.throws(() => readMessengerInput({ question: { kind: "menu" } }));
  assert.throws(() =>
    readMessengerInput({
      question: {
        kind: "single",
        prompt: "Where?",
        options: [...options, options[0]],
      },
    }),
  );
});

test("messenger answers preserve choice IDs and enforce Other and free-text constraints", () => {
  const multiple = {
    kind: "multiple" as const,
    prompt: "Which systems?",
    options,
    allowOther: true,
  };
  assert.deepEqual(
    readMessengerAnswer(multiple, {
      kind: "multiple",
      selected: ["linux", "mac"],
      other: "Another system",
    }),
    { kind: "multiple", selected: ["mac", "linux"], other: "Another system" },
  );
  assert.throws(() =>
    readMessengerAnswer(multiple, { kind: "multiple", selected: ["unknown"] }),
  );
  assert.throws(() =>
    readMessengerAnswer(multiple, {
      kind: "multiple",
      selected: ["mac", "mac"],
    }),
  );
  const single = { ...multiple, kind: "single" as const };
  assert.deepEqual(
    readMessengerAnswer(single, {
      kind: "single",
      selected: [],
      other: "Other",
    }),
    { kind: "single", selected: [], other: "Other" },
  );
  assert.throws(() =>
    readMessengerAnswer(single, {
      kind: "single",
      selected: ["mac"],
      other: "Other",
    }),
  );
  assert.throws(() =>
    readMessengerAnswer(single, { kind: "single", selected: [], other: " " }),
  );
  assert.throws(() =>
    readMessengerAnswer(
      { ...single, allowOther: false },
      { kind: "single", selected: [], other: "Some system" },
    ),
  );
  const free = { kind: "text" as const, prompt: "Why?" };
  assert.deepEqual(
    readMessengerAnswer(free, { kind: "text", text: "Reason" }),
    {
      kind: "text",
      text: "Reason",
    },
  );
  assert.throws(() => readMessengerAnswer(free, { kind: "text", text: " " }));
});
