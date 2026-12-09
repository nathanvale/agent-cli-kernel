# Programs add-on glossary

This file holds the words of the programs add-on; `GLOSSARY-MAP.md` lists every glossary.

### Installation and add-ons

**Programs add-on**:
The add-on that owns starting and stopping the programs a command runs.

**Program environment**:
The exact variables a program starts with when a request names them.

**Working folder**:
The absolute folder a program starts in when a request names one.

**Program user identity**:
The non-root POSIX user id (`uid`) a program starts with when a request names one.

**Program group identity**:
The non-root POSIX group id (`gid`) a program starts with when a request names one.

**Program stdio**:
How a request wires a program's stdin, stdout and stderr, named by `stdio`:
`buffered` (the default: a bounded input or a closed stdin, and captured
output) or `inherit`. See also: **Inherited stdio**.

**Inherited stdio**:
The CLI's own stdin, stdout and stderr, held by a program a request starts
with `stdio: "inherit"`. Only a raw passthrough command's process run offers
it, to one program, and the request takes no input (ADR 0005).
_Avoid_: passthrough stdio, piped stdio (for inherited stdio)
