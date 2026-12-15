export const COMPLETION_MESSAGES = Object.freeze([
  '任务完成，辛苦了。',
  '又完成了一件事。',
  '这项任务，可以划掉了。',
  '一件重要的事，完成了。',
]);

export function createCompletionMessage(random = Math.random) {
  let previous = -1;
  return () => {
    const candidates = COMPLETION_MESSAGES.map((message, index) => ({ message, index })).filter((item) => item.index !== previous);
    const value = random();
    const index = Math.min(candidates.length - 1, Math.max(0, Math.floor((Number.isFinite(value) ? value : 0) * candidates.length)));
    previous = candidates[index].index;
    return candidates[index].message;
  };
}
