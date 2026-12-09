# Task watchtower sharing

`pipa task share --public` is an explicit foreground opt-in. The printed
OpenTunnel HTTPS URL itself is the access capability: a fresh browser opening
that URL receives the same task page, bundle and existing browser session as
`pipa task open`. There is no second login, pairing, token path or distinct
viewer. Anyone with the URL can read the same task information and make the
same eligible native replies as the local owner view. Keep the URL private.

## Boundary and lifetime

The running Socket profile creates a separate loopback task-only listener for
each authenticated share request. Nothing forwards the ordinary local owner
listener, owner dispatch endpoint or OpenCode service. The listener denies all
traffic until the SDK returns the expected HTTPS origin, then checks the exact
Host and the existing browser-session and same-origin requirements. One
lease-scoped browser credential covers URL holders and is revoked on stop;
ordinary local credentials remain separate. The only supported writes are
the existing native permission/question/form replies (shared bodies capped at 1 MiB);
the existing runtime callback revalidates eligibility before accepting them.
The full URL is returned only over the private owner-authenticated foreground
response; it is not recorded in runtime logs or persisted by Pipa.

The official [OpenTunnel SDK 0.7.0](https://www.npmjs.com/package/@opentunnel/client/v/0.7.0)
is MIT licensed, supports Node 22+ and keeps routes in the process-owned
connection, not in a login daemon. The random 128-bit route name is the shared
URL capability. The SDK may persist the tunnel identity, but not its routes.
No tunnel starts by default.

Ctrl+C, foreground command disconnection, owner shutdown and unexpected tunnel
closure revoke shared browser sessions and close the owned connection and task
listener. Ordinary local sessions remain independent. SDK close and disposal
each have a five-second cleanup budget. If SDK cleanup cannot
confirm detachment, the listener stays revoked and its port remains reserved
until the process exits, to avoid forwarding a reused local port. Already
accepted actions and information already viewed cannot be retracted.

## Verification

- `node --test test/task-share.test.mjs test/task-view.test.mjs test/task-page.test.mjs`
  exercises authenticated opt-in, exact shared/local page equality modulo the
  browser session, URL-only entry, host/origin/session scope, native replies,
  stale replies and rejected non-task routes, CLI signal and owner shutdown.
- `node scripts/verification/task-share-browser.mjs` uses disposable Chrome
  browsers, a synthetic task fixture, and a loopback TLS proxy that preserves
  the HTTP Host/Origin headers. It compares the same local and shared UI,
  including real Item/Button components; sends exact native approval, question
  and form replies from the shared browser; opens the generated URL alone in a
  fresh browser; and verifies teardown leaves the local view working.
- `npm run test:pack` checks the installed CLI and the actual released SDK API
  without attaching a tunnel.

No real public route, daily profile or physical second device is used in these
checks. Provider-side connectivity and revocation remain unverified.
