# My Pondo Dog sponsorship registration

Send `POST https://ithembakuluntu.org/api/sponsorship` from
`https://mypondodog.ithembakuluntu.org` with `Content-Type: application/json`
and `credentials: "omit"`. Render Turnstile with action `sponsorship` and the
public site key in [src/config/public.ts](../src/config/public.ts).

```json
{
  "submissionId": "c6a02d28-04e4-4ead-9cf9-60e8a735cdc3",
  "firstName": "Sam",
  "lastName": "Example",
  "email": "sam@example.com",
  "selectionType": "dog",
  "selectionName": "Example Dog",
  "profileId": "example-dog",
  "monthlyContributionCents": 1500,
  "sponsorshipType": "gift",
  "giftRecipientName": "Jo Example",
  "giftDurationMonths": 6,
  "totalPaymentCents": 9000,
  "publicNameConsent": true,
  "publicDisplayName": "Sam",
  "privacyAcknowledged": true,
  "language": "EN",
  "turnstileToken": "<fresh Turnstile token>"
}
```

- Use `crypto.randomUUID()` once per registration attempt. Keep the same ID and details for retries, including after a network error, and use a fresh Turnstile token for every request. Disable the submit button while the request is in flight. Use a new ID for a different registration.
- `selectionType` is `dog`, `pack` or `family`. Send the microsite's selection label and stable profile ID for all three. The API validates their shape. The microsite owns the profile catalog.
- `sponsorshipType` is `ongoing` or `gift`. For gifts, all three gift fields are required. Duration is 1–120 whole months and the total must equal the monthly contribution times duration. Omit all three fields for ongoing sponsorships.
- Amounts use integer EUR cents. The monthly range is 1,000–100,000,000 cents. First and last names are each at most 80 characters, email 254, selection name 120, gift recipient 160, and public display name 120. Profile IDs are 1–80 ASCII letters, digits, underscores or hyphens, starting with a letter or digit. The body limit is 8 KiB and the token limit is 2,048 characters. Unknown fields are rejected.
- `publicNameConsent` is an optional boolean and defaults to false. `publicDisplayName` is optional and allowed only when consent is true. `privacyAcknowledged` must be true. `language` is `DE` or `EN`.

An accepted submission or an accepted replay returns HTTP 200.

```json
{ "ok": true, "reference": "MPD-A17F94B628E3390D" }
```

Only after that response, direct the sponsor to `https://ithembakuluntu.org/donate`.
Keep registration details out of the donation URL. The reference identifies the email
registration. Brevo accepts the email before the API reports success.

Errors return a JSON object such as `{"ok":false,"error":"validation"}`.

| HTTP | Error                 | Meaning                                                                                 |
| ---- | --------------------- | --------------------------------------------------------------------------------------- |
| 400  | `validation`          | Invalid JSON, content type or registration fields                                       |
| 403  | `security`            | Origin, preflight or Turnstile verification rejected                                    |
| 405  | `method`              | Unsupported HTTP method                                                                 |
| 409  | `submission_pending`  | Submission in progress or delivery status uncertain                                     |
| 409  | `submission_conflict` | The ID is already associated with different details or the Turnstile secret has rotated |
| 413  | `too_large`           | Body exceeds 8 KiB                                                                      |
| 503  | `service`             | Email or registration state could not be confirmed, or a binding is missing             |

Keep the sponsor on the form after an error. Retry with the same ID and a fresh token after a temporary error. For a persistent 409, direct the sponsor to support. Support can inspect the row and check the reference against Brevo's transactional activity before deciding whether to mark it accepted or release it for retry. Ambiguous failures retain their claim to prevent another email from being sent automatically.

## Cloudflare setup when release is authorised

Apply [migration 0003](../migrations/0003_sponsorship_submissions.sql) to the D1 database behind
`DONATIONS_DB` before sending traffic to the endpoint. It creates a standalone table for
submission IDs, references, keyed payload fingerprints, state and timestamps. Coordinate Turnstile secret rotation with support because it invalidates fingerprint checks for old IDs. Confirm `BREVO_API_KEY` and
`TURNSTILE_SECRET_KEY` remain bound to the deployed Worker version and that the
existing Turnstile widget allows `mypondodog.ithembakuluntu.org`.
If the microsite has a Content Security Policy, allow its connection to
`https://ithembakuluntu.org` and the Turnstile script and frame from
`https://challenges.cloudflare.com`. CORS is handled by the endpoint.
