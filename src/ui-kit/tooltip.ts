export function actionTooltip(button: HTMLButtonElement, label: string) {
  button.removeAttribute("title");
  const tooltip = document.createElement("span");
  tooltip.className = "action-tooltip";
  tooltip.setAttribute("popover", "hint");
  tooltip.setAttribute("role", "tooltip");
  const name = document.createElement("span");
  name.textContent = label;
  const keys = document.createElement("kbd");
  keys.className = "shortcut-hint";
  keys.hidden = true;
  tooltip.append(name, keys);

  let timer: ReturnType<typeof setTimeout>;
  const open = () => {
    clearTimeout(timer);
    if (!button.isConnected || document.querySelector("dialog[open]")) return;
    if (!tooltip.isConnected) button.after(tooltip);
    tooltip.showPopover({ source: button });
  };
  const close = () => {
    clearTimeout(timer);
    if (tooltip.matches(":popover-open")) tooltip.hidePopover();
  };
  const leave = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (
        !button.matches(":hover, :focus-visible") &&
        !tooltip.matches(":hover")
      )
        close();
    }, 120);
  };
  button.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    clearTimeout(timer);
    timer = setTimeout(open, 350);
  });
  button.addEventListener("pointerleave", leave);
  button.addEventListener("focus", () => {
    if (button.matches(":focus-visible")) open();
  });
  button.addEventListener("blur", leave);
  button.addEventListener("click", close);
  tooltip.addEventListener("pointerenter", () => clearTimeout(timer));
  tooltip.addEventListener("pointerleave", leave);

  return (shortcut: string) => {
    keys.textContent = shortcut;
    keys.hidden = !shortcut;
    if (shortcut) button.setAttribute("aria-description", shortcut);
    else button.removeAttribute("aria-description");
  };
}
