/** No e-mail address in a log line, a job run or an audit row, also inside the text of a provider. */
export const noAddress = (text: string): string =>
  text.replace(/[^\s<>()[\]"',;:=]+@[^\s<>()[\]"',;:=]+/g, '<address>');
