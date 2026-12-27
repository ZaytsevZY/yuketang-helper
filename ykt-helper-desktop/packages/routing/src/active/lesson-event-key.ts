// The same entity id can appear on a publish, an unlock and an answer.
// Only an explicit message identifier can replace the complete event payload.
export function eventKey(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const event = value as Record<string, unknown>;
    for (const id of [event.eventId, event.messageId]) {
      if ((typeof id === 'string' && id.trim()) || typeof id === 'number')
        return `event:${id}`;
    }
  }
  return JSON.stringify(value) ?? String(value);
}
