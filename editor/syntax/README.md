# Pod Control syntax highlighting

`highlight.js` is a classic script bundled with the diff editor. It exposes `window.diffSyntax.highlightLines(path, lines)`, which returns one DOM fragment or text node for each line. Pass consecutive lines without their newline delimiters so the tokenizer can preserve syntax across rows.

The bundle includes the [PrismJS 1.30.0 tokenizer and selected language grammars](https://github.com/PrismJS/prism/tree/v1.30.0/components) under the [MIT license](./LICENSE). The code comes from the unminified `prismjs` package. The bundle retains the token matching logic and token-processing hooks. The editor builds the spans itself from the resulting tokens.

See [Third-party notices](../../THIRD_PARTY_NOTICES.txt) for the syntax color palette credits.
