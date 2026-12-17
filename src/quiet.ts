/**
 * Hide Node's "SQLite is an experimental feature" warning, which would print
 * on every command. Must be imported before anything that loads node:sqlite.
 * Every other warning still goes through.
 */
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/i.test(text)) return;
  (emit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

export {};
