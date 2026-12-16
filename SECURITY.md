# Security

If you find a vulnerability, please report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Please don't open a public issue.

I'll reply within a few days, keep you updated while it's fixed, and credit you in the release notes if you'd like.

The code handles money and tenant data, so these reports are especially welcome:

- one tenant reading or changing another tenant's data
- a way to post to the ledger twice, or to change or delete posted entries
- webhook signature bypass, or SSRF through webhook URLs
- secrets leaking into logs, traces or error messages
