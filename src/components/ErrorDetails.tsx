/** An error's own words when they are short enough to read; a technical dump stays folded. */
export function ErrorDetails({ text }: { text: string }) {
  if (text.length <= 200 && !/[{[]\s*["{[]/.test(text)) return <>{text}</>;
  return (
    <>
      It answered with something this app doesn’t understand.
      <details className="mt-2 text-left">
        <summary className="cursor-pointer text-caption">Details</summary>
        <pre className="mt-1 max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-caption whitespace-pre-wrap">{text}</pre>
      </details>
    </>
  );
}
