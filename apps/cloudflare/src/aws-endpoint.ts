import type { Env } from "./env.ts";

/**
 * The `fetch` the `aws-kms` key provider reaches AWS STS and KMS with (`sts.<region>.amazonaws.com`,
 * `kms.<region>.amazonaws.com`): the runtime's own, except in a Worker built for end-to-end tests.
 *
 * End-to-end tests serve a fake STS and KMS over HTTP (`tests/fake-aws`) and name it in
 * `AWS_ENDPOINT_OVERRIDE` (declared in `cloudflare.config.ts` for the `e2e` build mode only). A
 * request to an AWS host then goes to `<override>/<original host><original path>`, so the fake
 * knows which service and region was asked. Every other build compiles this down to the default
 * (`import.meta.env.MODE` is replaced at build time), whatever bindings the deployment has.
 */
export function awsFetch(env: Env): typeof fetch | undefined {
  if (import.meta.env.MODE !== "e2e") return undefined;
  const override = env.AWS_ENDPOINT_OVERRIDE;
  if (!override) return undefined;
  const base = new URL(override);
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!/\.amazonaws\.com(\.cn)?$/.test(url.hostname)) return fetch(request);
    return fetch(new Request(new URL(`/${url.hostname}${url.pathname}${url.search}`, base), request));
  };
}
