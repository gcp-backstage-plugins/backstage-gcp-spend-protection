/**
 * No e-mail address in a log line, a job run or an audit row, also inside the text of a provider: with a quoted local
 * part, or with its `@` written `%40` in a URL.
 */
// Bounded: a local part has at most 64 characters, and an unbounded one takes seconds on a long text without `@`.
const LOCAL = /("(?:[^"\\]|\\.){0,254}"|[^\s<>()[\]",;]{1,254})/.source;
const DOMAIN = /[^\s<>()[\]"',;:=&/?]+/.source;
/** An encoded `@` is one only before a host with a dot: `%40scope/package` is none. */
const DOTTED = /[\w-]+(?:\.[\w-]+)+/.source;
const ADDRESS = new RegExp(`${LOCAL}(?:@${DOMAIN}|%40${DOTTED})`, 'gi');

export const noAddress = (text: string): string =>
  text.replace(ADDRESS, '<address>');
