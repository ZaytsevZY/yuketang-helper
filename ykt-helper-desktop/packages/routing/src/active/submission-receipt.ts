export function confirmsRetry(
  response: unknown,
  problemIds: readonly string[],
): boolean {
  if (
    typeof response !== 'object' ||
    response === null ||
    problemIds.length === 0
  )
    return false;
  const body = response as {
    code?: unknown;
    success?: unknown;
    data?: { success?: unknown };
  };
  const success = body.data?.success;
  if (body.code !== 0 || body.success === false || !Array.isArray(success))
    return false;
  const ids = success
    .filter(
      (id) =>
        typeof id === 'string' ||
        (typeof id === 'number' && Number.isSafeInteger(id)),
    )
    .map(String);
  return problemIds.every((id) => ids.includes(id));
}
