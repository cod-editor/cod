import type { CodexQuestion } from "../codex-questions";
import type {
  MessengerAnswer,
  MessengerMessage,
  MessengerQuestion,
} from "../messenger";
import { actionRow, uiButton } from "../ui-kit";
import type { Invoke } from "./contracts";

interface QuestionDraft {
  selected: Set<string>;
  other: boolean;
  text: string;
  sending?: boolean;
  error?: string;
}

export function createAsyncQuestions(invoke: Invoke, invalidate: () => void) {
  const drafts = new Map<string, QuestionDraft>();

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
      answer?: MessengerMessage["answer"];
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
    const status = (text: string, error = false) => {
      const element = document.createElement("div");
      element.className = error ? "action-error" : "async-question-status";
      element.setAttribute("role", error ? "alert" : "status");
      element.textContent = text;
      field.append(element);
    };
    if (state.status) {
      status(state.status);
      if (state.status === "Answered" || state.status === "Question closed")
        drafts.delete(key);
      return form;
    }

    const draft = drafts.get(key) ?? {
      selected: new Set(state.selected ? [state.selected] : []),
      other: false,
      text: "",
    };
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
      const labels = question.kind === "text" ? [] : question.options;
      answer.textContent =
        value.kind === "text"
          ? value.text
          : [
              ...labels
                .filter(({ id }) => value.selected.includes(id))
                .map(({ label }) => label),
              ...(value.other === undefined ? [] : [value.other]),
            ].join(", ");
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

    const text = document.createElement("textarea");
    text.setAttribute(
      "aria-label",
      question.kind === "text" || state.selected
        ? "Your answer"
        : "Other answer",
    );
    text.dataset.focusKey = `${key}:answer`;
    text.rows = 2;
    text.maxLength = 16_384;
    text.value = draft.text;
    const send = uiButton("Send answer", "primary");
    send.type = "submit";
    send.dataset.focusKey = `${key}:send`;
    const answerValue = (): MessengerAnswer | undefined => {
      const value = draft.text.trim();
      if (question.kind === "text")
        return value ? { kind: "text", text: value } : undefined;
      if (draft.other && !value) return undefined;
      if (!draft.selected.size && !draft.other) return undefined;
      return {
        kind: question.kind,
        selected: question.options
          .filter(({ id }) => draft.selected.has(id))
          .map(({ id }) => id),
        ...(draft.other ? { other: value } : {}),
      };
    };
    const sync = (target: HTMLFormElement) => {
      const own = target.querySelector("textarea");
      if (own) own.hidden = question.kind !== "text" && !draft.other;
      const button = target.querySelector<HTMLButtonElement>('[type="submit"]');
      if (button) button.disabled = !answerValue();
    };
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
          if (choice.form) sync(choice.form);
        };
        input.onkeydown = (event) => {
          if (event.key !== "Enter" || event.isComposing) return;
          event.preventDefault();
          if (event.repeat) return;
          const current = (event.currentTarget as HTMLInputElement).form;
          if (draft.other && !draft.text.trim())
            current?.querySelector("textarea")?.focus();
          else current?.requestSubmit();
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
    text.onkeydown = (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!event.repeat)
        (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    };
    field.disabled = !enabled || !!draft.sending;
    field.append(text, actionRow(send));
    if (state.unavailable) status(state.unavailable);
    else if (draft.error) status(draft.error, true);
    else if (draft.sending) status("Sending answer…");
    form.onsubmit = (event) => {
      event.preventDefault();
      const current = event.currentTarget as HTMLFormElement;
      const answer = answerValue();
      if (answer && !current.querySelector("fieldset")?.disabled)
        submit(answer, current);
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
      message: MessengerMessage,
      enabled: boolean,
      canRetry: boolean,
      unavailable?: string,
      requestEnded = false,
    ) {
      return render(
        JSON.stringify([conversationId, message.id]),
        message.question!,
        enabled,
        (answer, sendSaved) =>
          invoke(
            "conversation.messenger-answer",
            {
              id: conversationId,
              messageId: message.id,
              answer,
              ...(sendSaved && { sendSaved }),
            },
            { reportError: false },
          ),
        { answer: message.answer, canRetry, unavailable, requestEnded },
      );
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
