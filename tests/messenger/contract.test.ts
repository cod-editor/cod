import assert from "node:assert/strict";
import test from "node:test";
import {
  readMessengerAnswer,
  readMessengerAnswerValue,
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

test("messenger answers preserve choice IDs and always accept a custom choice answer", () => {
  const multiple = {
    kind: "multiple" as const,
    prompt: "Which systems?",
    options,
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
  const savedChoice = { ...single, allowOther: false };
  const custom = { kind: "single", selected: [], other: "Some system" };
  assert.deepEqual(readMessengerAnswer(savedChoice, custom), custom);
  for (const question of [single, savedChoice])
    assert.deepEqual(
      readMessengerAnswerValue(readMessengerInput({ question }), custom),
      custom,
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

test("Messenger question groups validate atomically and order answers by stable ID", () => {
  const first = {
    id: "platform",
    label: "Platform",
    kind: "single",
    prompt: "Platform?",
    options,
  };
  const last = { id: "note", label: "Note", kind: "text", prompt: "Note?" };
  const question = { kind: "text", prompt: "Singleton?" };
  const input = readMessengerInput({ questions: [first, last] });
  assert.equal(input.text, "");
  assert.equal(input.final, false);
  assert.deepEqual(
    input.questions?.map(({ id }) => id),
    ["platform", "note"],
  );
  for (const bad of [
    { question, questions: [first, last] },
    { final: true, questions: [first, last] },
    { questions: [first] },
    { questions: [first, first] },
    { questions: [first, { ...last, questions: [first] }] },
    { questions: [first, { ...last, label: "a".repeat(25) }] },
  ])
    assert.throws(() => readMessengerInput(bad));

  const choose = {
    id: "platform",
    answer: { kind: "single", selected: ["linux"] },
  };
  const text = { id: "note", answer: { kind: "text", text: "Invented" } };
  const group = (answers: unknown[]) => ({ kind: "group", answers });
  assert.deepEqual(
    readMessengerAnswerValue(input, group([text, choose])),
    group([choose, text]),
  );
  for (const bad of [
    group([choose]),
    group([choose, choose]),
    group([choose, { ...text, id: "another" }]),
    group([choose, { ...text, answer: { kind: "text", text: " " } }]),
    group([
      choose,
      { ...text, answer: { kind: "text", text: "".repeat(16_384) } },
    ]),
    choose.answer,
  ])
    assert.throws(() => readMessengerAnswerValue(input, bad));
});
