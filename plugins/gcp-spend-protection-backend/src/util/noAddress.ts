/**
 * No e-mail address in a log line, a job run or an audit row, also inside the text of a provider: with a quoted local
 * part, a full-width `@`, or with its `@` written `%40` in a URL, however many times encoded (up to sixteen).
 */
// The local part is bounded: it has at most 64 characters, and an unbounded one takes seconds on a long text without
// `@`. An encoded `@` is one only before a host with a dot: `%40scope/package` is none.
const ADDRESS =
  /("(?:[^"\\]|\\.){0,254}"|[^\s<>()[\]",;]{1,254})(?:[@\uff20][^\s<>()[\]"',;:=&/?]+|%(?:25){0,16}40[\w-]+(?:\.[\w-]+)+)/gi;

export const noAddress = (text: string): string =>
  text.replace(ADDRESS, '<address>');
