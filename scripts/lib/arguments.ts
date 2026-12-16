/**
 * A script's own arguments. Node reads `--env-file` anywhere before a `--`
 * as its own option, so the npm scripts and the image's entrypoint put a
 * `--` before what the owner types; it is dropped here.
 */
export function scriptArguments(argv: readonly string[] = process.argv) {
  const args = argv.slice(2);
  return args[0] === "--" ? args.slice(1) : args;
}
