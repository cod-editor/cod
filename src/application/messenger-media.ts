import { marked } from "marked";

export function messengerImageReferences(text: string): string[] {
  const references = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type === "image") references.add(token.href);
  });
  if (references.size > 8) throw new Error("At most 8 images may be attached");
  return [...references];
}

export function messengerImagePath(reference: string): string {
  const path = decodeURIComponent(reference);
  if (
    !path ||
    path.length > 4_096 ||
    /^(?:~\/|[a-z][a-z\d+.-]*:|\/)|[\\\0?#]/i.test(path) ||
    path.split("/").includes("..")
  )
    throw new Error(
      "Messenger images require workspace-relative file references",
    );
  return path;
}

export function messengerImageFailure(
  reference: string,
  error: unknown,
): Error {
  const reason =
    error instanceof Error && !("code" in error)
      ? error.message
      : "Cannot read file";
  return new Error(
    `Message not sent. Image ${JSON.stringify(reference)}: ${reason}. Retry with a valid image in a current workspace folder or resend the text without images.`,
  );
}
