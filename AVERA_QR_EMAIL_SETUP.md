# Avera QR Feedback and Email Offers

## What changed

- Table QR codes open the existing customer feedback flow with a `?table=<number>` query parameter.
- Feedback records store the scanned table number.
- The manager feedback list displays the table number.
- The contact form has an optional, unchecked promotional-email consent box.
- Customer records preserve their previous consent choice when they return. A customer can unsubscribe using the link in an email.
- The manager dashboard has **Table QR Codes** and **Email Offers** tabs.
- Promotional campaigns use the Resend API and send only to customers with explicit marketing consent.
- Each campaign is limited to 200 unique opted-in email addresses.
- Campaign results are stored in the `email_campaigns` MongoDB collection.

## Render environment variables

Set these in the existing Render web service's Environment page. Do not put their values in GitHub.

| Variable | Required value |
|---|---|
| `MONGODB_URI` | The rotated MongoDB Atlas connection URI for the existing database |
| `JWT_SECRET` | A new long, random secret (at least 32 random characters) |
| `RESEND_API_KEY` | Your Resend API key |
| `EMAIL_FROM` | A sender address on a domain verified in Resend, e.g. `Avera <offers@your-verified-domain.com>` |
| `FRONTEND_URL` | `https://table-voice.pages.dev` |
| `API_BASE_URL` | The backend API base URL used by the customer/admin pages, ending in `/api` |

Keep `NODE_ENV=production` and the Render-provided `PORT`. The app now refuses production API writes when MongoDB is unavailable, instead of silently storing new feedback in temporary local fallback data.

Changing `JWT_SECRET` invalidates existing admin login tokens; managers will need to sign in again. It does not delete MongoDB records.

## Setup and use

1. Rotate the MongoDB database user's password and update `MONGODB_URI` in Render.
2. Rotate the Gmail app password that was previously committed. This version sends campaigns through Resend; the old SMTP password is not used.
3. Set the six environment variables above in Render and save.
4. Wait for the Render service to become Live and confirm its logs show MongoDB connected successfully.
5. Open `/admin.html`, sign in, choose **Table QR Codes**, select a first table number and quantity, generate, then print the labels.
6. Place each printed QR code on its matching table.
7. Customers may tick the optional marketing checkbox when saving their contact details.
8. Open **Email Offers** to compose a message. Review the eligible-recipient count and confirm before sending.

## Data protection

No collections are dropped, cleared, or renamed by this change. Existing customer and feedback records are retained. Existing contacts are not automatically subscribed: only a new explicit opt-in makes an address eligible for promotional email. Unsubscribing updates the customer's marketing consent to false.

The previous secrets remain visible in old Git commit history even though they have been removed from the current Render blueprint. Rotate those credentials; deleting them from the latest file is not enough.
