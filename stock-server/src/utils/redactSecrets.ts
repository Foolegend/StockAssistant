/**
 * Credential redaction for anything that leaves the process and lands on disk
 * or in a log file: bridge debug logs, session transcripts, and persisted tool
 * results.
 *
 * Kept dependency-free on purpose. It sits in `utils/` so both `bridge/` and
 * other `utils/` modules can import it without pulling in a sibling layer
 * (importing it from `bridge/debugUtils` would drag in the analytics service
 * and risk an import cycle).
 *
 * A tool result can be the verbatim contents of a `.env` — an agent reading
 * `OPENAI_API_KEY=sk-...` is enough to put a live credential into a log file.
 * Redaction here is intentionally generic: a false positive costs one
 * unreadable log line, a false negative costs a leaked credential.
 */

const SECRET_FIELD_NAMES = [
  'session_ingress_token',
  'environment_secret',
  'access_token',
  'secret',
  'token',
]

const SECRET_PATTERN = new RegExp(
  `"(${SECRET_FIELD_NAMES.join('|')})"\\s*:\\s*"([^"]*)"`,
  'g',
)

const REDACT_MIN_LENGTH = 16

/**
 * Generic credential shapes that the JSON field-name rule above cannot see.
 *
 * The field-name rule only matches `"token":"..."`-style JSON, so anything read
 * out of an env file or a config — `OPENAI_API_KEY=sk-...`, or a bare `sk-`
 * token inside a tool result — used to reach disk verbatim.
 */
const GENERIC_KEY_PREFIX_PATTERN = /\bsk-[A-Za-z0-9_-]{32,}/g

const GENERIC_KEY_ASSIGNMENT_PATTERN =
  /\b([A-Za-z][A-Za-z0-9]*(?:_API_KEY|_API_TOKEN|_ACCESS_TOKEN|_SECRET|_PASSWORD|_PRIVATE_KEY))(\s*[=:]\s*)([^\s"',;]+)/g

/**
 * Replace credentials in `s` with `[REDACTED]`.
 *
 * Three passes, in order:
 *   1. JSON fields with known-secret names (keeps a short prefix/suffix so
 *      logs stay debuggable).
 *   2. Bare `sk-` tokens of 32+ characters, which covers MiniMax, OpenAI and
 *      Anthropic key shapes without needing a per-vendor rule.
 *   3. `NAME_API_KEY=value`-style assignments, the shape of a `.env` file.
 */
export function redactSecrets(s: string): string {
  const withFieldsRedacted = s.replace(
    SECRET_PATTERN,
    (_match, field: string, value: string) => {
      if (value.length < REDACT_MIN_LENGTH) {
        return `"${field}":"[REDACTED]"`
      }
      const redacted = `${value.slice(0, 8)}...${value.slice(-4)}`
      return `"${field}":"${redacted}"`
    },
  )
  return withFieldsRedacted
    .replace(GENERIC_KEY_PREFIX_PATTERN, 'sk-[REDACTED]')
    .replace(
      GENERIC_KEY_ASSIGNMENT_PATTERN,
      (_match, name: string, sep: string) => `${name}${sep}[REDACTED]`,
    )
}
