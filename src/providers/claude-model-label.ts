export function claudeModelName(id: string): string | undefined {
  const model =
    /^claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(
      id,
    );
  if (!model) return;
  const [, family, major, minor, longContext] = model;
  const name = family[0].toUpperCase() + family.slice(1);
  return `${name} ${major}${minor ? "." + minor : ""}${longContext ? " (1M context)" : ""}`;
}
