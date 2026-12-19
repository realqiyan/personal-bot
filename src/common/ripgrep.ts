/** File lists use NUL framing regardless of user configuration or filename whitespace. */
export function rgFileArgs(terms: readonly string[]): string[] {
  const args = ["--no-config", "--no-ignore", "--no-follow", "--null"];
  if (!terms.length) return [...args, "--files"];
  return [...args, "--ignore-case", "--fixed-strings", "--files-with-matches", ...terms.map(term => "--regexp=" + term)];
}

export function rgFilePaths(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean);
}
