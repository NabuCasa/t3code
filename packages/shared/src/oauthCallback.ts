/**
 * The address an OAuth sign-in sent the browser back to, as the user pasted it,
 * if it answers this sign-in: the redirect's own address, its one state, and
 * one code or one error. Throws otherwise.
 */
export function oauthCallbackUrl(value: string, redirectUri: string, state: string) {
  const expected = new URL(redirectUri);
  const callback = pastedUrl(value, expected.protocol);
  const states = callback.searchParams.getAll("state");
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  if (
    value.length > 16_384 ||
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash ||
    states.length !== 1 ||
    states[0] !== state ||
    !(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )
  )
    throw new Error("This redirect URL does not belong to the current sign-in.");
  return callback;
}

/** A URL copied from an address bar, which can hide its `http://`. Throws if it isn't one. */
export function pastedUrl(value: string, protocol = "http:") {
  const pasted = value.trim();
  return new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(pasted) ? pasted : `${protocol}//${pasted}`);
}

/** Claude's CLI reads code#state on stdin. Never navigate to a pasted URL. */
export function claudeCallbackCode(signInUrl: string, pasted: string): string | null {
  const value = pasted.trim();
  if (!value || value.length > 16_384 || /\s/u.test(value)) return null;
  const params = URL.parse(signInUrl)?.searchParams;
  if (!value.includes(":") && !value.includes("?")) {
    const state = params?.get("state");
    if (state && value.includes("#") && value.slice(value.indexOf("#") + 1) !== state) return null;
    return value;
  }
  const redirect = params?.get("redirect_uri");
  const state = params?.get("state");
  if (
    !redirect ||
    !state ||
    params?.getAll("state").length !== 1 ||
    params.getAll("redirect_uri").length !== 1
  )
    return null;
  const expected = URL.parse(redirect);
  if (
    !expected ||
    expected.protocol !== "http:" ||
    expected.username ||
    expected.password ||
    !["localhost", "127.0.0.1", "[::1]"].includes(expected.hostname)
  )
    return null;
  try {
    const code = oauthCallbackUrl(value, redirect, state).searchParams.get("code");
    if (!code || /[#\s\p{Cc}]/u.test(code + state)) return null;
    return code + "#" + state;
  } catch {
    return null;
  }
}
