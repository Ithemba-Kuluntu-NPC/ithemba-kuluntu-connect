# My Pondo Dog sponsorship administration

Staff use `https://ithembakuluntu.org/admin/sponsorships`. Create a Cloudflare
Zero Trust Access **self-hosted application** for that path (including any
subpaths). Use a staff-only Allow policy through your identity provider and
require MFA. Configure these runtime variables on `tanstack-start-app`:

| Variable | Value |
| --- | --- |
| `SPONSOR_ACCESS_ISSUER` | Exact HTTPS issuer, e.g. `https://your-team.cloudflareaccess.com` (no trailing slash) |
| `SPONSOR_ACCESS_AUDIENCE` | Audience (AUD) tag of the administration Access application |
| `SPONSOR_ADMIN_EMAILS` | Comma-separated exact staff email addresses |

Only the admin path belongs behind Access. The Worker verifies the Access
JWT signature, issuer, audience, expiry and staff email on every admin request.
Admin data is served with no-store, and writes require the exact site origin.
The public registration route and public status API are outside the Access policy.

## Release sequence

1. Configure the Access policy and Worker variables. Keep the existing
   `DONATIONS_DB`, `BREVO_API_KEY` and `TURNSTILE_SECRET_KEY` bindings.
2. Apply only `0004_sponsorship_administration.sql` after migration `0003` on
   the live D1 binding using the tracked migration process. This adds a nullable
   registration payload to the sponsorship submission ledger and creates two
   sponsorship tables. Existing submission IDs and donation/payment tables are
   preserved. For rollback, use the previous Worker version and leave the
   additive schema in place.
3. Deploy the reviewed Worker version. Verify authenticated and unauthenticated
   admin access and the public status endpoint. The Worker now retains validated
   registration details in D1. Access to database exports should be limited to
   staff authorised to handle sponsor data. The Turnstile token is excluded.
4. In **Funding profiles**, copy the exact IDs, categories, monthly targets and
   availability rules from V8.1. Use the historical registration form for
   existing sponsorships and pre-migration references whose details are only in
   Brevo. Confirm only payments already received. Check public totals against
   V8.1 before switching the microsite to the API. The repository does not
   contain the V8.1 catalog, so migration does not seed or rename profiles.

A confirmed contribution below its profile target counts as partial funding.
Multiple active contributions add together. The profile rule controls whether
new sponsorships stay available after the target is met. Dates use UTC. The
start date is inclusive and the expiry date is exclusive. Gifts expire after
the selected number of calendar months, clamped at month end. Staff can record
certificate issuance and cancel sponsorships. Cancellation stops public
funding immediately. Publishing requires explicit recorded consent, a preferred
display name and a staff opt-in on the sponsorship. Staff can withdraw
publication without cancelling the sponsorship.

## Public API for V8.1

Use a simple `GET https://ithembakuluntu.org/api/sponsorship/status` with
`credentials: "omit"` and no custom request headers. CORS permits the V8.1
microsite origin. The response uses EUR cents and returns one entry per
configured dog or pack profile, keyed by its original `profileId`. Family
funding is visible only in administration.

```json
{
  "currency": "EUR",
  "profiles": [
    {
      "profileId": "existing-profile-id",
      "targetCents": 3000,
      "fundedCents": 1500,
      "remainingCents": 1500,
      "fundingPercent": 50,
      "available": true,
      "sponsorNames": ["Jo"]
    }
  ]
}
```

Funding sums all active confirmed monthly contributions. Remaining funds floor
at zero and funding percent caps at 100. Upcoming, expired, cancelled and
unconfirmed registrations contribute nothing. Treat sponsor names as text.
A missing profile means it is unconfigured. Preserve V8.1's existing
configuration for missing entries, and switch individual profiles after
verifying their setup. For an unavailable API (`503`, network failure), retain
the last known display or mark live status unavailable. No registration
references, contact details, gift recipients or certificate information are
included. The existing POST registration contract is unchanged.
