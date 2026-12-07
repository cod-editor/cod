import type { CodexQuestion } from "../codex-questions";
import type {
  MessengerAnswer,
  MessengerAnswerValue,
  MessengerEntry,
  MessengerGroupAnswer,
  MessengerMessage,
  MessengerQuestion,
  MessengerQuestionItem,
} from "../messenger";
import { actionRow, icon, uiButton } from "../ui-kit";
import type { Invoke } from "./contracts";

interface QuestionDraft {
  selected: Set<string>;
  other: boolean;
  text: string;
  sending?: boolean;
  error?: string;
}

type Delivery = NonNullable<MessengerMessage["answer"]>["delivery"];

function newDraft(selected?: string): QuestionDraft {
  return {
    selected: new Set(selected ? [selected] : []),
    other: false,
    text: "",
  };
}

function answerValue(
  question: MessengerQuestion,
  draft: QuestionDraft,
): MessengerAnswer | undefined {
  const value = draft.text.trim();
  if (question.kind === "text")
    return value ? { kind: "text", text: value } : undefined;
  if (draft.other && !value) return;
  if (!draft.selected.size && !draft.other) return;
  return {
    kind: question.kind,
    selected: question.options
      .filter(({ id }) => draft.selected.has(id))
      .map(({ id }) => id),
    ...(draft.other ? { other: value } : {}),
  };
}

function answerText(
  question: MessengerQuestion,
  answer: MessengerAnswer,
): string {
  if (answer.kind === "text") return answer.text;
  return [
    ...(question.kind === "text" ? [] : question.options)
      .filter(({ id }) => answer.selected.includes(id))
      .map(({ label }) => label),
    ...(answer.other === undefined ? [] : [answer.other]),
  ].join(", ");
}

function questionStatus(text: string, error = false): HTMLElement {
  const element = document.createElement("div");
  element.className = error ? "action-error" : "async-question-status";
  element.setAttribute("role", error ? "alert" : "status");
  element.textContent = text;
  return element;
}

function appendAnswerFields(
  field: HTMLFieldSetElement,
  key: string,
  question: MessengerQuestion,
  draft: QuestionDraft,
  {
    textLabel,
    sync,
    advance,
    enterText,
  }: {
    textLabel: string;
    sync: (form: HTMLFormElement) => void;
    advance: (form: HTMLFormElement) => void;
    enterText?: boolean;
  },
) {
  const text = document.createElement("textarea");
  text.setAttribute("aria-label", textLabel);
  text.dataset.focusKey = `${key}:answer`;
  text.rows = 2;
  text.maxLength = 16_384;
  text.value = draft.text;
  text.hidden = question.kind !== "text" && !draft.other;
  if (question.kind !== "text") {
    const options = document.createElement("div");
    options.className = "async-question-options";
    const choices = [...question.options];
    if (question.allowOther)
      choices.push({
        id: "",
        label: choices.some(({ label }) => label === "Other")
          ? "Write my own answer"
          : "Other",
      });
    for (const { id, label } of choices) {
      const input = document.createElement("input");
      input.type = question.kind === "multiple" ? "checkbox" : "radio";
      input.name = key;
      input.checked = id ? draft.selected.has(id) : draft.other;
      input.dataset.focusKey = `${key}:choice:${id}`;
      input.onchange = (event) => {
        const choice = event.currentTarget as HTMLInputElement;
        if (question.kind === "single") {
          draft.selected.clear();
          draft.other = false;
        }
        if (!id) draft.other = choice.checked;
        else if (choice.checked) draft.selected.add(id);
        else draft.selected.delete(id);
        const own = choice.closest("fieldset")?.querySelector("textarea");
        if (own) own.hidden = !draft.other;
        if (choice.form) sync(choice.form);
      };
      input.onkeydown = (event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        if (event.repeat) return;
        const current = (event.currentTarget as HTMLInputElement).form;
        if (draft.other && !draft.text.trim())
          current?.querySelector("textarea")?.focus();
        else if (current) advance(current);
      };
      const item = document.createElement("label");
      const caption = document.createElement("span");
      caption.textContent = label;
      item.append(input, caption);
      options.append(item);
    }
    field.append(options);
  }
  text.oninput = (event) => {
    const own = event.currentTarget as HTMLTextAreaElement;
    draft.text = own.value;
    if (own.form) sync(own.form);
  };
  if (enterText)
    text.onkeydown = (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      const current = (event.currentTarget as HTMLTextAreaElement).form;
      if (!event.repeat && current) advance(current);
    };
  field.append(text);
}

export function createAsyncQuestions(invoke: Invoke, invalidate: () => void) {
  const drafts = new Map<string, QuestionDraft>();
  type GroupDraft = {
    current: string | null;
    answers: Map<string, QuestionDraft>;
    sending?: boolean;
    error?: string;
  };
  const groups = new Map<string, GroupDraft>();

  function render(
    key: string,
    question: MessengerQuestion,
    enabled: boolean,
    sendAnswer: (
      answer: MessengerAnswer,
      sendSaved: boolean,
    ) => Promise<unknown>,
    state: {
      selected?: string;
      status?: string;
      answer?: { value: MessengerAnswer; delivery: Delivery };
      canRetry?: boolean;
      unavailable?: string;
      requestEnded?: boolean;
    } = {},
  ) {
    const form = document.createElement("form");
    form.className = "async-question-card";
    form.dataset.focusKey = key;
    form.setAttribute("aria-label", question.prompt);
    const field = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = question.prompt;
    field.append(legend);
    form.append(field);
    const status = (text: string, error = false) =>
      field.append(questionStatus(text, error));
    if (state.status) {
      status(state.status);
      if (state.status === "Answered" || state.status === "Question closed")
        drafts.delete(key);
      return form;
    }

    const draft = drafts.get(key) ?? newDraft(state.selected);
    drafts.set(key, draft);
    const submit = (
      answer: MessengerAnswer,
      current: HTMLFormElement,
      sendSaved = false,
    ) => {
      if (draft.sending) return;
      const pane = current.closest(".chat-body");
      const restore = current.contains(document.activeElement);
      draft.sending = true;
      draft.error = undefined;
      void sendAnswer(answer, sendSaved)
        .then(() => {
          if (restore) restoreQuestionFocus(pane);
        })
        .catch((error: unknown) => {
          draft.error = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          draft.sending = false;
          invalidate();
        });
      invalidate();
    };

    if (state.answer) {
      const { value, delivery } = state.answer;
      const reply = document.createElement("div");
      reply.className = "async-question-reply";
      const caption = document.createElement("span");
      caption.className = "async-question-status";
      caption.textContent = "Your answer — ";
      const answer = document.createElement("span");
      answer.textContent = answerText(question, value);
      reply.append(caption, answer);
      field.append(reply);
      if (delivery === "recorded") {
        status(
          state.requestEnded
            ? "Answer saved. The original request ended."
            : "Answer saved. Delivery is pending.",
        );
        const retry = uiButton("Send saved answer");
        retry.dataset.focusKey = `${key}:send-saved`;
        retry.disabled = !state.canRetry || !!draft.sending;
        retry.onclick = (event) => {
          const current = (event.currentTarget as HTMLButtonElement).form;
          if (current) submit(value, current, true);
        };
        field.append(actionRow(retry));
      } else if (delivery === "sending") {
        status("Sending answer…");
      } else if (delivery === "uncertain") {
        status("Answer delivery unconfirmed.");
      }
      if (draft.error) status(draft.error, true);
      if (delivery === "delivered" || delivery === "uncertain")
        drafts.delete(key);
      return form;
    }

    const send = uiButton("Send answer", "primary");
    send.type = "submit";
    send.dataset.focusKey = `${key}:send`;
    const sync = (target: HTMLFormElement) => {
      const button = target.querySelector<HTMLButtonElement>('[type="submit"]');
      if (button) button.disabled = !answerValue(question, draft);
    };
    appendAnswerFields(field, key, question, draft, {
      textLabel:
        question.kind === "text" || state.selected
          ? "Your answer"
          : "Other answer",
      sync,
      advance: (current) => current.requestSubmit(),
      enterText: true,
    });
    field.disabled = !enabled || !!draft.sending;
    field.append(actionRow(send));
    if (state.unavailable) status(state.unavailable);
    else if (draft.error) status(draft.error, true);
    else if (draft.sending) status("Sending answer…");
    form.onsubmit = (event) => {
      event.preventDefault();
      const current = event.currentTarget as HTMLFormElement;
      const answer = answerValue(question, draft);
      if (answer && !current.querySelector("fieldset")?.disabled)
        submit(answer, current);
    };
    sync(form);
    return form;
  }

  function renderGroup(
    key: string,
    questions: MessengerQuestionItem[],
    enabled: boolean,
    sendAnswer: (
      answer: MessengerGroupAnswer,
      sendSaved: boolean,
    ) => Promise<unknown>,
    receipt: { value: MessengerGroupAnswer; delivery: Delivery } | undefined,
    canRetry: boolean,
    unavailable?: string,
    requestEnded = false,
  ) {
    const form = document.createElement("form");
    form.className =
      "async-question-card async-question-messenger async-question-group";
    form.dataset.focusKey = key;
    form.setAttribute("aria-label", "Questions from the agent");
    const draft: GroupDraft = groups.get(key) ?? {
      current: questions[0].id,
      answers: new Map(questions.map(({ id }) => [id, newDraft()])),
    };
    groups.set(key, draft);
    const saved = new Map(
      receipt?.value.answers.map(({ id, answer }) => [id, answer]),
    );
    const groupAnswer = (): MessengerGroupAnswer | undefined => {
      const answers: MessengerGroupAnswer["answers"] = [];
      for (const question of questions) {
        const answer = answerValue(question, draft.answers.get(question.id)!);
        if (!answer) return;
        answers.push({ id: question.id, answer });
      }
      return { kind: "group", answers };
    };
    const submit = (
      answer: MessengerGroupAnswer,
      current: HTMLFormElement,
      sendSaved = false,
    ) => {
      if (draft.sending) return;
      const restore = current.contains(document.activeElement);
      const pane = current.closest(".chat-body");
      draft.sending = true;
      draft.error = undefined;
      void sendAnswer(answer, sendSaved)
        .catch((error: unknown) => {
          draft.error = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          draft.sending = false;
          invalidate();
          if (!restore) return;
          requestAnimationFrame(() => {
            if (!pane?.isConnected || document.activeElement !== document.body)
              return;
            const own = pane.querySelector(
              `[data-focus-key="${CSS.escape(key)}"]`,
            );
            own
              ?.querySelector<HTMLElement>(
                "[data-question-receipt], button[type=submit]:enabled, [data-send-saved]:enabled",
              )
              ?.focus({ preventScroll: true });
          });
        });
      invalidate();
    };
    const choose = (current: HTMLFormElement, id: string | null) => {
      if (draft.sending) return;
      draft.current = id;
      invalidate();
      current
        .querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
    };
    const summary = (editable: boolean) => {
      const list = document.createElement("dl");
      list.className = "async-question-summary";
      for (const question of questions) {
        const row = document.createElement("div");
        const title = document.createElement("dt");
        if (editable) {
          const edit = uiButton(question.label, "quiet");
          edit.classList.add("embedded", "compact-text");
          edit.dataset.focusKey = `${key}:edit:${question.id}`;
          edit.onclick = (event) => {
            const current = (event.currentTarget as HTMLButtonElement).form;
            if (current) choose(current, question.id);
          };
          title.append(edit);
        } else title.textContent = question.label;
        const description = document.createElement("dd");
        const answer =
          saved.get(question.id) ??
          answerValue(question, draft.answers.get(question.id)!);
        description.textContent = answer
          ? answerText(question, answer)
          : "Not answered";
        row.append(title, description);
        list.append(row);
      }
      return list;
    };
    if (receipt) {
      const status = questionStatus(
        receipt.delivery === "delivered"
          ? "Answers submitted"
          : receipt.delivery === "sending"
            ? "Sending answers…"
            : receipt.delivery === "uncertain"
              ? "Answer delivery unconfirmed."
              : requestEnded
                ? "Answers saved. The original request ended."
                : "Answers saved. Delivery is pending.",
      );
      status.dataset.questionReceipt = "";
      status.tabIndex = -1;
      form.append(status, summary(false));
      if (receipt.delivery === "recorded") {
        const retry = uiButton("Send saved answers");
        retry.dataset.focusKey = `${key}:send-saved`;
        retry.dataset.sendSaved = "";
        retry.disabled = !canRetry || !!draft.sending;
        retry.onclick = (event) => {
          const current = (event.currentTarget as HTMLButtonElement).form;
          if (current) submit(receipt.value, current, true);
        };
        form.append(actionRow(retry));
      }
      if (draft.error) form.append(questionStatus(draft.error, true));
      if (receipt.delivery === "delivered" || receipt.delivery === "uncertain")
        groups.delete(key);
      return form;
    }

    const tabs = document.createElement("div");
    tabs.className = "async-question-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Questions");
    const entries = [
      ...questions.map(({ id, label }) => ({ id, label })),
      { id: null, label: "Submit" },
    ];
    const panel = document.createElement("div");
    panel.id = `question-panel-${encodeURIComponent(key)}`;
    panel.setAttribute("role", "tabpanel");
    for (const [index, { id, label }] of entries.entries()) {
      const tab = uiButton(label, "quiet");
      tab.classList.add("embedded", "compact-text");
      if (id !== null) tab.append(icon("check"));
      tab.dataset.focusKey = `${key}:tab:${index}`;
      tab.id = `${panel.id}-tab-${index}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", panel.id);
      const selected = id === draft.current;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected) panel.setAttribute("aria-labelledby", tab.id);
      const change = (current: HTMLButtonElement, entry: number) => {
        if (current.form) choose(current.form, entries[entry].id);
      };
      tab.onclick = (event) =>
        change(event.currentTarget as HTMLButtonElement, index);
      tab.onkeydown = (event) => {
        const length = entries.length;
        const target =
          event.key === "ArrowLeft"
            ? (index - 1 + length) % length
            : event.key === "ArrowRight"
              ? (index + 1) % length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? length - 1
                  : undefined;
        if (
          target === undefined ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.isComposing
        )
          return;
        event.preventDefault();
        change(event.currentTarget as HTMLButtonElement, target);
      };
      tabs.append(tab);
    }
    const index = questions.findIndex(({ id }) => id === draft.current);
    const go = (label: string, target: string | null) => {
      const button = uiButton(label, "quiet");
      button.classList.add("embedded", "compact-text");
      button.dataset.focusKey = `${key}:${label}:${draft.current}`;
      button.onclick = (event) => {
        const control = event.currentTarget as HTMLButtonElement;
        if (control.form) choose(control.form, target);
      };
      return button;
    };
    const sync = (target: HTMLFormElement) => {
      for (const [position, question] of questions.entries()) {
        const choice =
          target.querySelectorAll<HTMLButtonElement>('[role="tab"]')[position];
        if (choice) {
          const answered = !!answerValue(
            question,
            draft.answers.get(question.id)!,
          );
          choice.dataset.complete = String(answered);
          choice.setAttribute(
            "aria-label",
            answered ? `${question.label}, answered` : question.label,
          );
        }
      }
      const next = target.querySelector<HTMLButtonElement>(
        "[data-question-next]",
      );
      if (next && index >= 0)
        next.disabled = !answerValue(
          questions[index],
          draft.answers.get(questions[index].id)!,
        );
    };
    const controls = actionRow();
    if (index !== 0)
      controls.append(go("Back", questions.at(index < 0 ? -1 : index - 1)!.id));
    if (index < 0) {
      const heading = document.createElement("strong");
      heading.textContent = "Review answers";
      panel.append(heading, summary(true));
      const send = uiButton("Submit answers", "primary");
      send.type = "submit";
      send.dataset.focusKey = `${key}:submit`;
      send.disabled = !enabled || !!draft.sending || !groupAnswer();
      controls.append(send);
      panel.append(controls);
    } else {
      const question = questions[index];
      const field = document.createElement("fieldset");
      field.dataset.focusKey = `${key}:question:${question.id}`;
      field.disabled = !enabled || !!draft.sending;
      const legend = document.createElement("legend");
      legend.textContent = question.prompt;
      field.append(legend);
      const next = questions[index + 1]?.id ?? null;
      const answer = draft.answers.get(question.id)!;
      appendAnswerFields(field, field.dataset.focusKey, question, answer, {
        textLabel: question.kind === "text" ? "Your answer" : "Other answer",
        sync,
        advance: (current) => {
          if (answerValue(question, answer)) choose(current, next);
        },
      });
      const forward = go("Next", next);
      forward.dataset.questionNext = "";
      controls.append(forward);
      field.append(controls);
      panel.append(field);
    }
    if (unavailable) panel.append(questionStatus(unavailable));
    else if (draft.error) panel.append(questionStatus(draft.error, true));
    else if (draft.sending) panel.append(questionStatus("Sending answers…"));
    form.append(tabs, panel);
    form.onsubmit = (event) => {
      event.preventDefault();
      const current = event.currentTarget as HTMLFormElement;
      if (
        draft.current !== null ||
        !current.querySelector("button[type=submit]:enabled")
      )
        return;
      const answer = groupAnswer();
      if (answer) submit(answer, current);
    };
    sync(form);
    return form;
  }

  return {
    renderQuestion(
      conversationId: string,
      question: CodexQuestion,
      status: string,
      enabled: boolean,
      unavailable?: string,
    ) {
      const options = question.options.map((label, index) => ({
        id: String(index),
        label,
      }));
      return render(
        JSON.stringify([conversationId, question.id]),
        options.length
          ? {
              kind: "single",
              prompt: question.title,
              options,
              allowOther: true,
            }
          : { kind: "text", prompt: question.title },
        enabled,
        (answer) =>
          invoke(
            "conversation.answer-question",
            {
              id: conversationId,
              questionId: question.id,
              answer:
                answer.kind === "text"
                  ? answer.text
                  : (answer.other ?? options[Number(answer.selected[0])].label),
            },
            { reportError: false },
          ),
        { status, selected: options[0]?.id, unavailable },
      );
    },
    renderMessengerQuestion(
      conversationId: string,
      message: MessengerEntry,
      enabled: boolean,
      canRetry: boolean,
      unavailable?: string,
      requestEnded = false,
    ) {
      const key = JSON.stringify([conversationId, message.id]);
      const sendAnswer = (answer: MessengerAnswerValue, sendSaved: boolean) =>
        invoke(
          "conversation.messenger-answer",
          {
            id: conversationId,
            messageId: message.id,
            answer,
            ...(sendSaved && { sendSaved }),
          },
          { reportError: false },
        );
      if (message.questions)
        return renderGroup(
          key,
          message.questions,
          enabled,
          sendAnswer,
          message.answer,
          canRetry,
          unavailable,
          requestEnded,
        );
      const card = render(key, message.question!, enabled, sendAnswer, {
        answer: message.answer,
        canRetry,
        unavailable,
        requestEnded,
      });
      card.classList.add("async-question-messenger");
      return card;
    },
  };
}

function restoreQuestionFocus(pane: Element | null) {
  requestAnimationFrame(() => {
    if (!pane?.isConnected || document.activeElement !== document.body) return;
    (
      pane.querySelector<HTMLInputElement>(
        ".async-question-card fieldset:not(:disabled) input:checked, .async-question-card fieldset:not(:disabled) textarea:not([hidden])",
      ) ?? pane.querySelector<HTMLTextAreaElement>(".composer textarea")
    )?.focus();
  });
}
