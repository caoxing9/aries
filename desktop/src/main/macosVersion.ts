export const isAtLeastMacOS = (major: number, systemVersion: string): boolean =>
  Number.parseInt(systemVersion, 10) >= major
