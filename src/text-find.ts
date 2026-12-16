// Both the desktop and the sandboxed preview search their own document.
export function textSearch(query: string) {
  const needle = query.toLocaleLowerCase();
  const matches: {
    start: number;
    end: number;
    node?: Text;
    line?: HTMLElement;
  }[] = [];
  const collect = (
    source: string,
    target?: { node: Text } | { line: HTMLElement },
  ) => {
    const text = source.toLocaleLowerCase();
    for (
      let at = text.indexOf(needle);
      at >= 0;
      at = text.indexOf(needle, at + Math.max(1, needle.length))
    )
      matches.push({ start: at, end: at + query.length, ...target });
  };

  function collectContent(content: HTMLElement) {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        return parent?.closest(
          "textarea,input,script,style,.composer,.review-header,.review-form,[data-history-navigation]",
        ) || !parent?.getClientRects().length
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    const patch = content.querySelector<HTMLElement>(".repository-diff > pre");
    let searchedPatch = false;
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (patch?.contains(node)) {
        if (!searchedPatch) collect(patch.textContent!, { line: patch });
        searchedPatch = true;
      } else collect(node.textContent ?? "", { node: node as Text });
    }
  }
  function index(current: number, forward: boolean, next: boolean) {
    return matches.length
      ? next
        ? (current + (forward ? 1 : -1) + matches.length) % matches.length
        : forward
          ? 0
          : matches.length - 1
      : -1;
  }
  return { matches, collect, collectContent, index };
}
