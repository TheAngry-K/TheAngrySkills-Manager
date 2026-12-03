const localOrigin = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

export function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

export function isLocalOrigin(origin: string): boolean {
  return localOrigin.test(origin);
}
