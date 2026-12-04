export function stableDeveloperIdSignature(output) {
  return (
    /(?:^|\n)Authority=Developer ID Application:[^\n]+/.test(output) &&
    /(?:^|\n)TeamIdentifier=(?!not set(?:\n|$))[^\n]+/.test(output) &&
    /flags=0x[0-9a-f]*\(.*\bruntime\b.*\)/i.test(output) &&
    /designated\s*=>\s*anchor apple generic\b/.test(output) &&
    !/designated\s*=>\s*cdhash\b/.test(output)
  );
}
