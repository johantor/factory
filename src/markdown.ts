/**
 * Makes text that crew wrote safe to post. A picture is loaded by everyone who looks, so its address
 * could carry data out of the run; HTML can hide text, and `@name` notifies a stranger. An invisible
 * space stops all three, and reads the same in code.
 */
export function harmless(text: string): string {
  return text.replace(/!(?=\[)|<(?=[a-z/!?])|@(?=<)|(?<![a-z\d])@(?=[a-z\d])|&(?=#|commat)/gi, '$&\u200b');
}

/** A fence that the text cannot close. */
export function codeBlock(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}
