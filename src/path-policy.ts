import path from 'path';

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function isPathInsideAnyRoot(candidatePath: string, rootPaths: string[]): boolean {
  return rootPaths.some(rootPath => isPathInsideRoot(candidatePath, rootPath));
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** Reject anything that is not a plain filename that is portable across platforms. */
export function assertPlainFilename(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value !== value.trim() ||
    /[<>:"/\\|?*\p{Cc}]/u.test(value) ||
    value.endsWith('.') ||
    WINDOWS_RESERVED_NAME.test(value)
  ) {
    throw new Error(
      `${label} must be a plain filename without path separators or reserved characters`,
    );
  }
}
