/**
 * How the client writes a query's arrays: each one value, comma-separated
 * (`group_by=project,hour`), as the contract declares every array query
 * parameter the client sends (`style: form`, `explode: false`: the usage
 * summary's and totals' `group_by`). Voice reads the first value of a
 * repeated key, so openapi-fetch's default, the key repeated per value,
 * would group by the first alone. The event stream's `type`, the one
 * array the contract repeats, is read with `fetch`, not the client.
 */
export const QUERY_STYLE = { array: { style: 'form', explode: false } } as const;
