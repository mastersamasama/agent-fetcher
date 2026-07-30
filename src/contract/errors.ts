/**
 * Exit-code taxonomy. The caller is an agent, so codes are the primary signal and
 * the JSON body is secondary — never the other way round.
 */
export const EXIT = {
  OK: 0,
  USAGE_ERROR: 2,
  CONFIG_ERROR: 3,
  NOT_FOUND: 10,
  BLOCKED: 11,
  AUTH_REQUIRED: 12,
  RATE_LIMITED: 13,
  EXTRACTION_EMPTY: 14,
  DEPENDENCY_DOWN: 15,
  ROBOTS_DISALLOWED: 16,
  HUMAN_REQUIRED: 17,
  TIER_UNAVAILABLE: 18,
  SOFT_DEGRADED: 19,
  TIMEOUT: 20,
  NETWORK: 21,
  /**
   * `af login` ran but stored nothing.
   *
   * by design: distinct from AUTH_REQUIRED. That one means "a session would help";
   * this one means "the human already tried and it did not take", so an agent that
   * conflated them would send the user back to do the same thing again.
   */
  SESSION_NOT_ESTABLISHED: 22,
  /**
   * The response was a format af cannot turn into text (currently: PDF).
   *
   * by design: distinct from EXTRACTION_EMPTY. That one means "no article was in the
   * HTML", whose remedy is a browser-capable stage; here rendering changes nothing and a
   * retry is pure waste. The two need opposite next actions, so they cannot share a code.
   */
  UNSUPPORTED_FORMAT: 23,
} as const;

export type ExitName = keyof typeof EXIT;
export type ExitCode = (typeof EXIT)[ExitName];

/**
 * Whether a caller should retry, and how. Attached to every failure so an agent
 * never has to guess a backoff policy — guessing is how third parties get hammered.
 */
export type Retryability = 'never' | 'after_retry_after' | 'with_backoff' | 'with_changed_flag';

export const RETRYABILITY: Record<ExitName, Retryability> = {
  OK: 'never',
  USAGE_ERROR: 'with_changed_flag',
  CONFIG_ERROR: 'with_changed_flag',
  NOT_FOUND: 'never',
  BLOCKED: 'with_changed_flag',
  AUTH_REQUIRED: 'never',
  RATE_LIMITED: 'after_retry_after',
  EXTRACTION_EMPTY: 'with_changed_flag',
  DEPENDENCY_DOWN: 'never',
  ROBOTS_DISALLOWED: 'never',
  HUMAN_REQUIRED: 'never',
  TIER_UNAVAILABLE: 'never',
  SOFT_DEGRADED: 'never',
  TIMEOUT: 'with_backoff',
  NETWORK: 'with_backoff',
  SESSION_NOT_ESTABLISHED: 'never',
  UNSUPPORTED_FORMAT: 'never',
};

/**
 * Precedence when several conditions hold at once. Earlier wins.
 *
 * by design: a deadline exceeded *while queued in the rate limiter* reports
 * RATE_LIMITED rather than TIMEOUT, because TIMEOUT carries no retry_after and
 * backoff is exactly the correct action in that case.
 */
export const EXIT_PRECEDENCE: ExitName[] = [
  'USAGE_ERROR',
  'CONFIG_ERROR',
  'NETWORK',
  'TIMEOUT',
  'TIER_UNAVAILABLE',
  'ROBOTS_DISALLOWED',
  'BLOCKED',
  'RATE_LIMITED',
  'AUTH_REQUIRED',
  'SOFT_DEGRADED',
  'DEPENDENCY_DOWN',
  'EXTRACTION_EMPTY',
  'NOT_FOUND',
];

export function pickExit(conditions: ExitName[]): ExitName {
  for (const name of EXIT_PRECEDENCE) {
    if (conditions.includes(name)) return name;
  }
  return conditions[0] ?? 'OK';
}

export interface AfError {
  ok: false;
  contract_version: 1;
  code: ExitName;
  exit_code: ExitCode;
  retryable: Retryability;
  message: string;
  evidence: Record<string, unknown>;
  next_action: {
    /** Imperative is fine here: a human reads it. */
    human: string;
    /**
     * by design: DESCRIPTIVE, never imperative. An agent that learns to obey
     * imperatives found in tool output is one malicious page away from being
     * driven by that page. State facts; let the agent decide.
     */
    agent: string;
  };
}

export function afError(
  code: ExitName,
  message: string,
  evidence: Record<string, unknown>,
  next: { human: string; agent: string },
): AfError {
  return {
    ok: false,
    contract_version: 1,
    code,
    exit_code: EXIT[code],
    retryable: RETRYABILITY[code],
    message,
    evidence,
    next_action: next,
  };
}
