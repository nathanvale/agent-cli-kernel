const bytes = new Uint8Array(524_288).fill(65);
process.stdout.on("error", () => undefined);
process.stdout.write(bytes, (error) => {
  const code: unknown =
    typeof error === "object" && error !== null
      ? Reflect.get(error, "code")
      : null;
  process.stderr.write(`${JSON.stringify({ code })}\n`, () => {
    process.exit(0);
  });
});
