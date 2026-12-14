# oxlint-no-unaborted-fetch-timeout

Oxlint JS plugin that flags `Promise.race` timeouts racing a `setTimeout` promise against a `fetch()` call that has no active `AbortSignal` to cancel the underlying request.

## The Problem

Wrapping `fetch()` in `Promise.race([fetch(url), new Promise(resolve => setTimeout(resolve, ms))])` does **not** cancel the HTTP request when the timer wins:

- **Leaked connections and sockets**: After the timeout settles the race, the underlying `fetch()` continues waiting on the slow upstream, holding open sockets and exhausting outbound connection pools (especially tight in edge runtimes like Cloudflare Workers or high-concurrency Node/Undici services).
- **Wasted bandwidth and memory**: If the upstream eventually responds after the caller moved on, the runtime still reads headers/buffers and may leave an unconsumed response body dangling — or produce unhandled rejections if the fetch later fails.
- **Passive `AbortController` bugs**: Passing `{ signal: new AbortController().signal }` or accidentally aborting a different controller gives the illusion of cancellation while leaving the request just as un-aborted.

## Problematic Code

### Racing `fetch()` against a `setTimeout` promise with no `signal`

```ts
async function fetchWithTimeout(url: string) {
  const response = await Promise.race([
    fetch(url), // Error: timer settles the race while fetch keeps running
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Request timed out')), 5_000),
    ),
  ]);
  return response.json();
}
```

### Passing a passive `AbortController` whose `.abort()` is never called

```ts
async function fetchPassive(url: string) {
  return Promise.race([
    fetch(url, { signal: new AbortController().signal }), // Error: controller is never aborted
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
}
```

### Aborting the wrong controller in the timeout callback

```ts
async function fetchWrongAbort(url: string) {
  const requestController = new AbortController();
  const unrelatedController = new AbortController();
  const timeout = new Promise((resolve) =>
    setTimeout(() => {
      unrelatedController.abort();
      resolve(null);
    }, 5_000),
  );
  return Promise.race([timeout, fetch(url, { signal: requestController.signal })]); // Error
}
```

## Safe Alternatives

### Use `AbortSignal.timeout()` directly (no `Promise.race` needed)

```ts
async function fetchWithTimeout(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  return response.json();
}
```

### Or abort a shared `AbortController` and clear the timer in `finally`

```ts
async function fetchWithCustomFallback(url: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), 5_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}
```

### When racing for a custom sentinel value, abort the same controller on timeout

```ts
async function fetchOrFallback(url: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(url, { signal: controller.signal }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
```

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install --save-dev oxlint oxlint-no-unaborted-fetch-timeout
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-unaborted-fetch-timeout"],
  "rules": {
    "oxlint-no-unaborted-fetch-timeout/no-unaborted-fetch-timeout": "error"
  }
}
```

### Modes (`'enforce'` vs `'audit'` vs default)

The rule accepts an optional mode string (`"enforce"` or `"audit"`):

- **Default (no option)**: Flags all `Promise.race` calls combining a `setTimeout`-backed promise with a `fetch()` lacking an active `AbortSignal` (including dynamic URLs, init objects without `signal`, and passive `AbortController` signals).
- **`"enforce"`**: Flags only high-confidence two-entry `Promise.race` calls that directly create an `http(s):` `fetch()` with no options object alongside a direct `new Promise((resolve, reject) => setTimeout(..., delay))` timer. Ideal for zero-false-positive CI gating.
- **`"audit"`**: Reports all findings like default mode, and prefixes high-confidence findings with `[enforced] ` for review triage.

```json
{
  "jsPlugins": ["oxlint-no-unaborted-fetch-timeout"],
  "rules": {
    "oxlint-no-unaborted-fetch-timeout/no-unaborted-fetch-timeout": ["error", "enforce"]
  }
}
```

You can also import the standalone rule programmatically:

```js
import { rule } from 'oxlint-no-unaborted-fetch-timeout';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-unaborted-fetch-timeout': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
