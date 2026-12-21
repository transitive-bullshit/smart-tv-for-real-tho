export function responseError(result: unknown) {
  return typeof result === 'object' &&
    result !== null &&
    'error' in result &&
    typeof result.error === 'string'
    ? result.error
    : 'Request failed'
}

export async function api<T = unknown>(
  path: string,
  data?: unknown
): Promise<T> {
  const response = await fetch(
    '/api/' + path,
    data === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        }
  )

  const result: unknown = await response.json()
  if (!response.ok) throw new Error(responseError(result))
  return result as T
}
