# My Pondo Dog sponsorship administration

Staff use `https://ithembakuluntu.org/admin/sponsorships`. Configure these
production Worker bindings on `tanstack-start-app`:

| Binding                | Value                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `SPONSOR_ADMIN_EMAILS` | Comma-separated email addresses for individual staff                                                                                   |
| `SPONSOR_AUTH_SECRET`  | Dedicated secret, 32 random bytes as 64 hex characters (generate with `openssl rand -hex 32` and enter it directly as a Worker secret) |

The Worker sends an eight-digit code via the existing Brevo key. Codes use a
ten-minute lifetime and up to five attempts. Sessions expire after eight hours.
Removing a staff address prevents existing sessions for that address from being
used. Rotating the secret invalidates all codes and sessions. Administrative
responses use no-store. Writes and logout require the exact site origin.

## Release sequence

1. Keep the existing `DONATIONS_DB`, `BREVO_API_KEY` and `TURNSTILE_SECRET_KEY`
   bindings. Add the two authentication bindings above for staff sign-in.
2. Apply `0005_sponsorship_email_auth.sql` after migration `0004` before
   switching Worker traffic. It adds only the code, session and rate limit
   tables and indexes.
3. Deploy the reviewed Worker version. Remove any Access policy previously
   covering this admin URL when email sign-in is configured. Verify admin access
   and the public status endpoint. The Worker now retains validated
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
      "sponsorNames": ["Jo"],
      "sponsorCount": 2,
      "anonymousSponsorCount": 1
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

The public API groups active registrations by normalized registered email within each
profile. An active historical record without a reliable email still contributes funding
but is excluded from the distinct counts. If any active record for a sponsor withholds
publication or disagrees on the display name, the sponsor is anonymous. The length of
`sponsorNames` plus `anonymousSponsorCount` always equals `sponsorCount`.
